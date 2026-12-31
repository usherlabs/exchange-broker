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
	DepositMethodUnsupportedError,
	decimalAmount,
	EVM_CHAINS,
	type EvmChain,
	type EvmLog,
	readContract,
	readEvmLogs,
	readRpc,
	readSourceAnswer,
	requestSource,
	TRANSFER_TOPIC,
} from "../deposit-source";
import { normalizeBrokerNetworkId } from "../index";
import { defineDepositVenue } from "./venue";

/**
 * Deposits to Nado by Endpoint.depositCollateral() on Ink. The call credits the
 * "default" subaccount of the wallet that sends it, and queues the credit for
 * Nado's sequencer. No contract event and no Nado record ties the credit to the
 * transaction hash.
 *
 * Ways to lose funds, none of which this module prepares:
 * - A token transferred to the Endpoint or the Clearinghouse without the call is
 *   never credited.
 * - Nado also gives each subaccount a "direct deposit" address. A token that
 *   Nado does not list, or any token sent on a chain other than Ink, is lost
 *   there. This module never gives that address.
 * - The call from another wallet credits that wallet, not the account.
 *
 * Calls that only revert, and are refused here first: less than the minimum,
 * and an isolated subaccount (the "default" one never is).
 *
 * The deposit call moves the token from the wallet to the Endpoint and on to
 * the Clearinghouse. A confirmation requires both transfers, so that a plain
 * transfer to the Endpoint is never taken for a deposit.
 *
 * Contracts: github.com/nadohq/nado-contracts (core/contracts), Endpoint.sol and
 * common/Constants.sol. The mainnet Endpoint implementation
 * 0x4a8971e70dc803890c3559c8fdbf81b78d8a2592 is verified on Sourcify (exact
 * match) with that source, at commit 3351aed. The testnet one is unverified and
 * has the same runtime code.
 * API: docs.nado.xyz (developer resources: gateway, archive indexer)
 */

// Ink's public RPC: docs.inkonchain.com
const INK_SEPOLIA: EvmChain = {
	name: "Ink Sepolia",
	rpc: "https://rpc-gel-sepolia.inkonchain.com",
};

// The Endpoints are published at docs.nado.xyz/more/contracts. Each must also
// be the one that the gateway names and that its Clearinghouse points back to.
const ENVIRONMENTS = {
	mainnet: {
		gateway: "https://gateway.prod.nado.xyz",
		archive: "https://archive.prod.nado.xyz/v1",
		network: "INK",
		chainId: 57073,
		chain: EVM_CHAINS[57073],
		endpoint: "0x05ec92d78ed421f3d3ada77ffde167106565974e",
	},
	testnet: {
		gateway: "https://gateway.test.nado.xyz",
		archive: "https://archive.test.nado.xyz/v1",
		network: "INK_TESTNET",
		chainId: 763373,
		chain: INK_SEPOLIA,
		endpoint: "0x698d87105274292b5673367dec81874ce3633ac2",
	},
} as const;

/** "default" as bytes12: the subaccount that Nado's app and CCXT use. */
const SUBACCOUNT_NAME = "64656661756c740000000000";
/** depositCollateral(bytes12 subaccountName, uint32 productId, uint128 amount) */
const DEPOSIT_SIGNATURE = "depositCollateral(bytes12,uint32,uint128)";
const DEPOSIT_SELECTOR = "0x8e5d588c";
/** depositCollateralWithReferral(bytes32 subaccount, uint32, uint128, string) */
const REFERRAL_DEPOSIT_SELECTOR = "0x221f0939";
/** clearinghouse() on the Endpoint; getEndpoint() and getEngineByType(uint8) */
const CLEARINGHOUSE = "0x5d4f5f97";
const GET_ENDPOINT = "0xaed8e967";
const GET_ENGINE = "0x5d2e9ad1";
const SPOT_ENGINE_TYPE = "0";
/** getToken(uint32) on the spot engine */
const GET_TOKEN = "0x45be7ed6";
const DECIMALS = "0x313ce567";
/** getPriceX18(uint32) on the Endpoint, in the quote token USDT0 */
const GET_PRICE = "0x368e4686";

