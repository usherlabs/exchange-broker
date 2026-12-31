import { computeHashOnElements } from "@scure/starknet";
import { type Exchange, Precise } from "ccxt";
import { z } from "zod";
import { configuredAddress } from "../account-address";
import {
	checkEvmClaim,
	type DepositClaim,
	type DepositCredit,
	matchRecord,
	REPORTED_FAILED,
} from "../deposit-credit";
import {
	type Amounts,
	assertDepositAmount,
	contractCall,
	type DepositSteps,
	IRREVERSIBLE,
} from "../deposit-prepare";
import {
	DepositMethodUnsupportedError,
	EVM_CHAINS,
	readContract,
	readRpc,
	readSourceAnswer,
	requestSource,
} from "../deposit-source";
import { normalizeBrokerNetworkId } from "../index";
import { getErrorMessage } from "../shared/errors";
import { defineDepositVenue } from "./venue";

/**
 * Deposits to Paradex through the StarkGate bridge on Ethereum, for the
 * account that Paradex derives from an EVM wallet's address.
 *
 * The call is depositWithMessage(token, amount, l2Recipient, message), with
 * the Paraclear contract as l2Recipient and the account's Paradex (Starknet)
 * address as the message. Paradex's own web app deposits this way
 * (app.paradex.trade, its single-step deposit), and on mainnet Paraclear is
 * called while the message is received. A plain deposit(token, amount,
 * account) is not offered: on mainnet its message calls the USDC token and the
 * bridge only, not Paraclear. Paradex documents an automatic transfer to
 * Paraclear (docs.paradex.trade, deposits from Ethereum wallets); nothing
 * public proves it for that call, so the USDC could stay outside Paraclear.
 * Paradex's public RPC hides event values and balances, so only the account's
 * owner can see a credit.
 *
 * The account is that of the configured WALLET_ADDRESS. Its address is the
 * Starknet contract address of the EVM account class with the wallet address as
 * salt and signer (docs.paradex.trade, API authentication, "Address
 * computation"), so it is computed here and needs no key. Paradex's public
 * GET /v1/onboarding must give the same one and say that it exists. A wallet
 * that first signed in the older way, with a Starknet key derived from a
 * signature, has another account that only its private key leads to; Paradex
 * refuses the query for it, and so does this module.
 *
 * API_SECRET is a Paradex read-only token, which only `Deposit` sends, to read
 * the account's transfers. The wallet's private key is never read.
 *
 * What loses funds, and is never returned here:
 * - A plain ERC-20 transfer to the bridge contract is not credited.
 * - An EVM address as the Starknet recipient sends the USDC to an address that
 *   nobody controls.
 * - A transfer on public Starknet does not reach Paradex, which is its own
 *   chain.
 * - Paradex's single-use deposit addresses expire and have their own minimums.
 *   Creating one is a write on the account, so that route is not offered.
 *
 * Limits: 500,000 USDC per deposit
 * (docs.paradex.trade/docs/accounts/wallet-overview). No minimum is documented
 * for this route and the contract has none. The call pays a message fee in
 * ETH, estimateDepositFeeWei(), which is not returned. The contract takes a fee
 * from 0.000001 to 0.01 ETH (Fees.sol; 1 wei or more on testnet).
 *
 * Sources: GET /v1/system/config, GET /v1/onboarding, GET /v1/account/info and
 * GET /v1/transfers on api.prod.paradex.trade (docs.paradex.trade). The bridge
 * is StarknetTokenBridge, verified on sourcify.dev (implementation
 * 0xDcbD52FFaF81BF0aA5bD38B0c15F60345e8Eec86 on Ethereum). The addresses below
 * were read from the config and checked against the contracts.
 */

