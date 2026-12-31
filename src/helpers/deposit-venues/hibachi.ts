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
	ceilAtoms,
	contractCall,
	type DepositSteps,
	IRREVERSIBLE,
} from "../deposit-prepare";
import {
	addressTopic,
	DepositMethodUnsupportedError,
	EVM_CHAINS,
	readContract,
	readEvmTransaction,
	readSourceAnswer,
	requestSource,
} from "../deposit-source";
import { normalizeBrokerNetworkId } from "../index";
import { defineDepositVenue } from "./venue";

/**
 * Deposits to Hibachi by `deposit(accountAddress, assetId, amount, amountFees)`
 * of its settlement contract on Arbitrum, for an existing wallet (trustless)
 * account.
 *
 * Sources:
 * - Contract address, chains and tokens:
 *   api-doc.hibachi.xyz/docs/getting-started.md
 * - Contract code: the Sourcify match of the proxy's implementation,
 *   0x336923467bab47ECA5FC95D5CD16900CBE33af1A, on chain 42161
 * - Account kinds and their keys: api-doc.hibachi.xyz/api/definitions.md
 * - Chains, token and deposit fee at runtime:
 *   data-api.hibachi.xyz/market/inventory
 * - History: api-doc.hibachi.xyz/accountapi, GET /capital/history. CCXT's
 *   recorded sample of it lists a deposit of 6.130000 under the hash of a
 *   deposit() of 6130000 atoms on Arbitrum
 *   (0x8dcd7bd1155b5624fb5e38a1365888f712ec633a57434340e05080c70b0e3bba).
 * - Hibachi's own web app, the script of hibachi.xyz: for a wallet account and
 *   USDT on Arbitrum it calls deposit() with the account's `address`, no fee
 *   amount, and shows no deposit fee. Its key store gives each account key the
 *   key's Ethereum address as that address.
 *
 * The credited account is therefore the address of the account's ECDSA key, not
 * the wallet that owns the account or sends the deposit. No document says that
 * the server holds the same address, so assertAccountKnown is what proves it.
 * The app uses a deposit address, not this contract, for an exchange-managed
 * (email, Google, Apple) account, whose key Hibachi holds, so it is refused.
 *
 * What loses funds, and why each is refused:
 * - Another network: Hibachi says the funds stay locked on chain
 *   (docs.hibachi.xyz/faq.md). Only Arbitrum is accepted.
 * - Arc: USDC there must go as an ERC-20 transfer to a deposit address, never
 *   as Arc's native coin (docs.hibachi.xyz, signing up). This contract is not on
 *   Arc, so Arc is refused.
 * - Another token: only USDT, the contract's asset 1, is accepted. USDC is
 *   taken by deposit address only; the contract has no entry for it.
 * - A plain transfer to the contract is credited to nobody. The plan is always
 *   the contract call.
 * - A deposit no larger than the fee is rejected
 *   (api-doc.hibachi.xyz/v2/deposits.md), and no source says it is returned.
 *   That page says the fee is taken out of the deposit and may differ slightly
 *   from the published estimate, so the amount must exceed twice the estimate.
 * - An account that Hibachi does not know: see assertAccountKnown.
 * - A wallet without deterministic (RFC 6979) signatures, such as Safe or
 *   MPCVault, can lose access to its account. The broker cannot see the wallet,
 *   so the plan warns of it.
 */

const CHAIN_ID = 42161;
const NETWORK = "ARBITRUM";
const CHAIN = EVM_CHAINS[CHAIN_ID];
const API = "https://api.hibachi.xyz";
const INVENTORY = "https://data-api.hibachi.xyz/market/inventory";
/** The settlement contract; see the sources above. */
const CONTRACT = "0x0e9c1a3aa696299e38b00a8144bf6dc16c1f5400";
/** The contract's and the venue's id of USDT. */
const USDT_ASSET_ID = 1;
const DEPOSIT_SIGNATURE = "deposit(address,uint256,uint256,uint256)";
/** LogDeposit(address indexed accountAddress, uint256 assetId, uint256, uint256, address sender) */
const DEPOSIT_TOPIC =
	"0x69669a603cafcf2af7290188adb7de4c9f4f6d78f93689ba254e94b6f033a5f9";
