import { createHash } from "node:crypto";
import type { Exchange } from "ccxt";
import { Precise } from "ccxt";
import { z } from "zod";
import { configuredAddress } from "../account-address";
import {
	checkEvmClaim,
	chooseSourceDeposit,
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
	addressTopic,
	checkAnswer,
	DepositMethodUnsupportedError,
	decimalAmount,
	EVM_CHAINS,
	readContract,
	readEvmTransaction,
	readSourceAnswer,
} from "../deposit-source";
import { normalizeBrokerNetworkId } from "../index";
import { log } from "../logger";
import { defineDepositVenue } from "./venue";

/**
 * Extended takes a deposit directly on Arc: approve, then
 * `PerpSettlement.deposit(token, position, amount, salt)`. The position is the
 * sub-account of the configured API key.
 *
 * Not built: the Circle CCTP routes from other chains. Extended's Starknet and
 * Rhino.fi bridge (`/user/bridge/*`) is retired; CCXT still declares it.
 *
 * What loses funds, and is refused before any step is returned:
 * - "Tokens sent straight to an Extended contract, on another network or in
 *   another version (such as USDC.e) may be lost." USDT, wBTC and BNB Chain are
 *   no longer supported.
 *   https://docs.extended.exchange/getting-started/deposits-and-withdrawals
 * - A wallet over Extended's risk threshold has its deposits blocked and its
 *   accounts set to reduce-only (same page), so an account that is not ACTIVE
 *   is refused.
 * - A wallet that cannot sign the same message twice cannot recover its trading
 *   key, so Extended's wallet check must have passed.
 *   https://docs.extended.exchange/getting-started/account-creation
 * - The contract credits any position it is given, so the position is only ever
 *   read with the API key, and the API key's wallet must be the configured one.
 */

const API = "https://api.starknet.extended.exchange/api/v1";
const REQUEST_TIMEOUT_MS = 10_000;
const CHAIN_ID = 5042;
const NETWORK = "ARC";
const ARC = EVM_CHAINS[CHAIN_ID];
const METHOD = "perp-settlement-deposit";

/**
 * The PerpSettlement proxy, verified on Sourcify for chain 5042
 * (https://sourcify.dev/server/v2/contract/5042/0x4445AACaCC2dE174B77b37Eb27529ce0B36bC580).
 * Extended's GET /info/arc must name the same address, so a replaced contract or
 * a forged answer is refused.
 */
const CONTRACT = "0x4445aacacc2de174b77b37eb27529ce0b36bc580";
const DEPOSIT_SIGNATURE = "deposit(address,uint32,uint256,bytes32)";

const SELECTORS = {
	bridgeAssetByToken: "0x49d6fd53",
	bridgeAssetPaused: "0x7d7f57d2",
	maxDeposit: "0x67f2e441",
	treasury: "0x61d027b3",
	custodyAccount: "0xfb6318a8",
	balanceOf: "0x70a08231",
	decimals: "0x313ce567",
	depositHash: "0x0460574c",
	registeredDeposits: "0x21eaff6f",
};

/** DepositQueued(bytes32 indexed hash, address indexed depositor, uint32 indexed position, uint32 asset, uint32 version, uint64 quantized, uint256 raw, bytes32 salt) */
const DEPOSIT_QUEUED_TOPIC =
	"0xf7987694c649140ede0c33712077c37652df2dea2cfd1fff54751b313d1d919e";

/** The contract's bound on a salt (PerpSettlementStorage.DEPOSIT_SALT_LIMIT). */
const SALT_LIMIT = (1n << 251n) + 17n * (1n << 192n) + 1n;
/** A search this far means that the registry does not answer as it should. */
const SALT_SEARCH_LIMIT = 1 << 20;
const MAX_QUANTIZED = (1n << 63n) - 1n;