const ENVIRONMENTS = {
	mainnet: {
		api: "https://api.prod.paradex.trade",
		network: "ETHEREUM",
		chainId: 1,
		chain: EVM_CHAINS[1],
		usdc: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
		bridge: "0xe3cbe3a636ab6a754e9e41b12b09d09ce9e53db3",
		l2Usdc: "0x7348407ebad690fec0cc8597e87dc16ef7b269a655ff72587dafff83d462be2",
		l2Bridge:
			"0x655842814fbfdbe22a1c1ad311d3706ce8a7d337bcb67cd53b0ed7b019c6353",
		paraclear:
			"0x3ca9388f8d4e04adecbd7b06b9b24a33030a593522248a7bddd87afc0b61a0c",
	},
	testnet: {
		api: "https://api.testnet.paradex.trade",
		network: "SEPOLIA",
		chainId: 11155111,
		chain: EVM_CHAINS[11155111],
		usdc: "0x29a873159d5e14acbd63913d4a7e2df04570c666",
		bridge: "0x84162062cca7e45466bf07186450f050ae314adc",
		l2Usdc: "0x23a50e0cc0f9e128f437a0650dfc922a01403cf1e8c449bc6fdb32fb0805536",
		l2Bridge:
			"0x3a4dd803da5a8a7a0a330868dcd26dca718a1d6f876ab3a55423aed09fd2093",
		paraclear:
			"0x5b0669ad81fa0ddba0f44bd2ca25ce5194ea8f165fd3699b2ffad1a247ab6e5",
	},
} as const;

const SYMBOL = "USDC";
const DECIMALS = 6;
const MAXIMUM_ATOMS = 500_000n * 10n ** BigInt(DECIMALS);
/** Fees.sol: the bridge reverts above this msg.value. */
const MAXIMUM_FEE_WEI = 10n ** 16n;
const SIGNATURE = "depositWithMessage(address,uint256,uint256,uint256[])";
/** estimateDepositFeeWei() and isServicingToken(address) on the L1 bridge. */
const ESTIMATE_DEPOSIT_FEE = "0xaf8bc15e";
const IS_SERVICING_TOKEN = "0x0c6f8664";
/** Starknet selectors (starknet_keccak) of the named Paradex functions. */
const STARKNET = {
	get_l1_token:
		"0x2dd3fc201e4da6681550a76dd6493603d5993cb332beba76c0e7ee17c4b4605",
	get_deposits_paused:
		"0x473f4181772b6fff257a1e284b643e912d226f527bc022049724012df6f895",
	getSettlementTokenAsset:
		"0x3a8fd021b249d2f94a40df44ca3ff4dc113856886cb7bedae523721d76db438",
	get_authorized_bridges:
		"0x39087e313f236a6ccf298bbd8c86d76aa7405e7c3e8d30e6d50609f57bb844d",
	is_owner: "0xd682fdeedea6d7edc10c60b7f4feb26bba9c226f7f49d20537e0a5c8e4dca4",
	handle_deposit_with_message:
		"0x8bce41827dd5484d80312a2e43bc42a896e3fcf75bf84c2b49339168dfa00a",
} as const;
/** `paraclear_evm_account_hash` of both environments' system config. */
const EVM_ACCOUNT_CLASS =
	0x073414441639dcd11d1846f287650a00c60c416b9d3ba45d31c651672125b2c2n;
/** Starknet's bound on a contract address. */
const ADDRESS_BOUND = 2n ** 251n - 256n;
const HISTORY_PAGE_SIZE = 100;
const HISTORY_MAX_PAGES = 50;
const ONE_DAY_MS = 86_400_000;

export type ParadexDepositRequest = {
	environment: (typeof ENVIRONMENTS)[keyof typeof ENVIRONMENTS];
	/** Holds the read-only token. */
	broker: Exchange;
	/** The configured EVM wallet, which owns the Paradex account. */
	owner: string;
	asset: string;
	network: string;
};

function parseParadexDepositRequest(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): ParadexDepositRequest {
	if (Object.keys(params).length > 0) {
		throw new DepositMethodUnsupportedError(
			"A Paradex deposit takes no parameters",
		);
	}
	const asset = symbol.trim();
	if (asset.toUpperCase() !== SYMBOL) {
		throw new DepositMethodUnsupportedError(
			`Only ${SYMBOL} can be deposited to Paradex this way, not ${asset}`,
		);
	}
	const environment =
		ENVIRONMENTS[broker.isSandboxModeEnabled === true ? "testnet" : "mainnet"];
	const network = normalizeBrokerNetworkId(chain);
	if (network !== environment.network) {
		throw new DepositMethodUnsupportedError(
			`A Paradex deposit is sent on ${environment.network}, not ${network}`,
		);
	}
	return {
		environment,
		broker,
		owner: configuredAddress(broker, "Paradex"),
		asset,
		network,
	};
}

