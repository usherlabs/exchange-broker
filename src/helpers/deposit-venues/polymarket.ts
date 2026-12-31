import type { Exchange } from "ccxt";
import { Precise } from "ccxt";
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
	contractCall,
	type DepositSteps,
	IRREVERSIBLE,
} from "../deposit-prepare";
import {
	checkAnswer,
	DepositMethodUnsupportedError,
	EVM_CHAINS,
	readContract,
	readSourceAnswer,
	requestSource,
} from "../deposit-source";
import { normalizeBrokerNetworkId } from "../index";
import { defineDepositVenue } from "./venue";

/**
 * Deposits to Polymarket Perps: ExchangeV1.deposit(token, amount, to) of pUSD
 * on Polygon, after an exact approval. `to` is the account that is credited.
 * Any wallet may send the call. The contract takes no fee: its Deposit event
 * carries the whole amount.
 *
 * Sources:
 * - Contract, pUSD and the 10 pUSD minimum:
 *   docs.polymarket.com/perps/fund-your-account
 * - Accounts are the owner's EOA, never a Safe or deposit wallet:
 *   docs.polymarket.com/perps/faq
 * - API: docs.polymarket.com/api-spec/perps-openapi.json
 * - Contract source: verified on Sourcify, chain 137, implementation
 *   0xF92018EeCaF1585De6B6d4989F51482C3E90cCE5 behind the pinned proxy
 *   (src/v1/ExchangeV1.sol). The owner can upgrade it.
 *
 * What loses funds, or could:
 * - A plain transfer of pUSD to the contract emits no Deposit event and is not
 *   credited. The contract has no function to recover it.
 * - A deposit to an address that is not the Perps account, such as a Safe or a
 *   deposit wallet, credits that address.
 * - Whether a deposit to an address with no Perps account is ever credited is
 *   not documented, so it is refused.
 * - The contract takes less than the documented minimum. Whether Polymarket
 *   credits such a deposit is unknown, so the larger minimum holds.
 * - Other tokens (USDC, USDC.e) and POL are not taken by the contract.
 *
 * Not prepared: the relayer batch of a Polymarket smart wallet, the permit
 * call, wrapping USDC.e, and bridge.polymarket.com. The bridge only pays pUSD
 * into a wallet, does not process an amount below its minimum, and can lose a
 * token that it does not support (docs.polymarket.com/trading/bridge/deposit).
 */

const API = "https://api.perpetuals.polymarket.com/v1";
const CHAIN_ID = 137;
const NETWORK = "POLYGON";
/** Both pinned from fund-your-account; the API must name the same two. */
const EXCHANGE = "0xdca4af75705dbb50f62437045aff9921947917d2";
const PUSD = "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb";
const SYMBOL = "pUSD";
/** "The minimum Perps deposit is 10 pUSD" (fund-your-account). */
const DOCUMENTED_MINIMUM = "10";
const DEPOSIT_SIGNATURE = "deposit(address,uint256,address)";
/** supportedAssets(address), the minimum in atoms or 0, and decimals() */
const SUPPORTED_ASSETS = "0xbd81579e";
const DECIMALS = "0x313ce567";

export type PolymarketDepositRequest = {
	/** Holds the proxy address and secret that read the account. */
	broker: Exchange;
	account: string;
	asset: string;
	network: string;
};

/** The checks a deposit request must pass before anything is read. */
function parse(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): PolymarketDepositRequest {
	if (Object.keys(params).length > 0) {
		throw new DepositMethodUnsupportedError(
			"A Polymarket deposit takes no parameters",
		);
	}
	const asset = symbol.trim();
	if (asset.toUpperCase() !== SYMBOL.toUpperCase()) {
		throw new DepositMethodUnsupportedError(
			`A Polymarket deposit takes only ${SYMBOL}, not ${asset}; turn it into ${SYMBOL} first`,
		);
	}
	if (broker.isSandboxModeEnabled === true) {
		throw new DepositMethodUnsupportedError("Polymarket Perps has no testnet");
	}
	const network = normalizeBrokerNetworkId(chain);
	if (network !== NETWORK) {
		throw new DepositMethodUnsupportedError(
			`A Polymarket deposit is sent on ${NETWORK}, not ${network}`,
		);
	}
	const account = configuredAddress(broker, "Polymarket");
	return { broker, account, asset, network };
}