/** isActive(), isFrozen(), killswitch(), nativeAssetInfo(uint256), decimals() */
const IS_ACTIVE = "0x22f3e2d4";
const IS_FROZEN = "0x33eeb147";
const KILLSWITCH = "0x42dd96f7";
const NATIVE_ASSET_INFO = "0xb9eed8e6";
const DECIMALS = "0x313ce567";
/** Receipts read to find one deposit that this contract credited. */
const PROOF_LIMIT = 10;
const REQUEST_TIMEOUT_MS = 10_000;

type Request = {
	account: string;
	accountId: string;
	apiKey: string;
	asset: string;
	network: string;
};

function parse(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): Request {
	if (Object.keys(params).length > 0) {
		throw new DepositMethodUnsupportedError(
			"A Hibachi deposit takes no parameters",
		);
	}
	if (broker.isSandboxModeEnabled === true) {
		throw new DepositMethodUnsupportedError("Hibachi has no public testnet");
	}
	const network = normalizeBrokerNetworkId(chain);
	if (network !== NETWORK) {
		throw new DepositMethodUnsupportedError(
			`A Hibachi contract deposit is sent on ${NETWORK}, not ${network}`,
		);
	}
	if (symbol.trim().toUpperCase() !== "USDT") {
		throw new DepositMethodUnsupportedError(
			"The Hibachi contract takes USDT only",
		);
	}
	const configured = configuredAddress(broker, "Hibachi", "account address");
	const key = broker.secret?.trim() ?? "";
	if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) {
		throw new DepositMethodUnsupportedError(
			"A Hibachi contract deposit needs a wallet account, whose API_SECRET is its ECDSA private key; an exchange-managed account deposits to the address that Hibachi shows",
		);
	}
	const account = broker.ethGetAddressFromPrivateKey(key).toLowerCase();
	if (configured !== account) {
		throw new DepositMethodUnsupportedError(
			`The Hibachi account's WALLET_ADDRESS must be the address of its API_SECRET key, ${account}, not of the wallet that owns the account`,
		);
	}
	const listed = (broker as { accountId?: string }).accountId;
	const accountId = listed?.trim() ?? "";
	if (!/^[0-9]+$/.test(accountId) || !broker.apiKey) {
		throw new DepositMethodUnsupportedError(
			"A Hibachi deposit needs the account's API key and its account id, CEX_BROKER_HIBACHI_ACCOUNT_ID",
		);
	}
	return { account, accountId, apiKey: broker.apiKey, asset: "USDT", network };
}

const decimalSchema = z.string().regex(/^[0-9]+(?:\.[0-9]+)?$/);
const addressSchema = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/)
	.toLowerCase();

const InventorySchema = z.object({
	assets: z.array(
		z.object({
			assetId: z.number().int(),
			symbol: z.string(),
			feeConfig: z.object({ depositFees: decimalSchema }).optional(),
		}),
	),
	chainAssets: z.array(
		z.object({
			assetId: z.number().int(),
			chainId: z.number().int(),
			contractAddress: addressSchema,
			tokenDecimals: z.number().int().min(0).max(36),
		}),
	),
	chains: z.array(
		z.object({
			chainId: z.number().int(),
			enabled: z.boolean(),
			isSettlementChain: z.boolean(),
		}),
	),
	feeConfig: z.object({ depositFees: decimalSchema }),
});

const HistorySchema = z.object({
	transactions: z.array(
		z.looseObject({
			transactionType: z.string(),
			status: z.string(),
			assetId: z.number().int(),
			quantity: decimalSchema,
			timestampSec: z.number().int(),
			transactionHash: z.string().nullish(),
		}),
	),
});

type Entry = z.infer<typeof HistorySchema>["transactions"][number];

/**
 * The account's deposits, as Hibachi lists them: at most 100 of them. The
 * shared request helper sends no header, so this sends its own.
 */
async function readDeposits({ accountId, apiKey }: Request): Promise<Entry[]> {
	const { transactions } = await readSourceAnswer(
		"Hibachi capital/history request",
		await fetch(`${API}/capital/history?accountId=${accountId}`, {
			headers: { authorization: apiKey },
			redirect: "error",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		}),
		HistorySchema,
	);
	return transactions.filter((entry) => entry.transactionType === "deposit");
}