/** Constants.sol: QUOTE_PRODUCT_ID, which the contract values at 1. */
const QUOTE_PRODUCT_ID = 0;
/**
 * Constants.sol: the share token of Nado's own vault (NLP). The vault is entered
 * inside Nado with USDT0, Nado's symbols query does not list the token, and no
 * page documents a deposit of it, so it is refused (docs.nado.xyz/core/nlp).
 */
const NLP_PRODUCT_ID = 11;
const ONE_X18 = 10n ** 18n;
/**
 * Constants.sol: MIN_DEPOSIT_AMOUNT and MIN_FIRST_DEPOSIT_AMOUNT are both 5 in
 * the Endpoint, valued at the Endpoint's price. No API or view returns them.
 */
const MINIMUM_VALUE_X18 = 5n * ONE_X18;
/** Amounts and balances of every product have 18 decimals inside Nado. */
const BALANCE_DECIMALS = 18;
/**
 * Nado keeps balances divided by an interest multiplier, so the change in a
 * balance can differ from the deposit by rounding. The difference seen in 369
 * public deposits is at most 2 units of 1e-18.
 */
const ROUNDING_X18 = 1_000n;
/** Ink makes a block a second, and its public RPC takes 1000 at once. */
const SEARCH_BLOCKS = 4_000;
const LOG_RANGE = 1_000;
const HISTORY_PAGE = 100;
const HISTORY_MAX_PAGES = 50;

export type NadoDepositRequest = {
	environment: (typeof ENVIRONMENTS)[keyof typeof ENVIRONMENTS];
	account: string;
	asset: string;
	network: string;
};

/** The checks a deposit request must pass before anything is read. */
export function parseNadoDepositRequest(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): NadoDepositRequest {
	if (Object.keys(params).length > 0) {
		throw new DepositMethodUnsupportedError(
			"A Nado deposit takes no parameters; it credits the default subaccount",
		);
	}
	const environment =
		ENVIRONMENTS[broker.isSandboxModeEnabled === true ? "testnet" : "mainnet"];
	const network = normalizeBrokerNetworkId(chain);
	if (network !== environment.network) {
		throw new DepositMethodUnsupportedError(
			`A Nado deposit is sent on ${environment.network}, not ${network}`,
		);
	}
	const account = configuredAddress(broker, "Nado");
	return { environment, account, asset: symbol.trim(), network };
}

const addressSchema = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/)
	.toLowerCase();
const integerSchema = z.string().regex(/^-?[0-9]+$/);
const indexSchema = z.string().regex(/^[0-9]+$/);

function answerOf<T extends z.ZodType>(data: T) {
	return z.object({ status: z.literal("success"), data });
}

const ContractsSchema = answerOf(
	z.object({ chain_id: indexSchema, endpoint_addr: addressSchema }),
);
const AssetsSchema = z.array(
	z.object({
		product_id: z.number().int().nonnegative(),
		symbol: z.string(),
		can_deposit: z.boolean(),
	}),
);
const ProductsSchema = answerOf(
	z.object({
		spot_products: z.array(
			z.object({
				product_id: z.number().int().nonnegative(),
				config: z.object({ token: addressSchema }),
			}),
		),
	}),
);
const SubaccountSchema = answerOf(
	z.object({ subaccount: z.string().toLowerCase(), exists: z.boolean() }),
);

const subaccountOf = (account: string) => `${account}${SUBACCOUNT_NAME}`;

async function readGateway<T>(
	{ environment }: NadoDepositRequest,
	path: string,
	schema: z.ZodType<T>,
): Promise<T> {
	return readSourceAnswer(
		`Nado ${path.split("&")[0]} request`,
		await requestSource(`${environment.gateway}/${path}`),
		schema,
	);
}

const toAddress = (word: bigint | undefined) =>
	`0x${(word ?? 0n).toString(16).padStart(40, "0")}`;

async function readWord(
	chain: EvmChain,
	to: string,
	selector: string,
	...args: string[]
): Promise<bigint> {
	const [word] = await readContract(chain, to, selector, ...args);
	return word as bigint;
}

/**
 * The listed product of the asset, with its token and decimals. Throws unless
 * the spot engine of the pinned Endpoint names the same token as Nado's API.
 */
