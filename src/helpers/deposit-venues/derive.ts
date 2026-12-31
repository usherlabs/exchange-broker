import { type Exchange, Precise } from "ccxt";
import { z } from "zod";
import { configuredAddress } from "../account-address";
import {
	checkEvmClaim,
	type DepositClaim,
	type DepositCredit,
	matchRecord,
} from "../deposit-credit";
import {
	type Amounts,
	assertDepositAmount,
	ceilAtoms,
	type DepositSteps,
	IRREVERSIBLE,
	plainTransfer,
} from "../deposit-prepare";
import {
	DepositMethodUnsupportedError,
	decimalAmount,
	EVM_CHAINS,
	readContract,
	readSourceAnswer,
	requestSource,
} from "../deposit-source";
import { normalizeBrokerNetworkId } from "../index";
import { getSessionKeyAccount } from "../session-key-account";
import { defineDepositVenue } from "./venue";

/**
 * Deposits to Derive by a plain transfer on Ethereum to the deposit address of
 * the owner's wallet and subaccount. The address is a clone that the
 * SlowDeposit factory can deploy. Derive's keeper sweeps the clone's whole
 * balance and deposits it through OnchainActionManager into the subaccount.
 *
 * Ways to lose a deposit, and what this module does about each:
 * - A deposit below the minimum. Derive's deposit guide says it goes to the
 *   Security Module; the reference of public/get_pending_deposits says the
 *   address is not swept until more arrives. No amount near it is prepared.
 * - A token or a chain that Derive does not take. Nothing is credited, and only
 *   the factory's owner can move it (DepositFactory.recover).
 * - A plain transfer to OnchainActionManager is not credited. The only address
 *   returned is the one SlowDeposit.getDepositAddress gives for this account.
 * - A subaccount that the wallet does not have. Derive moves such a deposit to
 *   a fallback subaccount.
 * - An address the keeper does not watch. Derive watches an address once it is
 *   registered and drops an unused one after 7 days, so each plan registers it.
 *   (Source: the reference of public/register_deposit_address.)
 *
 * The other method, a call of OnchainActionManager.deposit, is not offered: it
 * loses a deposit below the minimum for good.
 *
 * Fee: none. SlowDeposit deposits the clone's whole balance, and the deposit
 * history in Derive's deposit guide shows a fee of 0.
 *
 * Addresses: docs.derive.xyz/getting-started/gasless-onboarding (SlowDeposit,
 * whose source Sourcify matches exactly) and /contracts (OnchainActionManager).
 * Minimum and flow: docs.derive.xyz/getting-started/depositing.
 */

const ENVIRONMENTS = {
	mainnet: {
		api: "https://api.derive.xyz/v3",
		network: "ETHEREUM",
		chainId: 1,
		chain: EVM_CHAINS[1],
		slowDeposit: "0xb8b9be9497811b11b7a7b93eb446b5e73f8732ff",
		actionManager: "0xe366cca474968e33b777e13905829a3b800cfad3",
	},
	testnet: {
		api: "https://testnet.api.derive.xyz/v3",
		network: "SEPOLIA",
		chainId: 11155111,
		chain: EVM_CHAINS[11155111],
		slowDeposit: "0xa4cdbecb37cdd36535b96a7d287f1f3d3704b442",
		actionManager: "0xd3625ecf97e5554c62a48ac1c9284c9dcefceb68",
	},
} as const;

/**
 * The deposit guide states 10 USD; public/get_risk_universes says 5. The higher
 * one holds. Derive values the deposit at its own price when it sweeps, so a
 * plan asks for a tenth more than the minimum.
 */
const DOCUMENTED_MINIMUM_USD = "10";
const PRICE_HEADROOM = "1.1";

/** getDepositAddress(address owner, uint64 subaccountId, uint32 managerId) */
const GET_DEPOSIT_ADDRESS = "0x63175bbd";
/** SlowDeposit.ACTION_MANAGER() and SlowDeposit.WETH() */
const ACTION_MANAGER = "0x25889b22";
const WETH = "0xad5c4648";
/** OnchainActionManager.WITHDRAWAL_OUTBOX() and its resolveAsset(address) */
const WITHDRAWAL_OUTBOX = "0x0760d553";
const RESOLVE_ASSET = "0xae1c160c";

