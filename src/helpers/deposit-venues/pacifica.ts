import type { Exchange } from "ccxt";
import { z } from "zod";
import { configuredAddress } from "../account-address";
import {
	checkEvmClaim,
	type DepositClaim,
	type DepositCredit,
	matchRecordWithoutHash,
} from "../deposit-credit";
import {
	type Amounts,
	assertDepositAmount,
	ceilAtoms,
	contractCall,
	type DepositSteps,
	IRREVERSIBLE,
} from "../deposit-prepare";
import {
	addressTopic,
	checkAnswer,
	DepositMethodUnsupportedError,
	decimalAmount,
	EVM_CHAINS,
	type EvmLog,
	readContract,
	readEvmLogs,
	readRpc,
	readSourceAnswer,
	requestSource,
} from "../deposit-source";
import { normalizeBrokerNetworkId } from "../index";
import { defineDepositVenue } from "./venue";

/**
 * Pacifica credits an EVM account when USDC goes through
 * `PcfaBridge.deposit(asset, amount, recipient, memo)` on Arbitrum. Accounts of
 * Solana addresses are a separate family and cannot be credited from Arbitrum.
 *
 * Bridge, token, minimum and the rules for what is not credited:
 * https://docs.pacifica.fi/api-documentation/api/signing/evm and
 * https://docs.pacifica.fi/trading-on-pacifica/deposits-and-withdrawals
 * The API serves no Arbitrum deposit configuration, so the addresses are pinned.
 * The source of the contract behind each bridge proxy is verified on
 * https://sourcify.dev.
 *
 * What loses funds, and is therefore refused or never offered:
 * - Less than 10 USDC. The contract takes any amount above zero, Pacifica does
 *   not credit it, a second deposit does not top it up, and the contract's
 *   recoverUnsupportedToken refuses a token that the bridge has supported.
 * - A plain transfer of USDC to the bridge. It is never credited, and the same
 *   function cannot return it.
 * - Another token, such as USDC.e, or another chain.
 * - A contract wallet as recipient. Pacifica takes requests only under a
 *   secp256k1 signature of the account's key, or of an agent key that the
 *   account itself bound, so such an account could never withdraw:
 *   https://docs.pacifica.fi/api-documentation/api/signing/evm
 *
 * The call takes no value, and a recipient of zero would credit the sender.
 */

const METHOD = "pcfa-bridge-deposit";
const DECIMALS = 6;
/** Off chain only; the contract has no minimum. */
const MINIMUM_ATOMS = 10_000_000n;
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
/** An EOA that delegates under EIP-7702 keeps its key. */
const DELEGATED_CODE = /^0xef0100[0-9a-f]{40}$/i;

const DEPOSIT_SIGNATURE = "deposit(address,uint256,address,bytes)";
const PAUSED = "0x5c975abb";
/** balanceAssetStatus(address): (depositEnabled, withdrawalEnabled) */
const BALANCE_ASSET_STATUS = "0xe1970e11";
const DECIMALS_SELECTOR = "0x313ce567";
/**
 * Deposit(uint8 indexed lane, address indexed asset, address indexed recipient,
 * address depositor, uint256 amount, uint64 nonce, bytes memo, uint64 time)
 */
const DEPOSIT_TOPIC =
	"0xe3f6f544445b39228815e63e3e341f5c4efab2cf92c1b92945fc747657632377";
/** The lane of `deposit`; `spotDeposit` credits no EVM account. */
const BALANCE_LANE_TOPIC = `0x${"0".repeat(64)}`;

/** Arbitrum makes about four blocks a second. */
const SEARCH_BLOCKS = 20_000;
const HISTORY_PAGE_SIZE = 100;
/**
 * Without an API key Pacifica serves about ten history requests a minute:
 * https://docs.pacifica.fi/api-documentation/api/rate-limits
 */
const HISTORY_MAX_PAGES = 10;