async function readProduct(request: NadoDepositRequest) {
	const { chain, endpoint } = request.environment;
	const [assets, products] = await Promise.all([
		readGateway(request, "v2/assets", AssetsSchema),
		readGateway(request, "v1/query?type=all_products", ProductsSchema),
	]);
	const tokens = new Map(
		products.data.spot_products.map((product) => [
			product.product_id,
			product.config.token,
		]),
	);
	const spot = assets.filter((entry) => tokens.has(entry.product_id));
	const [listed, ...others] = spot.filter(
		(entry) => entry.symbol.toUpperCase() === request.asset.toUpperCase(),
	);
	if (
		listed === undefined ||
		others.length > 0 ||
		listed.product_id === NLP_PRODUCT_ID
	) {
		throw new DepositMethodUnsupportedError(
			`Nado takes no deposit of ${request.asset}; it takes ether only as WETH`,
		);
	}
	const clearinghouse = toAddress(
		await readWord(chain, endpoint, CLEARINGHOUSE),
	);
	const [pointedBack, engine] = await Promise.all([
		readWord(chain, clearinghouse, GET_ENDPOINT),
		readWord(chain, clearinghouse, GET_ENGINE, SPOT_ENGINE_TYPE),
	]);
	const token = toAddress(
		await readWord(
			chain,
			toAddress(engine),
			GET_TOKEN,
			listed.product_id.toString(16),
		),
	);
	if (
		toAddress(pointedBack) !== endpoint ||
		token !== tokens.get(listed.product_id) ||
		BigInt(token) === 0n
	) {
		throw new DepositMethodUnsupportedError(
			`Nado's contracts do not have ${listed.symbol} registered as its API says`,
		);
	}
	const decimals = Number(await readWord(chain, token, DECIMALS));
	if (decimals > BALANCE_DECIMALS) {
		throw new DepositMethodUnsupportedError(
			`Nado's ${listed.symbol} token has too many decimals`,
		);
	}
	return {
		productId: listed.product_id,
		symbol: listed.symbol,
		depositable: listed.can_deposit,
		token,
		decimals,
		clearinghouse,
	};
}

type Product = Awaited<ReturnType<typeof readProduct>>;

/** The least atoms that the Endpoint values at 5 or more. */
async function readMinimum(
	{ environment }: NadoDepositRequest,
	{ productId, symbol, decimals }: Product,
): Promise<bigint> {
	const price =
		productId === QUOTE_PRODUCT_ID
			? ONE_X18
			: await readWord(
					environment.chain,
					environment.endpoint,
					GET_PRICE,
					productId.toString(16),
				);
	// The price is an int128; a negative one reads as a huge word.
	if (price === 0n || price >= 1n << 127n) {
		throw new DepositMethodUnsupportedError(
			`Nado's Endpoint has no price for ${symbol}`,
		);
	}
	const perAtom = price * 10n ** BigInt(BALANCE_DECIMALS - decimals);
	return (MINIMUM_VALUE_X18 * ONE_X18 + perAtom - 1n) / perAtom;
}