const feltSchema = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/);
const feltsSchema = z.array(feltSchema);

const OnboardingSchema = z.object({
	address: feltSchema,
	exists: z.boolean(),
});

const canonicalFelt = (felt: string | bigint) =>
	`0x${BigInt(felt).toString(16)}`;

/** The address of the wallet's EVM account on Paradex's chain. */
export function paradexAccountAddress(wallet: string): string {
	const eth = BigInt(wallet);
	const hash = (values: bigint[]) =>
		BigInt(computeHashOnElements(values) as string);
	const prefix = BigInt(
		`0x${Buffer.from("STARKNET_CONTRACT_ADDRESS").toString("hex")}`,
	);
	// The constructor takes an Eip191 signer (3) and no guardian (1).
	const address = hash([
		prefix,
		0n,
		eth,
		EVM_ACCOUNT_CLASS,
		hash([3n, eth, 1n]),
	]);
	return canonicalFelt(address % ADDRESS_BOUND);
}

/**
 * A deployed account can change its owner and keeps its address, so it is asked
 * whether the wallet still is one. An account that is not deployed yet still
 * has the wallet as its owner.
 */
async function assertStillOwned(
	request: ParadexDepositRequest,
	l2: RpcEndpoint,
	account: string,
): Promise<void> {
	let owns: string[];
	try {
		// The signer is Eip191 (3) and the wallet.
		owns = await readStarknet(l2, account, "is_owner", "0x3", request.owner);
	} catch (error) {
		if (getErrorMessage(error).endsWith("Contract not found")) return;
		throw error;
	}
	if (BigInt(owns[0] ?? 0) !== 1n) {
		throw new Error(
			`deposit_account_unknown: ${request.owner} no longer owns the Paradex account ${account}`,
		);
	}
}

/**
 * The account of the configured wallet, once Paradex names the same one and
 * has it.
 */
async function readAccount({
	environment,
	owner,
}: ParadexDepositRequest): Promise<string> {
	const account = paradexAccountAddress(owner);
	const query = new URLSearchParams({
		account_signer_type: "eip191",
		eth_address: owner,
	});
	const source = "Paradex onboarding request";
	const response = await requestSource(
		`${environment.api}/v1/onboarding?${query}`,
	);
	if (response.status === 400) {
		throw new Error(
			`deposit_account_unknown: Paradex gives no EVM account for ${owner}, for example because the wallet has an older Starknet-key account, which the broker cannot verify`,
		);
	}
	const { address, exists } = await readSourceAnswer(
		source,
		response,
		OnboardingSchema,
	);
	if (BigInt(address) !== BigInt(account)) {
		throw new DepositMethodUnsupportedError(
			`Paradex names another account for ${owner} than the ${account} that the wallet address gives`,
		);
	}
	// Whether a deposit to an account that is not onboarded is credited is not
	// documented.
	if (!exists) {
		throw new Error(
			`deposit_account_unknown: Paradex has no account for ${owner} yet; sign in to Paradex with the wallet first`,
		);
	}
	return account;
}

const ConfigSchema = z.object({
	l1_chain_id: z.string(),
	paraclear_address: feltSchema,
	starknet_fullnode_rpc_url: z.string(),
	bridged_tokens: z.array(
		z.object({
			symbol: z.string(),
			decimals: z.number().int(),
			l1_token_address: feltSchema,
			l1_bridge_address: feltSchema,
			l2_token_address: feltSchema,
			l2_bridge_address: feltSchema,
		}),
	),
});

/**
 * Paradex's Starknet RPC, after its config agrees with the pinned addresses.
 * A config that names another address is not trusted.
 */