const ENVIRONMENTS = {
	mainnet: {
		api: "https://api.pacifica.fi",
		network: "ARBITRUM",
		chainId: 42161,
		bridge: "0xa549288dd12deda8c209e1bae3752edb6ac900b4",
		// Native USDC.
		token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
		symbol: "USDC",
		// Not published: whether a first deposit opens an account.
		opensAccounts: false,
	},
	testnet: {
		api: "https://test-api.pacifica.fi",
		network: "ARBITRUM_SEPOLIA",
		chainId: 421614,
		bridge: "0xf1ebae01a80cde42a9a13b3c14abc9bc30ce7a7b",
		token: "0x0b7557838ace0c0f2a9bce24b005248c1f3505eb",
		symbol: "USDP",
		// Seen on chain: addresses that hold no key got an account and its
		// balance from a deposit alone.
		opensAccounts: true,
	},
} as const;

type Environment = (typeof ENVIRONMENTS)[keyof typeof ENVIRONMENTS];

type PacificaDepositRequest = {
	environment: Environment;
	account: string;
	asset: string;
	network: string;
};

function parse(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): PacificaDepositRequest {
	if (Object.keys(params).length > 0) {
		throw new DepositMethodUnsupportedError(
			"A Pacifica deposit takes no parameters",
		);
	}
	const environment =
		ENVIRONMENTS[broker.isSandboxModeEnabled === true ? "testnet" : "mainnet"];
	const network = normalizeBrokerNetworkId(chain);
	if (network !== environment.network) {
		throw new DepositMethodUnsupportedError(
			`A Pacifica deposit is sent on ${environment.network}, not ${network}`,
		);
	}
	const asset = symbol.trim();
	if (asset.toUpperCase() !== environment.symbol) {
		throw new DepositMethodUnsupportedError(
			`Pacifica takes only ${environment.symbol} on ${environment.network}`,
		);
	}
	const account = configuredAddress(broker, "Pacifica", "EVM wallet address");
	if (account === ZERO_ADDRESS) {
		throw new DepositMethodUnsupportedError(
			"The Pacifica account cannot be the zero address",
		);
	}
	return { environment, account, asset, network };
}

const decimalSchema = z.string().regex(/^-?\d+(\.\d+)?$/);

const AccountSchema = z.object({
	success: z.literal(true),
	data: z.object({
		account_equity: decimalSchema,
		pending_balance: decimalSchema,
		effective_daily_deposit_limit_usd: decimalSchema,
	}),
});

const UnknownAccountSchema = z.object({
	success: z.literal(false),
	error: z.literal("Account not found"),
});

/** The account as Pacifica has it, or null when it has none. */
async function readAccount({ environment, account }: PacificaDepositRequest) {
	const source = "Pacifica account request";
	const response = await requestSource(
		`${environment.api}/api/v1/account?account=${account}`,
	);
	if (response.status === 404) {
		const body: unknown = await response.json().catch(() => null);
		checkAnswer(source, body, UnknownAccountSchema);
		return null;
	}
	return (await readSourceAnswer(source, response, AccountSchema)).data;
}

type Account = NonNullable<Awaited<ReturnType<typeof readAccount>>>;

/**
 * Pacifica caps an account's equity and holds what is above the cap in
 * `pending_balance`:
 * https://docs.pacifica.fi/api-documentation/api/rest-api/account/get-account-info
 */
function assertBelowCap(account: Account, amountAtoms: string): void {
	const atoms = (amount: string) =>
		amount.startsWith("-") ? 0n : ceilAtoms(amount, DECIMALS);
	const room =
		atoms(account.effective_daily_deposit_limit_usd) -
		atoms(account.account_equity) -
		atoms(account.pending_balance);
	if (BigInt(amountAtoms) > room) {
		throw new Error(
			`deposit_amount_above_maximum: Pacifica would hold part of this deposit back: the account has room for ${room > 0n ? room : 0n} atoms under its cap`,
		);
	}
}