const addressSchema = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/)
	.toLowerCase();

async function readPublic<T>(path: string, schema: z.ZodType<T>): Promise<T> {
	const source = `Polymarket ${path.split("?")[0]} request`;
	return readSourceAnswer(
		source,
		await requestSource(`${API}/${path}`),
		schema,
	);
}

/**
 * A read of the configured account. The account's API_KEY is a Perps proxy
 * address and API_SECRET is that proxy's secret. A withdrawal needs the
 * owner's signature, so they cannot make one. The owner creates them outside
 * the broker (docs.polymarket.com/perps/authenticated-sessions). They expire,
 * by default after one week.
 */
async function readPrivate<T>(
	{ broker }: PolymarketDepositRequest,
	path: string,
	schema: z.ZodType<T>,
): Promise<T> {
	const answer = await broker.fetch(`${API}/${path}`, "GET", {
		"POLYMARKET-PROXY": broker.apiKey,
		"POLYMARKET-SECRET": broker.secret,
	});
	return checkAnswer(
		`Polymarket ${path.split("?")[0]} request`,
		answer,
		schema,
	);
}

/**
 * Refuses unless the configured address is the account that the configured
 * proxy reads, so that a wallet address that is not the Perps account is never
 * credited.
 */
async function assertCredentialsAccount(
	request: PolymarketDepositRequest,
): Promise<void> {
	const { address } = await readPrivate(
		request,
		"account/credentials",
		z.object({ address: addressSchema }),
	);
	if (address !== request.account) {
		throw new Error(
			`deposit_account_unknown: the configured wallet address ${request.account} is not the Perps account ${address} of the configured credentials`,
		);
	}
}

async function assertPerpsAccount(
	request: PolymarketDepositRequest,
): Promise<void> {
	const { registered } = await readPublic(
		`info/registered?address=${request.account}`,
		z.object({ registered: z.boolean() }),
	);
	if (!registered) {
		throw new Error(
			`deposit_account_unknown: Polymarket has no Perps account for ${request.account}; whether it would credit a deposit is unknown`,
		);
	}
	await assertCredentialsAccount(request);
}

const ExchangeSchema = z.object({
	chain_id: z.number().int(),
	contract: addressSchema,
});

const AssetsSchema = z.array(
	z.object({
		asset: z.string(),
		address: addressSchema,
		decimals: z.number().int().min(0).max(36),
	}),
);

/**
 * pUSD's decimals and the smallest deposit of it. Throws unless the API names
 * the pinned contract and token, and the contract takes that token.
 */
async function readCollateral() {
	const [exchange, assets] = await Promise.all([
		readPublic("info/exchange", ExchangeSchema),
		readPublic("info/assets", AssetsSchema),
	]);
	if (exchange.chain_id !== CHAIN_ID || exchange.contract !== EXCHANGE) {
		throw new DepositMethodUnsupportedError(
			`Polymarket's API names the deposit contract ${exchange.contract} on chain ${exchange.chain_id}, not ${EXCHANGE} on chain ${CHAIN_ID}`,
		);
	}
	const [collateral, ...others] = assets.filter(
		({ asset }) => asset === SYMBOL,
	);
	if (collateral?.address !== PUSD || others.length > 0) {
		throw new DepositMethodUnsupportedError(
			`Polymarket's API does not name ${PUSD} as its ${SYMBOL}`,
		);
	}
	const chain = EVM_CHAINS[CHAIN_ID];
	const [[minimum], [decimals]] = await Promise.all([
		readContract(chain, EXCHANGE, SUPPORTED_ASSETS, PUSD.slice(2)),
		readContract(chain, PUSD, DECIMALS),
	]);
	if (decimals !== BigInt(collateral.decimals)) {
		throw new DepositMethodUnsupportedError(
			`${SYMBOL} does not have the ${collateral.decimals} decimals that Polymarket's API says`,
		);
	}
	if (!minimum) {
		throw new DepositMethodUnsupportedError(
			`Polymarket's contract does not take ${SYMBOL} now`,
		);
	}
	const documented = ceilAtoms(DOCUMENTED_MINIMUM, collateral.decimals);
	return {
		decimals: collateral.decimals,
		minimum: minimum > documented ? minimum : documented,
	};
}