async function readConfig({
	environment,
}: ParadexDepositRequest): Promise<RpcEndpoint> {
	const source = "Paradex system config request";
	const config = await readSourceAnswer(
		source,
		await requestSource(`${environment.api}/v1/system/config`),
		ConfigSchema,
	);
	const [token, ...others] = config.bridged_tokens.filter(
		(entry) => entry.symbol === SYMBOL,
	);
	const same = (read: string | undefined, pinned: string) =>
		read !== undefined && BigInt(read) === BigInt(pinned);
	const url = URL.parse(config.starknet_fullnode_rpc_url);
	const disagreements = {
		l1_chain_id: config.l1_chain_id !== String(environment.chainId),
		paraclear_address: !same(config.paraclear_address, environment.paraclear),
		"USDC entry": token === undefined || others.length > 0,
		decimals: token?.decimals !== DECIMALS,
		l1_token_address: !same(token?.l1_token_address, environment.usdc),
		l1_bridge_address: !same(token?.l1_bridge_address, environment.bridge),
		l2_token_address: !same(token?.l2_token_address, environment.l2Usdc),
		l2_bridge_address: !same(token?.l2_bridge_address, environment.l2Bridge),
		starknet_fullnode_rpc_url: !(
			url?.protocol === "https:" && url.hostname.endsWith(".paradex.trade")
		),
	};
	const wrong = Object.entries(disagreements).find(([, differs]) => differs);
	if (wrong) {
		throw new DepositMethodUnsupportedError(
			`Paradex system config has an unexpected ${wrong[0]}`,
		);
	}
	return { name: "Paradex chain", rpc: config.starknet_fullnode_rpc_url };
}

type RpcEndpoint = Parameters<typeof readRpc>[0];

/** A view of a Paradex chain contract. */
function readStarknet(
	chain: RpcEndpoint,
	contract: string,
	name: keyof typeof STARKNET,
	...calldata: string[]
): Promise<string[]> {
	return readRpc(
		chain,
		"starknet_call",
		[
			{
				contract_address: contract,
				entry_point_selector: STARKNET[name],
				calldata,
			},
			"latest",
		],
		feltsSchema,
	);
}

/** Checks the pinned contracts on both chains and gives the message fee. */
async function readBridge(
	{ environment }: ParadexDepositRequest,
	l2: RpcEndpoint,
): Promise<bigint> {
	const { chain, bridge, usdc, l2Usdc, l2Bridge, paraclear } = environment;
	const [serviced, fee, l1Token, settlement, bridges, paused] =
		await Promise.all([
			readContract(chain, bridge, IS_SERVICING_TOKEN, usdc.slice(2)),
			readContract(chain, bridge, ESTIMATE_DEPOSIT_FEE),
			readStarknet(l2, l2Bridge, "get_l1_token", l2Usdc),
			readStarknet(l2, paraclear, "getSettlementTokenAsset"),
			readStarknet(l2, paraclear, "get_authorized_bridges"),
			readStarknet(l2, paraclear, "get_deposits_paused"),
		]);
	const holds = (felt: string | undefined, expected: string) =>
		felt !== undefined && BigInt(felt) === BigInt(expected);
	if (
		serviced[0] !== 1n ||
		!holds(l1Token[0], usdc) ||
		!holds(settlement[0], l2Usdc) ||
		// The first word is the number of bridges.
		!bridges.slice(1).some((entry) => holds(entry, l2Bridge))
	) {
		throw new DepositMethodUnsupportedError(
			"Paradex's contracts do not link the pinned bridge, USDC and Paraclear",
		);
	}
	if (!holds(paused[0], "0x0")) {
		throw new DepositMethodUnsupportedError("Paradex has paused deposits");
	}
	const [wei] = fee;
	if (wei === undefined || wei <= 0n || wei > MAXIMUM_FEE_WEI) {
		throw new DepositMethodUnsupportedError(
			"The bridge gave a message fee that it would not take",
		);
	}
	return wei;
}

const EstimateSchema = z.object({
	overall_fee: feltSchema,
	unit: z.literal("WEI"),
});