/** OnchainActionManager's type of a deposit to an existing subaccount. */
const DEPOSIT_ACTION = 1;
const HISTORY_PAGE_SIZE = 1000;
const HISTORY_MAX_PAGES = 20;
/** Covers the gap between Derive's clocks when the history is filtered. */
const HISTORY_MARGIN_MS = 10 * 60_000;

export type DeriveDepositRequest = {
	environment: (typeof ENVIRONMENTS)[keyof typeof ENVIRONMENTS];
	account: string;
	subaccountId: number;
	asset: string;
	network: string;
};

function parse(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): DeriveDepositRequest {
	if (Object.keys(params).length > 0) {
		throw new DepositMethodUnsupportedError(
			"A Derive deposit takes no parameters; its subaccount is the account's configured one",
		);
	}
	const environment =
		ENVIRONMENTS[broker.isSandboxModeEnabled === true ? "testnet" : "mainnet"];
	const network = normalizeBrokerNetworkId(chain);
	if (network !== environment.network) {
		throw new DepositMethodUnsupportedError(
			`A Derive deposit is sent on ${environment.network}, not ${network}`,
		);
	}
	const account = configuredAddress(broker, "Derive");
	const subaccountId = getSessionKeyAccount(broker)?.subaccountId;
	// Subaccount 0 opens a new one, under a risk manager that the owner picks.
	if (!subaccountId) {
		throw new DepositMethodUnsupportedError(
			"A Derive deposit needs a session-key account whose SUBACCOUNTID names an existing subaccount",
		);
	}
	return {
		environment,
		account,
		subaccountId,
		asset: symbol.trim().toUpperCase(),
		network,
	};
}

const addressSchema = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/)
	.toLowerCase();
const hashSchema = z
	.string()
	.regex(/^0x[0-9a-fA-F]{64}$/)
	.toLowerCase();
const decimalSchema = z.string().regex(/^[0-9]+(?:\.[0-9]+)?$/);
const atomsSchema = z.string().regex(/^[0-9]+$/);
const idSchema = z.number().int().nonnegative();

async function readApi<T>(
	{ environment }: DeriveDepositRequest,
	path: string,
	body: unknown,
	schema: z.ZodType<T>,
): Promise<T> {
	const source = `Derive ${path} request`;
	const answer = await readSourceAnswer(
		source,
		await requestSource(`${environment.api}/${path}`, body),
		z.object({ result: z.unknown() }),
	);
	const result = schema.safeParse(answer.result);
	if (!result.success) {
		throw new Error(`${source} gave an unexpected answer`);
	}
	return result.data;
}

const RiskUniversesSchema = z.array(
	z.object({
		managers: z.array(
			z.object({
				collaterals: z.array(
					z.object({
						name: z.string(),
						// The protocol's label of the asset, not the token.
						address: addressSchema,
						erc20: z
							.object({
								decimals: z.number().int().min(0).max(36),
								underlying_erc20: addressSchema.optional(),
							})
							.nullish(),
						min_deposit_usd: decimalSchema,
					}),
				),
			}),
		),
	}),
);

/**
 * The asset as each risk manager lists it, undefined where one does not. All
 * listings must be of one label and one token.
 */
async function readListings(request: DeriveDepositRequest) {
	const universes = await readApi(
		request,
		"public/get_risk_universes",
		{},
		RiskUniversesSchema,
	);
	const managers = universes.flatMap((universe) => universe.managers);
	const listings = managers.map(({ collaterals }) =>
		collaterals.find((entry) => entry.name.toUpperCase() === request.asset),
	);
	const listed = listings.filter((entry) => entry !== undefined);
	const [first] = listed;
	if (first === undefined) {
		throw new DepositMethodUnsupportedError(
			`Derive does not list ${request.asset}`,
		);
	}
	const identity = ({ address, erc20 }: typeof first) =>
		`${address}:${erc20?.underlying_erc20}:${erc20?.decimals}`;
	if (listed.some((entry) => identity(entry) !== identity(first))) {
		throw new DepositMethodUnsupportedError(
			`Derive lists ${request.asset} in two ways`,
		);
	}
	const { erc20 } = first;
	if (erc20?.underlying_erc20 === undefined) {
		throw new DepositMethodUnsupportedError(
			`${request.asset} has no token on ${request.environment.network}`,
		);
	}
	return {
		symbol: first.name,
		label: first.address,
		token: erc20.underlying_erc20,
		decimals: erc20.decimals,
		minimumsUsd: listed.map((entry) => entry.min_deposit_usd),
		everywhere: listed.length === managers.length,
	};
}