async function prepare(
	request: PolymarketDepositRequest,
	{ amountAtoms }: Amounts,
): Promise<DepositSteps> {
	const { account, network } = request;
	const [{ decimals, minimum }] = await Promise.all([
		readCollateral(),
		assertPerpsAccount(request),
	]);
	assertDepositAmount("Polymarket", SYMBOL, amountAtoms, minimum);
	return {
		method: "exchange-v1-deposit",
		sourceChain: `eip155:${CHAIN_ID}`,
		...contractCall({
			asset: { address: PUSD, symbol: SYMBOL, decimals },
			to: EXCHANGE,
			amountAtoms,
			signature: DEPOSIT_SIGNATURE,
			args: [PUSD, amountAtoms, account],
		}),
		credit: {
			account,
			balance: "perps",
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
				`Never transfer ${SYMBOL} to the Polymarket contract; a plain transfer is not credited. Use deposit().`,
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network } },
	};
}

const DepositsSchema = z.object({
	data: z.array(
		z.looseObject({
			hash: z.string(),
			asset: z.string(),
			amount: z.string().regex(/^[0-9]+(?:\.[0-9]+)?$/),
			to: addressSchema,
			status: z.enum(["pending", "confirmed", "removed"]),
			created_timestamp: z.number().int(),
			confirmed_timestamp: z.number().int().nullish(),
		}),
	),
	more: z.boolean(),
});

/**
 * Credited only when exactly one of the account's deposit records names the
 * transaction with the claimed amount and is confirmed. A record's `to` is
 * read as the account that the contract's Deposit event names. No real record
 * was read; if the venue means something else, nothing is credited.
 */
async function confirm(
	request: PolymarketDepositRequest,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { account, network } = request;
	const refused = checkEvmClaim(claim, account, network);
	if (refused) {
		return refused;
	}
	await assertCredentialsAccount(request);
	const hash = claim.transactionHash.toLowerCase();
	const { data, more } = await readPrivate(
		request,
		`account/deposits?hash=${hash}`,
		DepositsSchema,
	);
	// An unread record could be a second match.
	if (more) {
		throw new Error("Polymarket deposit history could not be read to its end");
	}
	const named = data.filter(
		(entry) =>
			entry.hash.toLowerCase() === hash &&
			entry.to === account &&
			entry.asset === SYMBOL,
	);
	// A removed record is of a block that the chain dropped.
	const live = named.filter((entry) => entry.status !== "removed");
	if (live.length === 0 && named.length > 0) {
		return {
			status: "pending",
			reason: "Polymarket reports the deposit as removed from the chain",
		};
	}
	const match = matchRecord(live, claim, (entry) => entry.amount);
	if ("credit" in match) {
		return match.credit;
	}
	const { record: entry } = match;
	if (entry.status !== "confirmed") {
		return {
			status: "pending",
			reason: `Polymarket reports the deposit as ${entry.status}`,
		};
	}
	return {
		status: "credited",
		account,
		creditedAmount: new Precise(entry.amount).toString(),
		creditedAt: entry.confirmed_timestamp ?? entry.created_timestamp,
		entry,
	};
}

export const polymarket = defineDepositVenue(
	{
		note: "Public and on-chain answers only; no deposit has been signed",
		methods: { "exchange-v1-deposit": { status: "built" } },
		// Never added: an address with no Perps account is refused.
		newAccountWarning: "Polymarket has not seen this account.",
		parse,
		prepare,
		confirm,
	},
	"Polymarket",
);