/**
 * Token addresses and decimals are as Extended's GET /info/assets lists them
 * under `arcName`, and as the contract's registry holds them. Both are read
 * again for each deposit.
 *
 * The minimums are not in the API or the contract, which only refuses less than
 * one quantum. They are the table that Extended's app
 * (https://app.extended.exchange) shows as "Minimum deposit is ..." when it
 * funds an email account's wallet, and
 * https://docs.extended.exchange/getting-started/deposits-and-withdrawals gives
 * 5 USDC there as its example. No source gives another minimum for a deposit
 * from the user's own wallet, or says that Extended credits less than these, so
 * less is refused.
 *
 * The same page's maximums per transaction are for the CCTP and rhino.fi
 * routes. On Arc the bound is the contract's `maxDeposit`.
 */
type Asset = {
	symbol: string;
	arcName: string;
	token: string;
	decimals: number;
	minimum: bigint;
};

const ASSETS = new Map<string, Asset>(
	(
		[
			[
				"USDC",
				"USD",
				"0x3600000000000000000000000000000000000000",
				6,
				5_000_000n,
			],
			[
				"cirBTC",
				"BTCSPOT",
				"0x171a4217b86a807a64eb94757db6849fb4bdbaa0",
				8,
				6_000n,
			],
			[
				"WETH",
				"ETHSPOT",
				"0x128cc466b61f542da60c70e3aa11c10e19b84edb",
				18,
				2_000_000_000_000_000n,
			],
			[
				"EURC",
				"EURCSPOT",
				"0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1",
				6,
				5_000_000n,
			],
			[
				"XTEN",
				"XTENSPOT",
				"0x10dedcbc9601aec2a941edbb4d13fca7fc820f38",
				6,
				1_000_000n,
			],
		] as const
	).map(([symbol, arcName, token, decimals, minimum]) => [
		symbol.toUpperCase(),
		{ symbol, arcName, token, decimals, minimum },
	]),
);

export type ExtendedDepositRequest = {
	broker: Exchange;
	account: string;
	asset: string;
	network: string;
	token: Asset;
};

/** The checks a deposit request must pass before anything is read. */
function parse(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): ExtendedDepositRequest {
	if (Object.keys(params).length > 0) {
		throw new DepositMethodUnsupportedError(
			"An Extended deposit takes no parameters",
		);
	}
	// The testnet host's /info/arc names the mainnet contract, and test funds are
	// only claimed in the app: https://docs.extended.exchange/resources/testnet
	if (broker.isSandboxModeEnabled === true) {
		throw new DepositMethodUnsupportedError(
			"Extended's testnet takes no deposit",
		);
	}
	const network = normalizeBrokerNetworkId(chain);
	if (network !== NETWORK) {
		throw new DepositMethodUnsupportedError(
			`An Extended deposit is sent on ${NETWORK}, not ${network}`,
		);
	}
	const asset = symbol.trim();
	const token = ASSETS.get(asset.toUpperCase());
	if (!token) {
		throw new DepositMethodUnsupportedError(
			`Extended takes USDC, cirBTC, WETH, EURC and XTEN on Arc, not ${asset}`,
		);
	}
	const account = configuredAddress(broker, "Extended");
	return { broker, account, asset, network, token };
}

const addressSchema = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/)
	.toLowerCase();
const idSchema = z
	.union([
		z.number(),
		z
			.string()
			.regex(/^[0-9]+$/)
			.transform(Number),
	])
	.pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER));

function answerSchema<T extends z.ZodType>(data: T) {
	return z.object({ status: z.literal("OK"), data });
}