/** Whether the transaction is one contract deposit to the account. */
function depositsTo(
	transaction: Awaited<ReturnType<typeof readEvmTransaction>>,
	account: string,
): boolean {
	const [deposit, ...others] = transaction?.succeeded
		? transaction.logs.filter(
				(log) =>
					log.address.toLowerCase() === CONTRACT &&
					log.topics[0] === DEPOSIT_TOPIC,
			)
		: [];
	return (
		others.length === 0 &&
		deposit?.topics[1]?.toLowerCase() === addressTopic(account)
	);
}

/**
 * Hibachi publishes no lookup from an account to its address. The proof that it
 * credits this contract's deposits for this address to this account id is a
 * completed deposit in the account's history whose transaction is one such
 * deposit. A transaction with several deposits, such as a sweep, proves
 * nothing.
 */
async function assertAccountKnown(request: Request): Promise<void> {
	const hashes = (await readDeposits(request))
		.filter(
			(entry) =>
				entry.assetId === USDT_ASSET_ID && entry.status === "completed",
		)
		.sort((a, b) => b.timestampSec - a.timestampSec)
		.flatMap(({ transactionHash }) =>
			/^0x[0-9a-fA-F]{64}$/.test(transactionHash ?? "")
				? [transactionHash as string]
				: [],
		);
	for (const hash of hashes.slice(0, PROOF_LIMIT)) {
		if (depositsTo(await readEvmTransaction(CHAIN, hash), request.account)) {
			return;
		}
	}
	throw new Error(
		`deposit_account_unknown: Hibachi lists no contract deposit credited to ${request.account} under this account id, so a new one may not be credited; first deposit USDT on Arbitrum in Hibachi's app`,
	);
}

/** The token, its amounts' step and the fee, as the venue and contract agree. */
async function readTerms() {
	const [inventory, [active], [frozen], [open], info] = await Promise.all([
		requestSource(INVENTORY).then((response) =>
			readSourceAnswer(
				"Hibachi market/inventory request",
				response,
				InventorySchema,
			),
		),
		readContract(CHAIN, CONTRACT, IS_ACTIVE),
		readContract(CHAIN, CONTRACT, IS_FROZEN),
		// The contract takes deposits only while this flag is set.
		readContract(CHAIN, CONTRACT, KILLSWITCH),
		readContract(CHAIN, CONTRACT, NATIVE_ASSET_INFO, String(USDT_ASSET_ID)),
	]);
	if (active !== 1n || frozen !== 0n || open !== 1n) {
		throw new DepositMethodUnsupportedError(
			"The Hibachi contract takes no deposits now",
		);
	}
	const [assetId, address, quantum] = info;
	const token = `0x${(address ?? 0n).toString(16).padStart(40, "0")}`;
	const asset = inventory.assets.find(
		(entry) => entry.assetId === USDT_ASSET_ID,
	);
	const [listed, ...others] = inventory.chainAssets.filter(
		(entry) => entry.assetId === USDT_ASSET_ID && entry.chainId === CHAIN_ID,
	);
	const settles = inventory.chains.some(
		(chain) =>
			chain.chainId === CHAIN_ID && chain.enabled && chain.isSettlementChain,
	);
	if (
		assetId !== BigInt(USDT_ASSET_ID) ||
		!address ||
		!quantum ||
		asset?.symbol !== "USDT" ||
		listed?.contractAddress !== token ||
		others.length > 0 ||
		!settles
	) {
		throw new DepositMethodUnsupportedError(
			"Hibachi's inventory and its contract disagree about USDT on Arbitrum",
		);
	}
	const [decimals] = await readContract(CHAIN, token, DECIMALS);
	if (decimals !== BigInt(listed.tokenDecimals)) {
		throw new DepositMethodUnsupportedError(
			"Hibachi's inventory and the USDT contract disagree about its decimals",
		);
	}
	const fees = [
		inventory.feeConfig.depositFees,
		asset.feeConfig?.depositFees ?? "0",
	].map((fee) => ceilAtoms(fee, listed.tokenDecimals));
	return {
		token,
		decimals: listed.tokenDecimals,
		quantum,
		fee: fees.reduce((a, b) => (a > b ? a : b)),
	};
}