/** Refuses when the chain does not have the bridge as it is pinned here. */
async function assertChainTakes({
	environment,
	account,
}: PacificaDepositRequest): Promise<{ withdrawable: boolean }> {
	const { bridge, token, symbol } = environment;
	const chain = EVM_CHAINS[environment.chainId];
	const [code, paused, status, decimals] = await Promise.all([
		readRpc(
			chain,
			"eth_getCode",
			[account, "latest"],
			z.string().regex(/^0x[0-9a-f]*$/i),
		),
		readContract(chain, bridge, PAUSED),
		readContract(chain, bridge, BALANCE_ASSET_STATUS, token.slice(2)),
		readContract(chain, token, DECIMALS_SELECTOR),
	]);
	if (code !== "0x" && !DELEGATED_CODE.test(code)) {
		throw new DepositMethodUnsupportedError(
			"The account is a contract wallet, which cannot sign Pacifica's requests and so could never withdraw",
		);
	}
	const [depositEnabled, withdrawalEnabled] = status;
	if (
		paused.length !== 1 ||
		status.length !== 2 ||
		decimals[0] !== BigInt(DECIMALS)
	) {
		throw new DepositMethodUnsupportedError(
			`The contracts of ${chain.name} do not match Pacifica's ${symbol} bridge`,
		);
	}
	if (paused[0] !== 0n) {
		throw new DepositMethodUnsupportedError(
			"Pacifica's deposit contract is paused",
		);
	}
	if (depositEnabled !== 1n) {
		throw new DepositMethodUnsupportedError(
			`Pacifica's deposit contract does not take ${symbol} now`,
		);
	}
	return { withdrawable: withdrawalEnabled === 1n };
}

async function prepare(
	request: PacificaDepositRequest,
	{ amountAtoms }: Amounts,
): Promise<DepositSteps> {
	const { environment, account, network } = request;
	const { chainId, bridge, token, symbol, opensAccounts } = environment;
	assertDepositAmount("Pacifica", symbol, amountAtoms, MINIMUM_ATOMS);
	const [{ withdrawable }, known] = await Promise.all([
		assertChainTakes(request),
		readAccount(request),
	]);
	if (known === null) {
		if (!opensAccounts) {
			throw new Error(
				"deposit_account_unknown: Pacifica has no account for this wallet; make its first deposit in Pacifica's app",
			);
		}
	} else {
		assertBelowCap(known, amountAtoms);
	}
	return {
		method: METHOD,
		sourceChain: `eip155:${chainId}`,
		...contractCall({
			asset: { address: token, symbol, decimals: DECIMALS },
			to: bridge,
			amountAtoms,
			signature: DEPOSIT_SIGNATURE,
			args: [token, amountAtoms, account, "0x"],
		}),
		credit: {
			account,
			balance: null,
			estimatedAtoms: amountAtoms,
			minimumAtoms: String(MINIMUM_ATOMS),
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
			nativeFeeAtoms: null,
		},
		preconditions: {
			accountKnown: known !== null,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				`Deposit only by calling deposit(); a plain transfer of ${symbol} to the contract is never credited.`,
				...(withdrawable
					? []
					: [`Pacifica's contract has withdrawals of ${symbol} switched off.`]),
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network } },
	};
}

const HistorySchema = z.object({
	success: z.literal(true),
	data: z.array(
		z.looseObject({
			amount: decimalSchema,
			pending_balance: decimalSchema,
			event_type: z.string(),
			created_at: z.number().int(),
		}),
	),
	has_more: z.boolean(),
	next_cursor: z.string().nullish(),
});

/**
 * The entries of the account's balance history back to `since`. Entries name no
 * transaction, and trades are left out unless asked for:
 * https://docs.pacifica.fi/api-documentation/api/rest-api/account/get-account-balance-history
 *
 * Entries were seen to come newest first, which the page above does not state.
 * Reading stops at an older entry only while what was read keeps that order.
 */