/**
 * Runs the message of this deposit on Paradex's chain without sending it. A
 * message that would fail, or cost more than the fee paid with it, would leave
 * the USDC waiting on Ethereum. It does not check the recipient: the estimate
 * also passes for an EVM address, so the account is checked in readAccount.
 */
async function assertMessageRuns(
	{ environment, owner }: ParadexDepositRequest,
	l2: RpcEndpoint,
	account: string,
	amountAtoms: string,
	fee: bigint,
): Promise<void> {
	const { bridge, l2Bridge, usdc, paraclear } = environment;
	const estimate = await readRpc(
		l2,
		"starknet_estimateMessageFee",
		[
			{
				from_address: bridge,
				to_address: l2Bridge,
				entry_point_selector: STARKNET.handle_deposit_with_message,
				// token, sender, recipient, amount (low, high), message
				payload: [
					usdc,
					owner,
					paraclear,
					canonicalFelt(BigInt(amountAtoms)),
					"0x0",
					"0x1",
					account,
				],
			},
			"latest",
		],
		EstimateSchema,
	);
	if (BigInt(estimate.overall_fee) > fee) {
		throw new DepositMethodUnsupportedError(
			`The bridge's message fee of ${fee} wei does not cover the ${BigInt(estimate.overall_fee)} wei that Paradex's chain needs`,
		);
	}
}

async function prepareParadexDeposit(
	request: ParadexDepositRequest,
	{ amountAtoms }: Amounts,
): Promise<DepositSteps> {
	const { environment, network } = request;
	assertDepositAmount("Paradex", SYMBOL, amountAtoms, 1n);
	if (BigInt(amountAtoms) > MAXIMUM_ATOMS) {
		throw new Error(
			"deposit_amount_above_maximum: Paradex takes at most 500000 USDC in one deposit",
		);
	}
	const [account, l2] = await Promise.all([
		readAccount(request),
		readConfig(request),
	]);
	await assertStillOwned(request, l2, account);
	const fee = await readBridge(request, l2);
	await assertMessageRuns(request, l2, account, amountAtoms, fee);
	const { usdc, bridge, paraclear, chainId } = environment;
	return {
		method: "starkgate-deposit",
		sourceChain: `eip155:${chainId}`,
		...contractCall({
			asset: { address: usdc, symbol: SYMBOL, decimals: DECIMALS },
			to: bridge,
			amountAtoms,
			signature: SIGNATURE,
			args: [usdc, amountAtoms, paraclear, [account]],
			nativeFeeAtoms: String(fee),
		}),
		credit: {
			// The plan's account is an EVM address: the wallet that owns the
			// Paradex account, whose address is the message in the call.
			account: request.owner,
			balance: null,
			estimatedAtoms: amountAtoms,
			minimumAtoms: "1",
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
			nativeFeeAtoms: String(fee),
		},
		preconditions: {
			accountKnown: true,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				`Credits Paradex account ${account}.`,
				"Deposit only by this call. A plain transfer of USDC to the bridge is not credited.",
				`The call also pays ${new Precise(String(fee)).div(new Precise("1000000000000000000"))} ETH to the bridge as its message fee, which is not returned.`,
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network } },
	};
}

const TransfersSchema = z.object({
	next: z.string().nullish(),
	results: z.array(
		// The docs give every field as optional.
		z.looseObject({
			kind: z.string().optional(),
			/** PENDING, AVAILABLE, COMPLETED or FAILED. */
			status: z.string().optional(),
			account: feltSchema.optional(),
			token: z.string().optional(),
			external_txn_hash: z.string().optional(),
			amount: z.string().optional(),
			created_at: z.number().int().optional(),
			last_updated_at: z.number().int().optional(),
		}),
	),
});

type Transfer = z.infer<typeof TransfersSchema>["results"][number];