export async function prepareNadoDeposit(
	request: NadoDepositRequest,
	{ amountAtoms }: Amounts,
): Promise<DepositSteps> {
	const { account, network, environment } = request;
	const { endpoint, chainId } = environment;
	const subaccount = subaccountOf(account);
	const [{ data: contracts }, { data: info }, product] = await Promise.all([
		readGateway(request, "v1/query?type=contracts", ContractsSchema),
		readGateway(
			request,
			`v1/query?type=subaccount_info&subaccount=${subaccount}`,
			SubaccountSchema,
		),
		readProduct(request),
	]);
	if (
		contracts.chain_id !== String(chainId) ||
		contracts.endpoint_addr !== endpoint
	) {
		throw new DepositMethodUnsupportedError(
			"Nado's gateway names another chain or Endpoint",
		);
	}
	if (info.subaccount !== subaccount) {
		throw new DepositMethodUnsupportedError(
			"Nado's gateway answered for another subaccount",
		);
	}
	const { productId, symbol, depositable, token, decimals } = product;
	if (!depositable) {
		throw new DepositMethodUnsupportedError(
			`Nado has closed deposits of ${symbol}`,
		);
	}
	const minimum = await readMinimum(request, product);
	assertDepositAmount("Nado", symbol, amountAtoms, minimum);
	return {
		method: "deposit-collateral",
		sourceChain: `eip155:${chainId}`,
		...contractCall({
			asset: { address: token, symbol, decimals },
			to: endpoint,
			amountAtoms,
			signature: DEPOSIT_SIGNATURE,
			args: [`0x${SUBACCOUNT_NAME}`, productId, amountAtoms],
		}),
		credit: {
			account,
			balance: null,
			estimatedAtoms: amountAtoms,
			minimumAtoms: String(minimum),
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
			nativeFeeAtoms: null,
		},
		preconditions: {
			accountKnown: info.exists,
			senderMustMatchAccount: true,
			requiresBrokerTransfer: false,
			warnings: [
				`Send it from ${account}: Nado credits the wallet that sends the call.`,
				"Never transfer the token to Nado's contracts; it would not be credited. Use depositCollateral().",
				...(productId === QUOTE_PRODUCT_ID
					? []
					: [
							`Nado values ${symbol} at its price when the call runs; near the minimum of 5 USD the call can revert.`,
						]),
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network } },
	};
}

const HistorySchema = z.object({
	events: z.array(
		z.looseObject({
			subaccount: z.string().toLowerCase(),
			product_id: z.number().int(),
			submission_idx: indexSchema,
			event_type: z.string(),
			isolated: z.boolean(),
			pre_balance: z.object({
				spot: z.object({ balance: z.object({ amount: integerSchema }) }),
			}),
			post_balance: z.object({
				spot: z.object({ balance: z.object({ amount: integerSchema }) }),
			}),
		}),
	),
	txs: z.array(
		z.object({ submission_idx: indexSchema, timestamp: indexSchema }),
	),
});

type DepositRecord = z.infer<typeof HistorySchema>["events"][number] & {
	/** In milliseconds. */
	time: number;
};

/**
 * The deposits of the product to the account's subaccount since the time,
 * newest first. An account can have more deposits than the archive's rate limit
 * lets one request read, so reading stops at the first older one.
 */
async function readHistory(
	{ environment, account }: NadoDepositRequest,
	productId: number,
	since: number,
): Promise<DepositRecord[]> {
	const source = "Nado deposit history request";
	const subaccount = subaccountOf(account);
	const records: DepositRecord[] = [];
	let idx: bigint | undefined;
	// The archive orders by submission index, so by time, newest first. A short
	// page does not end the history: only an empty one does.
	for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
		const { events, txs } = await readSourceAnswer(
			source,
			await requestSource(environment.archive, {
				events: {
					subaccounts: [subaccount],
					product_ids: [productId],
					event_types: ["deposit_collateral"],
					...(idx !== undefined && { idx: String(idx) }),
					limit: { raw: HISTORY_PAGE },
				},
			}),
			HistorySchema,
		);
		if (events.length === 0) {
			return records;
		}
		const times = new Map(
			txs.map((tx) => [tx.submission_idx, Number(tx.timestamp) * 1000]),
		);
		let oldest = idx;
		let older = false;
		for (const event of events) {
			const time = times.get(event.submission_idx);
			const index = BigInt(event.submission_idx);
			if (
				time === undefined ||
				(idx !== undefined && index > idx) ||
				event.subaccount !== subaccount ||
				event.product_id !== productId ||
				event.event_type !== "deposit_collateral"
			) {
				throw new Error(`${source} gave an unexpected answer`);
			}
			older ||= time < since;
			if (!event.isolated && time >= since) {
				records.push({ ...event, time });
			}
			if (oldest === undefined || index < oldest) {
				oldest = index;
			}
		}
		if (older) {
			return records;
		}
		idx = (oldest as bigint) - 1n;
	}
	// An unread record could be a second match.
	throw new Error("Nado deposit history is too long to read");
}

/**
 * Whether the transaction may deposit for the account's subaccount. A call of
 * the Endpoint must be one of its two deposit calls, for this subaccount: other
 * calls move the token the same way and credit nobody. A wallet contract's own
 * call is not read; its transfers are checked by the logs.
 */