async function prepare(
	request: Request,
	{ amountAtoms, maxFeeAtoms }: Amounts,
): Promise<DepositSteps> {
	const { account, network } = request;
	const [{ token, decimals, quantum, fee }] = await Promise.all([
		readTerms(),
		assertAccountKnown(request),
	]);
	// The fee is charged after the transfer, so the current estimate is all that
	// a maximum can be compared with.
	if (maxFeeAtoms !== undefined && BigInt(maxFeeAtoms) < fee) {
		throw new Error(
			`deposit_fee_exceeds_max: The fee is ${fee} atoms and maxFeeAtoms is ${maxFeeAtoms}`,
		);
	}
	const minimum = 2n * fee + 1n;
	assertDepositAmount("Hibachi", "USDT", amountAtoms, minimum, quantum);
	return {
		method: "hibachi-deposit",
		sourceChain: `eip155:${CHAIN_ID}`,
		...contractCall({
			asset: { address: token, symbol: "USDT", decimals },
			to: CONTRACT,
			amountAtoms,
			signature: DEPOSIT_SIGNATURE,
			args: [account, USDT_ASSET_ID, amountAtoms, "0"],
		}),
		credit: {
			account,
			balance: null,
			estimatedAtoms: String(BigInt(amountAtoms) - fee),
			minimumAtoms: String(minimum),
			estimatedFeeAtoms: String(fee),
			maxFeeAtoms: null,
			nativeFeeAtoms: null,
		},
		preconditions: {
			accountKnown: true,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				"Deposit only by calling deposit(). Hibachi credits nobody for a plain transfer to its contract.",
				"Hibachi's API says a deposit fee is taken out and may differ from this estimate. Its app shows none for this route.",
				"Send on Arbitrum only. The deposit is credited to the Hibachi account's own address, not to the sending wallet.",
				"Hibachi says a wallet account whose wallet lacks deterministic (RFC 6979) signatures, such as Safe or MPCVault, can lose access. The broker cannot check this.",
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network } },
	};
}

/**
 * Credited only when exactly one entry of Hibachi's history matches. The amount
 * must equal the deposit's: should Hibachi list it less the fee, the answer is
 * a mismatch, not a credit.
 */
async function confirm(
	request: Request,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { account, network } = request;
	const refused = checkEvmClaim(claim, account, network);
	if (refused) {
		return refused;
	}
	const hash = claim.transactionHash.toLowerCase();
	const entries = (await readDeposits(request)).filter(
		(entry) =>
			entry.assetId === USDT_ASSET_ID &&
			entry.transactionHash?.toLowerCase() === hash,
	);
	const match = matchRecord(entries, claim, (entry) => entry.quantity);
	if ("credit" in match) {
		return match.credit;
	}
	const { record: entry } = match;
	// The history is that of the configured account id, which need not be the
	// account of the configured address.
	const transaction = await readEvmTransaction(CHAIN, hash);
	if (transaction === null) {
		return { status: "not_found" };
	}
	if (!depositsTo(transaction, account)) {
		return {
			status: "mismatch",
			message: `deposit_address_mismatch: the transaction makes no single contract deposit to ${account}`,
		};
	}
	// Not final: Hibachi does not say so of this history's states.
	if (entry.status === "rejected" || entry.status === "failed") {
		return { status: "pending", reason: REPORTED_FAILED };
	}
	if (entry.status !== "completed") {
		return {
			status: "pending",
			reason: "Hibachi has not completed the deposit yet",
		};
	}
	return {
		status: "credited",
		account,
		creditedAmount: new Precise(entry.quantity).toString(),
		creditedAt: entry.timestampSec * 1000,
		entry,
	};
}

export const hibachi = defineDepositVenue(
	{
		note: "Wallet accounts only; no deposit has been signed",
		methods: { "hibachi-deposit": { status: "built" } },
		newAccountWarning: "Hibachi has not seen this account.",
		parse,
		prepare,
		confirm,
	},
	"Hibachi",
);