async function readHistory(
	{ environment, account }: PacificaDepositRequest,
	since: number,
) {
	const entries: z.infer<typeof HistorySchema>["data"] = [];
	let cursor: string | undefined;
	for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
		const query = new URLSearchParams({
			account,
			limit: String(HISTORY_PAGE_SIZE),
			...(cursor && { cursor }),
		});
		const answer = await readSourceAnswer(
			"Pacifica balance history request",
			await requestSource(
				`${environment.api}/api/v1/account/balance/history?${query}`,
			),
			HistorySchema,
		);
		entries.push(...answer.data);
		const newestFirst = entries.every(
			(entry, i) => entry.created_at <= (entries[i - 1] ?? entry).created_at,
		);
		const oldest = entries.at(-1);
		if (
			!answer.has_more ||
			(newestFirst && oldest && oldest.created_at < since)
		) {
			return entries;
		}
		if (!answer.next_cursor) {
			break;
		}
		cursor = answer.next_cursor;
	}
	// An unread entry could be a second match.
	throw new Error("Pacifica balance history could not be read to its end");
}

function depositTopics({ environment, account }: PacificaDepositRequest) {
	return [
		DEPOSIT_TOPIC,
		BALANCE_LANE_TOPIC,
		addressTopic(environment.token),
		addressTopic(account),
	];
}

/** The second word of the data. */
const depositAmount = (data: string) =>
	decimalAmount(BigInt(`0x${data.slice(66, 130)}`), DECIMALS);

/** The amounts that the logs deposit for the account through the bridge. */
function depositedAmounts(
	request: PacificaDepositRequest,
	logs: EvmLog[],
): string[] {
	const topics = depositTopics(request);
	return logs
		.filter(
			(log) =>
				log.address.toLowerCase() === request.environment.bridge &&
				topics.every((topic, i) => log.topics[i]?.toLowerCase() === topic),
		)
		.map((log) => depositAmount(log.data));
}

/**
 * Credited only when the transaction deposits the amount for the account and
 * a deposit entry of that amount can be of no other deposit: see
 * matchRecordWithoutHash. A deposit that Pacifica holds back under its cap
 * stays pending here.
 */
async function confirm(
	request: PacificaDepositRequest,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { environment, account, network } = request;
	const refused = checkEvmClaim(claim, account, network);
	if (refused) {
		return refused;
	}
	if (claim.amount < Number(decimalAmount(MINIMUM_ATOMS, DECIMALS))) {
		return {
			status: "mismatch",
			message:
				"deposit_amount_below_minimum: Pacifica does not credit a deposit below 10 USDC",
		};
	}
	const chain = EVM_CHAINS[environment.chainId];
	const match = await matchRecordWithoutHash(chain, claim, {
		searchBlocks: SEARCH_BLOCKS,
		sent: async (_, logs) => depositedAmounts(request, logs),
		candidates: async (fromBlock, toBlock) =>
			(
				await readEvmLogs(
					chain,
					environment.bridge,
					depositTopics(request),
					fromBlock,
					toBlock,
				)
			)
				.filter(({ data }) => Number(depositAmount(data)) === claim.amount)
				.map((log) => log.transactionHash),
		// Money released from `pending_balance` is a `deposit_release`, which
		// belongs to no one transaction.
		records: async (since) =>
			(await readHistory(request, since)).filter(
				(entry) =>
					entry.event_type === "deposit" &&
					Number(entry.amount) === claim.amount,
			),
		timeOf: (entry) => entry.created_at,
	});
	if ("credit" in match) {
		return match.credit;
	}
	const entry = match.record;
	if (Number(entry.pending_balance) !== 0) {
		return {
			status: "pending",
			reason:
				"Pacifica holds money of the account back, so its entry does not show that all of this deposit was credited",
		};
	}
	return {
		status: "credited",
		account,
		creditedAmount: entry.amount,
		creditedAt: entry.created_at,
		entry,
	};
}

export const pacifica = defineDepositVenue(
	{
		note: "Live reads only; no deposit has been signed",
		methods: { [METHOD]: { status: "built" } },
		// Only a testnet deposit is prepared for an account Pacifica has not seen.
		newAccountWarning:
			"Pacifica has not seen this account; this testnet deposit opens it.",
		parse,
		prepare,
		confirm,
	},
	"Pacifica",
);