type Listing = Awaited<ReturnType<typeof readListings>>;

/** The fewest atoms a plan takes, from Derive's USD minimum and prices. */
async function readMinimum(
	request: DeriveDepositRequest,
	{ symbol, decimals, minimumsUsd }: Listing,
): Promise<bigint> {
	const price = await readApi(
		request,
		"public/get_currency",
		{ currency: symbol },
		z.object({
			currency: z.literal(symbol),
			spot_price: decimalSchema,
			spot_price_24h: decimalSchema,
		}),
	);
	const lower = Precise.stringMin(price.spot_price, price.spot_price_24h);
	if (lower === undefined || !Precise.stringGt(lower, "0")) {
		throw new DepositMethodUnsupportedError(
			`Derive gives no price of ${symbol}`,
		);
	}
	const minimumUsd = minimumsUsd.reduce(
		(highest, usd) => (Precise.stringGt(usd, highest) ? usd : highest),
		DOCUMENTED_MINIMUM_USD,
	);
	const atoms = Precise.stringDiv(
		Precise.stringMul(minimumUsd, PRICE_HEADROOM),
		lower,
		decimals + 2,
	);
	return ceilAtoms(String(atoms), decimals);
}

/** Refuses a subaccount that Derive does not list for the account's wallet. */
async function assertSubaccount(request: DeriveDepositRequest): Promise<void> {
	const { account, subaccountId } = request;
	const { wallet, subaccount_ids } = await readApi(
		request,
		"public/get_subaccounts",
		{ wallet: account },
		z.object({ wallet: addressSchema, subaccount_ids: z.array(idSchema) }),
	);
	if (wallet !== account || !subaccount_ids.includes(subaccountId)) {
		throw new Error(
			`deposit_account_unknown: Derive does not list subaccount ${subaccountId} for the account's wallet`,
		);
	}
}

const word = (address: string) => BigInt(address);

/**
 * Checks the contracts that the keeper deposits through: the factory names the
 * pinned OnchainActionManager, which has registered the label with this token.
 * Returns whether the asset is sent as the chain's coin.
 */
async function readRegisteredAsset(
	{ environment }: DeriveDepositRequest,
	{ symbol, label, token, decimals }: Listing,
): Promise<boolean> {
	const { chain, slowDeposit, actionManager } = environment;
	const [[manager], [wrappedEther], [outbox]] = await Promise.all([
		readContract(chain, slowDeposit, ACTION_MANAGER),
		readContract(chain, slowDeposit, WETH),
		readContract(chain, actionManager, WITHDRAWAL_OUTBOX),
	]);
	if (manager !== word(actionManager) || !outbox) {
		throw new DepositMethodUnsupportedError(
			`The contract ${slowDeposit} does not deposit through ${actionManager}`,
		);
	}
	const [
		vault,
		,
		registeredToken,
		registeredDecimals,
		registeredLabel,
		isCoinAlias,
	] = await readContract(
		chain,
		`0x${outbox.toString(16).padStart(40, "0")}`,
		RESOLVE_ASSET,
		label.slice(2),
	);
	// ETH is sent as the coin, which the keeper wraps into the registered WETH.
	const native = symbol === "ETH";
	if (
		!vault ||
		registeredToken !== word(token) ||
		registeredDecimals !== BigInt(decimals) ||
		registeredLabel !== word(label) ||
		isCoinAlias !== 0n ||
		native !== (word(token) === wrappedEther)
	) {
		throw new DepositMethodUnsupportedError(
			`The contract ${actionManager} does not have ${symbol} registered as Derive's API says`,
		);
	}
	return native;
}

/**
 * Registers the address with Derive's keeper and returns it, when it is the
 * one that the factory gives for this wallet and subaccount. For an existing
 * subaccount the factory's address does not depend on the risk manager.
 */