/** A JSON Web Token. A private key never has this shape, so none is sent. */
const TOKEN = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Reads with the account's read-only token. */
async function readPrivate<T>(
	{ environment, broker }: ParadexDepositRequest,
	path: string,
	schema: z.ZodType<T>,
): Promise<T> {
	const token = broker.privateKey?.trim() ?? "";
	if (!TOKEN.test(token)) {
		throw new DepositMethodUnsupportedError(
			"A Paradex deposit is confirmed with a read-only token of the account as API_SECRET",
		);
	}
	const response = await requestSource(
		`${environment.api}/v1/${path}`,
		undefined,
		{ authorization: `Bearer ${token}` },
	);
	if (response.status === 401 || response.status === 403) {
		throw new Error(
			"AuthenticationError: Paradex refused the read-only token; it may be wrong, revoked or expired",
		);
	}
	return readSourceAnswer(
		`Paradex ${path.split("?")[0]} request`,
		response,
		schema,
	);
}

/** The account's USDC deposits that name the Ethereum transaction. */
async function readDeposits(
	request: ParadexDepositRequest,
	account: string,
	claim: DepositClaim,
): Promise<(Transfer & { amount: string })[]> {
	// The transfers are those of the token's account.
	const { results } = await readPrivate(
		request,
		"account/info",
		z.object({ results: z.array(z.object({ account: feltSchema })) }),
	);
	if (!results.some((info) => BigInt(info.account) === BigInt(account))) {
		throw new Error(
			`deposit_address_mismatch: the read-only token is of another Paradex account than ${account}`,
		);
	}
	const hash = claim.transactionHash.toLowerCase();
	const deposits: (Transfer & { amount: string })[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
		const query = new URLSearchParams({
			page_size: String(HISTORY_PAGE_SIZE),
			...(claim.since !== undefined && {
				start_at: String(claim.since - ONE_DAY_MS),
			}),
			...(cursor && { cursor }),
		});
		const answer = await readPrivate(
			request,
			`transfers?${query}`,
			TransfersSchema,
		);
		for (const entry of answer.results) {
			if (
				entry.kind !== "DEPOSIT" ||
				entry.token !== SYMBOL ||
				entry.external_txn_hash?.toLowerCase() !== hash ||
				(entry.account !== undefined &&
					BigInt(entry.account) !== BigInt(account))
			) {
				continue;
			}
			const { amount } = entry;
			if (amount === undefined || !/^[0-9]+(\.[0-9]+)?$/.test(amount)) {
				throw new Error("Paradex transfers request gave an unexpected answer");
			}
			deposits.push({ ...entry, amount });
		}
		if (!answer.next) {
			return deposits;
		}
		cursor = answer.next;
	}
	// An unread entry could be a second match.
	throw new Error("Paradex transfers could not be read to their end");
}

/**
 * Credited only when exactly one of Paradex's transfers matches and it is
 * COMPLETED. AVAILABLE is not yet a credit.
 */
async function confirmParadexDeposit(
	request: ParadexDepositRequest,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const refused = checkEvmClaim(claim, request.owner, request.network);
	if (refused) {
		return refused;
	}
	const account = await readAccount(request);
	const match = matchRecord(
		await readDeposits(request, account, claim),
		claim,
		(entry) => entry.amount,
	);
	if ("credit" in match) {
		return match.credit;
	}
	const { record } = match;
	// Not final: Paradex's API says a failed deposit can be retried.
	if (record.status === "FAILED") {
		return { status: "pending", reason: REPORTED_FAILED };
	}
	if (record.status !== "COMPLETED") {
		return {
			status: "pending",
			reason: "Paradex has not completed the deposit yet",
		};
	}
	const creditedAt = record.last_updated_at ?? record.created_at;
	if (creditedAt === undefined) {
		throw new Error("Paradex transfers request gave an unexpected answer");
	}
	return {
		status: "credited",
		account: request.owner,
		creditedAmount: new Precise(record.amount).toString(),
		creditedAt,
		entry: record,
	};
}

export const paradex = defineDepositVenue(
	{
		note: "EVM-wallet accounts only; live public answers checked; no deposit has been signed",
		methods: { "starkgate-deposit": { status: "built" } },
		newAccountWarning: "Paradex has not seen this account.",
		parse: parseParadexDepositRequest,
		prepare: prepareParadexDeposit,
		confirm: confirmParadexDeposit,
	},
	"Paradex",
);