/** Extended refuses a request without a User-Agent. A redirect would leave it. */
function requestExtended(path: string, apiKey?: string): Promise<Response> {
	return fetch(`${API}/${path}`, {
		headers: {
			"user-agent": "exchange-broker",
			...(apiKey !== undefined && { "x-api-key": apiKey }),
		},
		redirect: "error",
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
}

async function readApi<T extends z.ZodType>(
	path: string,
	data: T,
	apiKey?: string,
): Promise<z.infer<T>> {
	const answer = await readSourceAnswer(
		`Extended ${path}`,
		await requestExtended(path, apiKey),
		answerSchema(data),
	);
	return (answer as { data: z.infer<T> }).data;
}

function apiKeyOf({ broker }: ExtendedDepositRequest): string {
	if (!broker.apiKey) {
		throw new DepositMethodUnsupportedError(
			"The Extended account has no API key",
		);
	}
	return broker.apiKey;
}

/**
 * The sub-account of the API key, which must belong to the configured wallet.
 *
 * The deposit's position is the account's `l2Vault`: Extended's app
 * (https://app.extended.exchange) passes it as the position of its own
 * `deposit()` call. GET /user/account/info is documented at
 * https://api.docs.extended.exchange. GET /user/client/info is in Extended's
 * Python SDK (https://github.com/x10xchange/python_sdk, branch
 * feat/cctp-deposits-withdrawals), and its `status` and `walletCheckPassed`
 * are in the app's own schema of the answer. Neither reply has been seen for a
 * real account, so a missing field refuses the deposit.
 */
async function readAccount(request: ExtendedDepositRequest) {
	const apiKey = apiKeyOf(request);
	const [account, client] = await Promise.all([
		readApi(
			"user/account/info",
			z.object({ status: z.string(), l2Vault: idSchema, accountId: idSchema }),
			apiKey,
		),
		readApi(
			"user/client/info",
			z.object({
				status: z.string(),
				evmWalletAddress: addressSchema.nullish(),
				walletCheckPassed: z.boolean().nullish(),
			}),
			apiKey,
		),
	]);
	if (client.evmWalletAddress !== request.account) {
		throw new Error(
			`deposit_address_mismatch: the Extended API key's wallet is ${client.evmWalletAddress ?? "not an EVM wallet"}, not the configured ${request.account}`,
		);
	}
	if (account.l2Vault > 0xffffffff) {
		throw new DepositMethodUnsupportedError(
			"Extended gave a position id that is not a uint32",
		);
	}
	return {
		position: account.l2Vault,
		accountId: account.accountId,
		status: account.status,
		clientStatus: client.status,
		walletCheckPassed: client.walletCheckPassed === true,
	};
}

/** Extended's own entry for the asset, which must name the pinned token. */
async function readListedAsset({ token }: ExtendedDepositRequest) {
	const assets = await readApi(
		"info/assets",
		z.array(z.looseObject({ name: z.string() })),
	);
	const [entry, ...others] = assets.filter(
		({ name }) => name === token.arcName,
	);
	const listed = checkAnswer(
		`Extended ${token.arcName} asset`,
		others.length === 0 ? entry : undefined,
		z.object({
			id: idSchema,
			isActive: z.boolean(),
			starkexId: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/),
			l1Resolution: z.number(),
			arcAddress: addressSchema,
		}),
	);
	if (
		listed.arcAddress !== token.token ||
		listed.l1Resolution !== 10 ** token.decimals
	) {
		throw new DepositMethodUnsupportedError(
			`Extended lists another token or other decimals for ${token.symbol}`,
		);
	}
	return listed;
}

async function readPaymentContract(): Promise<void> {
	const { arcPerpsContract, chainId } = await readApi(
		"info/arc",
		z.object({ arcPerpsContract: addressSchema, chainId: z.number() }),
	);
	if (arcPerpsContract !== CONTRACT || chainId !== CHAIN_ID) {
		throw new DepositMethodUnsupportedError(
			"Extended names another deposit contract or chain",
		);
	}
}

const word = (value: bigint | number) => value.toString(16);
const addressWord = (address: string) => address.slice(2);

async function view(to: string, selector: string, ...args: string[]) {
	const [first] = await readContract(ARC, to, selector, ...args);
	if (first === undefined) {
		throw new Error("The contract gave an empty answer");
	}
	return first;
}

const asAddress = (value: bigint) =>
	`0x${value.toString(16).padStart(40, "0")}`;

/** The contract's registry entry of the token. It reverts for an unknown one. */
async function readRegisteredAsset({ token }: ExtendedDepositRequest) {
	const words = await readContract(
		ARC,
		CONTRACT,
		SELECTORS.bridgeAssetByToken,
		addressWord(token.token),
	);
	const [ordinal, assetId, address, quantum, version, type, active] = words;
	if (
		words.length !== 7 ||
		ordinal === undefined ||
		assetId === undefined ||
		address === undefined ||
		quantum === undefined ||
		version === undefined ||
		asAddress(address) !== token.token
	) {
		throw new DepositMethodUnsupportedError(
			`The contract does not hold ${token.symbol} as expected`,
		);
	}
	return { ordinal, assetId, quantum, version, type, active };
}

/** What the contract would refuse, or what would credit another asset. */
async function readDepositableAsset(
	request: ExtendedDepositRequest,
	listed: { starkexId: string; isActive: boolean },
) {
	const { symbol, token, decimals } = request.token;
	const registered = await readRegisteredAsset(request);
	const { ordinal, assetId, quantum, version, type, active } = registered;
	const paused = await view(
		CONTRACT,
		SELECTORS.bridgeAssetPaused,
		word(ordinal),
	);
	// assetType 1 is the only one that takes a deposit.
	if (
		!listed.isActive ||
		active !== 1n ||
		paused !== 0n ||
		type !== 1n ||
		version === 0n ||
		quantum === 0n
	) {
		throw new DepositMethodUnsupportedError(
			`Extended does not take ${symbol} deposits now`,
		);
	}
	if (assetId === 0n || assetId !== BigInt(listed.starkexId)) {
		throw new DepositMethodUnsupportedError(
			`Extended and its contract disagree on ${symbol}`,
		);
	}
	if ((await view(token, SELECTORS.decimals)) !== BigInt(decimals)) {
		throw new DepositMethodUnsupportedError(
			`${symbol} does not have ${decimals} decimals on Arc`,
		);
	}
	return registered;
}

/** A capped asset counts what the contract and its custody account hold. */
async function assertWithinCap(
	{ token }: ExtendedDepositRequest,
	ordinal: bigint,
	amount: bigint,
): Promise<void> {
	const cap = await view(CONTRACT, SELECTORS.maxDeposit, word(ordinal));
	if (cap === 0n) {
		return;
	}
	const balanceOf = (holder: string) =>
		view(token.token, SELECTORS.balanceOf, addressWord(holder));
	let held = await balanceOf(CONTRACT);
	const treasury = await view(CONTRACT, SELECTORS.treasury);
	if (treasury !== 0n) {
		const custody = await view(asAddress(treasury), SELECTORS.custodyAccount);
		held += await balanceOf(asAddress(custody));
	}
	if (held + amount > cap) {
		throw new Error(
			`deposit_amount_above_maximum: Extended has room for ${cap > held ? cap - held : 0n} atoms of ${token.symbol}`,
		);
	}
}

/**
 * A salt whose deposit the contract has not registered. A caller prepares again
 * before it sends, so the salt is the same until that deposit is mined: it is
 * the first unused one of a sequence fixed by the deposit.
 */
async function unusedSalt(
	{ account, token }: ExtendedDepositRequest,
	position: number,
	{ assetId, version }: { assetId: bigint; version: bigint },
	quantized: bigint,
): Promise<string> {
	const saltAt = (index: number) => {
		const seed = [
			"exchange-broker/extended-deposit",
			token.token,
			account,
			position,
			quantized,
			index,
		].join(":");
		const hash = createHash("sha256").update(seed).digest("hex");
		return (BigInt(`0x${hash}`) % SALT_LIMIT).toString(16).padStart(64, "0");
	};
	const used = async (index: number) => {
		const hash = await view(
			CONTRACT,
			SELECTORS.depositHash,
			addressWord(token.token),
			addressWord(account),
			word(position),
			word(assetId),
			word(version),
			word(quantized),
			saltAt(index),
		);
		return (
			(await view(CONTRACT, SELECTORS.registeredDeposits, word(hash))) !== 0n
		);
	};
	// The sequence fills in order: gallop past the used ones, then bisect.
	let [last, free] = [-1, 0];
	while (await used(free)) {
		[last, free] = [free, free * 2 + 1];
		if (free > SALT_SEARCH_LIMIT) {
			throw new Error("No unused deposit salt could be found");
		}
	}
	while (free - last > 1) {
		const middle = Math.floor((last + free) / 2);
		if (await used(middle)) {
			last = middle;
		} else {
			free = middle;
		}
	}
	return `0x${saltAt(free)}`;
}

async function prepare(
	request: ExtendedDepositRequest,
	{ amountAtoms }: Amounts,
): Promise<DepositSteps> {
	const { account, network } = request;
	const { symbol, token, decimals, minimum } = request.token;
	const [sub, listed] = await Promise.all([
		readAccount(request),
		readListedAsset(request),
		readPaymentContract(),
	]);
	const status = [sub.status, sub.clientStatus].find(
		(value) => value !== "ACTIVE",
	);
	if (status !== undefined) {
		throw new DepositMethodUnsupportedError(
			"The Extended account is not ACTIVE; no deposit is prepared",
		);
	}
	if (!sub.walletCheckPassed) {
		throw new DepositMethodUnsupportedError(
			"Extended has not recorded a passed wallet compatibility check; run it in the Extended app first",
		);
	}
	const registered = await readDepositableAsset(request, listed);
	const { quantum, ordinal } = registered;
	const least = minimum > quantum ? minimum : quantum;
	assertDepositAmount("Extended", symbol, amountAtoms, least, quantum);
	const quantized = BigInt(amountAtoms) / quantum;
	if (quantized > MAX_QUANTIZED) {
		throw new Error(
			`deposit_amount_above_maximum: the amount of ${symbol} is more than the contract can hold`,
		);
	}
	await assertWithinCap(request, ordinal, BigInt(amountAtoms));
	const salt = await unusedSalt(request, sub.position, registered, quantized);

	return {
		method: METHOD,
		sourceChain: `eip155:${CHAIN_ID}`,
		...contractCall({
			asset: { address: token, symbol, decimals },
			to: CONTRACT,
			amountAtoms,
			signature: DEPOSIT_SIGNATURE,
			args: [token, sub.position, amountAtoms, salt],
		}),
		credit: {
			account,
			balance: null,
			estimatedAtoms: amountAtoms,
			minimumAtoms: String(least),
			// "Extended charges no deposit or withdrawal fee", and Arc "with no
			// bridge": https://docs.extended.exchange/getting-started/deposits-and-withdrawals
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
			nativeFeeAtoms: null,
		},
		preconditions: {
			accountKnown: true,
			senderMustMatchAccount: true,
			requiresBrokerTransfer: false,
			warnings: [
				`Never transfer ${symbol} to the Extended contract or send it on another chain; it may be lost. Send only this deposit() call on Arc.`,
				`Send from ${account}, the account's own wallet. The contract records the sender as the depositor, who is the one that can reclaim it.`,
				`The deposit credits position ${sub.position}, the sub-account of the configured API key.`,
				"Extended screens the depositing wallet. Over its risk threshold, it blocks deposits and sets the account to reduce-only.",
				"Arc charges gas in USDC. Keep enough for the approval and the deposit beyond the amount.",
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network } },
	};
}

const OperationSchema = z.looseObject({
	id: z.string(),
	type: z.string(),
	status: z.string(),
	statusReason: z.string().nullish(),
	amount: z.string().regex(/^-?[0-9]+(?:\.[0-9]+)?$/),
	asset: idSchema,
	time: z.number().int(),
	accountId: idSchema,
	transactionHash: z.string().nullish(),
});
type Operation = z.infer<typeof OperationSchema>;

const HistorySchema = z.object({
	status: z.literal("OK"),
	data: z.array(OperationSchema),
	pagination: z.object({ cursor: z.string().nullish() }).nullish(),
});

const HISTORY_MAX_PAGES = 40;
/** Allows for a venue clock behind the chain's. */
const HISTORY_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * The account's deposit records since `since`. Extended lists them by time,
 * newest first: https://api.docs.extended.exchange. A cursor can be past what a
 * JSON number holds, so it is read as text.
 */
async function readDeposits(
	request: ExtendedDepositRequest,
	since: number,
): Promise<Operation[]> {
	const apiKey = apiKeyOf(request);
	const records: Operation[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
		const query = new URLSearchParams({
			type: "DEPOSIT",
			...(cursor !== undefined && { cursor }),
		});
		const response = await requestExtended(
			`user/assetOperations?${query}`,
			apiKey,
		);
		const text = await response.text();
		const answer = await readSourceAnswer(
			"Extended user/assetOperations",
			new Response(text.replace(/("cursor"\s*:\s*)([0-9]+)/g, '$1"$2"'), {
				status: response.status,
			}),
			HistorySchema,
		);
		records.push(...answer.data);
		const oldest = answer.data.at(-1);
		const next = answer.pagination?.cursor ?? undefined;
		if (!oldest || next === undefined || oldest.time < since) {
			return records;
		}
		cursor = next;
	}
	// An unread record could be a second match.
	throw new Error("Extended deposit history could not be read to its end");
}

/**
 * Credited only when the transaction queued a deposit of the claimed amount for
 * the account's position, and exactly one completed record of Extended names it.
 * The record is the one of GET /user/assetOperations (documented at
 * https://api.docs.extended.exchange). That its `transactionHash` is the Arc
 * transaction has not been seen for a real account.
 */
async function confirm(
	request: ExtendedDepositRequest,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { account } = request;
	const { symbol, decimals } = request.token;
	const refused = checkEvmClaim(claim, account, request.network);
	if (refused) {
		return refused;
	}
	const hash = claim.transactionHash.toLowerCase();
	const transaction = await readEvmTransaction(ARC, hash);
	if (transaction === null) {
		return { status: "not_found" };
	}
	if (!transaction.succeeded) {
		return {
			status: "mismatch",
			message: "deposit_transaction_failed: the transaction did not succeed",
		};
	}
	const [sub, listed, { ordinal }] = await Promise.all([
		readAccount(request),
		readListedAsset(request),
		readRegisteredAsset(request),
	]);
	const queued = transaction.logs.flatMap(({ address, topics, data }) => {
		const [topic, , depositor, position] = topics;
		const [asset, , , raw] = data.slice(2).match(/.{64}/g) ?? [];
		return address.toLowerCase() === CONTRACT &&
			topic === DEPOSIT_QUEUED_TOPIC &&
			depositor?.toLowerCase() === addressTopic(account) &&
			position !== undefined &&
			BigInt(position) === BigInt(sub.position) &&
			asset !== undefined &&
			BigInt(`0x${asset}`) === ordinal &&
			raw !== undefined
			? [decimalAmount(BigInt(`0x${raw}`), decimals)]
			: [];
	});
	const amount = chooseSourceDeposit(
		queued,
		claim,
		`deposit_address_mismatch: the transaction queues no ${symbol} deposit from the account for its position ${sub.position}`,
	);
	if (typeof amount !== "string") {
		return amount;
	}
	const records = (
		await readDeposits(request, transaction.time - HISTORY_CLOCK_SKEW_MS)
	).filter(
		(record) =>
			record.type === "DEPOSIT" &&
			record.accountId === sub.accountId &&
			record.asset === listed.id &&
			record.transactionHash?.toLowerCase() === hash,
	);
	const match = matchRecord(records, claim, (record) => record.amount);
	if ("credit" in match) {
		return match.credit;
	}
	const { record } = match;
	if (record.status === "REJECTED") {
		log.warn("Extended rejected a deposit", {
			transactionHash: hash,
			statusReason: record.statusReason,
		});
		// Not final: Extended does not say that REJECTED is.
		return { status: "pending", reason: REPORTED_FAILED };
	}
	if (record.status !== "COMPLETED") {
		return {
			status: "pending",
			reason: "Extended has not completed the deposit yet",
		};
	}
	return {
		status: "credited",
		account,
		creditedAmount: new Precise(record.amount).toString(),
		creditedAt: record.time,
		entry: record,
	};
}

export const extended = defineDepositVenue(
	{
		note: "Arc only; public and contract reads checked live, account and history reads not yet seen for a real account; no deposit signed",
		methods: { [METHOD]: { status: "built" } },
		newAccountWarning:
			"Extended has not seen this account; open it in the Extended app first.",
		parse,
		prepare,
		confirm,
	},
	"Extended",
);