async function registerDepositAddress(
	request: DeriveDepositRequest,
): Promise<string> {
	const { account, subaccountId, environment } = request;
	const [answer, [onChain]] = await Promise.all([
		readApi(
			request,
			"public/register_deposit_address",
			{ wallet: account, subaccount_id: subaccountId },
			z.object({
				wallet: addressSchema,
				// Optional in Derive's answer. The address is checked on chain.
				subaccount_id: z.literal(subaccountId).nullish(),
				deposit_address: addressSchema,
			}),
		),
		readContract(
			environment.chain,
			environment.slowDeposit,
			GET_DEPOSIT_ADDRESS,
			account.slice(2),
			subaccountId.toString(16),
			"0",
		),
	]);
	if (
		answer.wallet !== account ||
		!onChain ||
		word(answer.deposit_address) !== onChain
	) {
		throw new DepositMethodUnsupportedError(
			"Derive's deposit address is not the one SlowDeposit gives for this account",
		);
	}
	return answer.deposit_address;
}

async function prepare(
	request: DeriveDepositRequest,
	{ amountAtoms }: Amounts,
): Promise<DepositSteps> {
	const { account, subaccountId, environment, network } = request;
	const listing = await readListings(request);
	const { symbol } = listing;
	// The subaccount's risk manager cannot be read without signing.
	if (!listing.everywhere) {
		throw new DepositMethodUnsupportedError(
			`Not every Derive risk manager takes ${symbol}`,
		);
	}
	const [minimum, native] = await Promise.all([
		readMinimum(request, listing),
		readRegisteredAsset(request, listing),
		assertSubaccount(request),
	]);
	assertDepositAmount("Derive", symbol, amountAtoms, minimum);
	const depositAddress = await registerDepositAddress(request);
	return {
		method: "deposit-address",
		sourceChain: `eip155:${environment.chainId}`,
		...plainTransfer(
			{
				address: native ? "native" : listing.token,
				symbol,
				decimals: listing.decimals,
			},
			depositAddress,
		),
		credit: {
			account,
			balance: `subaccount-${subaccountId}`,
			estimatedAtoms: amountAtoms,
			minimumAtoms: String(minimum),
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
			nativeFeeAtoms: null,
		},
		preconditions: {
			accountKnown: true,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				`Send only ${native ? "ETH" : symbol} on ${environment.chain.name}. Another token or chain is not credited.`,
				"Never send less than the minimum; Derive may keep a smaller deposit.",
				"Send before this plan expires. Derive stops watching an unused deposit address after 7 days.",
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network } },
	};
}

const PendingDepositsSchema = z.object({
	wallet: addressSchema,
	pending_deposits: z.array(
		z.looseObject({
			deposit_type: z.string(),
			status: z.string(),
			asset: addressSchema.nullish(),
			amount: atomsSchema.nullish(),
			tx_hash: hashSchema.nullish(),
			subaccount_id: idSchema.nullish(),
			action_id: idSchema.nullish(),
			below_min_deposit: z.boolean(),
			/** When Derive first saw the transfer, in milliseconds. */
			timestamp: idSchema,
		}),
	),
});

const ActionHistorySchema = z.object({
	actions: z.array(
		z.looseObject({
			action_id: idSchema,
			action_type: idSchema,
			status: z.string(),
			l1_sender: addressSchema,
			data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/),
			skip_reason_code: z.string().nullish(),
			updated_at: idSchema,
		}),
	),
	pagination: z.object({ num_pages: idSchema }),
});

/** SlowDeposit's action of the given id, newest page first. */
async function findAction(
	request: DeriveDepositRequest,
	actionId: number,
	since: number,
) {
	for (let page = 1; page <= HISTORY_MAX_PAGES; page++) {
		const { actions, pagination } = await readApi(
			request,
			"public/get_onchain_action_history",
			{
				wallet: request.environment.slowDeposit,
				// Filters on the time of the action's latest change.
				start_timestamp: since,
				page,
				page_size: HISTORY_PAGE_SIZE,
			},
			ActionHistorySchema,
		);
		const action = actions.find((entry) => entry.action_id === actionId);
		if (action !== undefined || page >= pagination.num_pages) {
			return action;
		}
	}
}