async function callsOwnDeposit(
	{ environment, account }: NadoDepositRequest,
	transactionHash: string,
): Promise<boolean> {
	const transaction = await readRpc(
		environment.chain,
		"eth_getTransactionByHash",
		[transactionHash],
		z.object({ to: z.string().nullable(), input: z.string() }).nullable(),
	);
	if (transaction?.to?.toLowerCase() !== environment.endpoint) {
		return true;
	}
	const input = transaction.input.toLowerCase();
	const selector = input.slice(0, 10);
	const first = input.slice(10, 74);
	if (selector === DEPOSIT_SELECTOR) {
		return first === SUBACCOUNT_NAME.padEnd(64, "0");
	}
	return (
		selector === REFERRAL_DEPOSIT_SELECTOR &&
		first === subaccountOf(account).slice(2)
	);
}

/**
 * Credited only when a record of Nado's archive can be of no other deposit: see
 * matchRecordWithoutHash. A record names no transaction, and other wallets and
 * the direct deposit address can credit the same subaccount. Such a credit of
 * the same amount, after the transaction and before its own, reads as its own.
 */
export async function confirmNadoDeposit(
	request: NadoDepositRequest,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { account, network, environment } = request;
	const refused = checkEvmClaim(claim, account, network);
	if (refused) {
		return refused;
	}
	const { productId, token, decimals, clearinghouse } =
		await readProduct(request);
	const { chain, endpoint } = environment;
	const scale = 10n ** BigInt(BALANCE_DECIMALS - decimals);
	const sent = async (transactionHash: string, logs: EvmLog[]) => {
		if (!(await callsOwnDeposit(request, transactionHash))) return [];
		const moved = (from: string, to: string) =>
			logs
				.filter(
					({ address, topics }) =>
						address.toLowerCase() === token &&
						topics[0] === TRANSFER_TOPIC &&
						topics[1]?.toLowerCase() === addressTopic(from) &&
						topics[2]?.toLowerCase() === addressTopic(to),
				)
				.map(({ data }) => BigInt(data));
		// Only a deposit call passes the token on to the Clearinghouse.
		const passedOn = moved(endpoint, clearinghouse);
		return moved(account, endpoint).flatMap((atoms) => {
			const index = passedOn.indexOf(atoms);
			if (index < 0) return [];
			passedOn.splice(index, 1);
			return [decimalAmount(atoms, decimals)];
		});
	};
	const match = await matchRecordWithoutHash(chain, claim, {
		searchBlocks: SEARCH_BLOCKS,
		sent,
		candidates: async (fromBlock, toBlock) =>
			(
				await readEvmLogs(
					chain,
					token,
					[TRANSFER_TOPIC, addressTopic(account), addressTopic(endpoint)],
					fromBlock,
					toBlock,
					LOG_RANGE,
				)
			)
				.filter(
					({ data }) =>
						Number(decimalAmount(BigInt(data), decimals)) === claim.amount,
				)
				.map((log) => log.transactionHash),
		records: async (since, amount) => {
			const atoms = ceilAtoms(amount, decimals);
			return (await readHistory(request, productId, since)).filter((record) => {
				const change =
					BigInt(record.post_balance.spot.balance.amount) -
					BigInt(record.pre_balance.spot.balance.amount);
				const difference = change - atoms * scale;
				return difference >= -ROUNDING_X18 && difference <= ROUNDING_X18;
			});
		},
		timeOf: (record: DepositRecord) => record.time,
	});
	if ("credit" in match) {
		return match.credit;
	}
	const { time, ...entry } = match.record;
	return {
		status: "credited",
		account,
		creditedAmount: match.amount,
		creditedAt: time,
		entry,
	};
}

export const nado = defineDepositVenue(
	{
		note: "Live answers only; no deposit has been signed",
		methods: { "deposit-collateral": { status: "built" } },
		newAccountWarning:
			"Nado has not seen this account; the first deposit opens it.",
		parse: parseNadoDepositRequest,
		prepare: prepareNadoDeposit,
		confirm: confirmNadoDeposit,
	},
	"Nado",
);