/**
 * A deposit action's data: asset (20 bytes), amount (32), subaccount (8) and
 * the owner's wallet (20).
 */
const DEPOSIT_DATA =
	/^0x([0-9a-f]{40})([0-9a-f]{64})([0-9a-f]{16})([0-9a-f]{40})$/;

/**
 * Credited only when exactly one record of the sweep names the transaction and
 * the amount, and the exchange has applied its deposit to the subaccount.
 * Derive's list of pending deposits keeps a swept deposit for a limited time
 * only; an older transaction is not found.
 */
async function confirm(
	request: DeriveDepositRequest,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { account, subaccountId, environment } = request;
	const refused = checkEvmClaim(claim, account, request.network);
	if (refused) {
		return refused;
	}
	const hash = claim.transactionHash.toLowerCase();
	const [{ label, decimals }, { wallet, pending_deposits }] = await Promise.all(
		[
			readListings(request),
			readApi(
				request,
				"public/get_pending_deposits",
				{ wallet: account },
				PendingDepositsSchema,
			),
		],
	);
	if (wallet !== account) {
		throw new DepositMethodUnsupportedError(
			"Derive answered for another wallet",
		);
	}
	const entries = pending_deposits.filter(
		(entry) =>
			entry.deposit_type === "standard" &&
			entry.tx_hash === hash &&
			entry.asset === label,
	);
	// The session key may not read the account's own deposit history.
	if (entries.length === 0) {
		return {
			status: "not_found",
			reason:
				"Derive's public list has no such deposit. It keeps a deposit for a limited time only, so this does not show that the deposit was not credited; check the account's deposit history at Derive",
		};
	}
	const match = matchRecord(entries, claim, ({ amount }) =>
		amount ? decimalAmount(amount, decimals) : "",
	);
	if ("credit" in match) {
		return match.credit;
	}
	const { record: entry } = match;
	if (entry.subaccount_id !== subaccountId) {
		return {
			status: "mismatch",
			message: `deposit_subaccount_mismatch: expected subaccount ${subaccountId}, observed ${entry.subaccount_id}`,
		};
	}
	const pending = (reason: string): DepositCredit => ({
		status: "pending",
		reason,
	});
	if (entry.below_min_deposit) {
		// Derive then gives the whole amount to its Security Module.
		return pending(
			"Derive reports the deposit as below its minimum and has not credited it",
		);
	}
	if (entry.status !== "confirmed" || entry.action_id == null) {
		return pending("Derive has not confirmed the deposit yet");
	}
	const action = await findAction(
		request,
		entry.action_id,
		entry.timestamp - HISTORY_MARGIN_MS,
	);
	if (action === undefined) {
		return pending("Derive's exchange has not applied the deposit yet");
	}
	if (action.status === "applied_with_fallback") {
		return {
			status: "mismatch",
			message: `deposit_subaccount_mismatch: Derive moved the deposit from subaccount ${subaccountId} to the wallet's fallback subaccount`,
		};
	}
	if (action.status !== "applied" || action.skip_reason_code != null) {
		return pending("Derive has not applied the deposit's action");
	}
	const data = DEPOSIT_DATA.exec(action.data.toLowerCase());
	// One sweep takes every transfer that waits, so it may hold more.
	if (
		action.action_type !== DEPOSIT_ACTION ||
		action.l1_sender !== environment.slowDeposit ||
		data === null ||
		`0x${data[1]}` !== label ||
		BigInt(`0x${data[2]}`) < BigInt(entry.amount ?? 0) ||
		BigInt(`0x${data[3]}`) !== BigInt(subaccountId) ||
		`0x${data[4]}` !== account
	) {
		throw new Error(
			"Derive public/get_onchain_action_history request gave an unexpected answer",
		);
	}
	return {
		status: "credited",
		account,
		creditedAmount: decimalAmount(entry.amount ?? "0", decimals),
		creditedAt: action.updated_at,
		entry: { deposit: entry, action },
	};
}

export const derive = defineDepositVenue(
	{
		note: "Live answers only; no deposit has been signed",
		methods: { "deposit-address": { status: "built" } },
		newAccountWarning: "Derive has not seen this account.",
		parse,
		prepare,
		confirm,
	},
	"Derive",
);
