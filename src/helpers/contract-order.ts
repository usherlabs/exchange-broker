import ccxt, { type Exchange, Precise } from "ccxt";
import type { ActionValidationReason } from "../schemas/action-evidence";
import {
	type ContractOrderPayload,
	ContractOrderPayloadSchema,
} from "../schemas/action-payloads";
import type { PolicyConfig } from "../types";
import type {
	ActionValidationInput,
	ActionValidationOutcome,
} from "./action-validation";
import { parsePayload } from "./grpc/payload";
import { getSessionKeyAccount } from "./session-key-account";
import { isRecord } from "./shared/guards";

/**
 * Orders for one named option or perpetual. Placement and validation share
 * checkContractOrder, and create, lookup and cancel share
 * normalizeContractOrder.
 */

const CONTRACT_ORDER_EXCHANGES = new Set(["derive"]);
/** A refusal rests on markets at most this old. */
const MARKET_RELOAD_INTERVAL_MS = 10_000;
/** The venue refuses a signature that expires in under 300 seconds. */
const IMMEDIATE_SIGNATURE_SECONDS = 600;
/** A resting order also ends when its signature expires. */
const RESTING_SIGNATURE_SECONDS = 7 * 24 * 60 * 60;

/**
 * Venue replies that mean the order was not accepted. Any other failure after
 * submission starts leaves the outcome unknown: in particular 9000
 * (confirmation timeout), 9001 and -32603 (internal error), 11017 (a nonce
 * already used, which may be this order), and conditions that could arise after
 * part of an order matched (self-crossing, open order limit, reduce-only).
 */
const REJECTION_CODES = new Set([
	"-32602", // invalid params
	"11000", // insufficient funds
	"11008", // post-only reject
	"11009", // no liquidity for an immediate order
	"11010", // post-only invalid order type
	"11011", // invalid signature expiry
	"11012", // invalid amount
	"11013", // invalid limit price
	"11014", // fill-or-kill not filled
	"11015", // market maker protection frozen
	"11021", // instrument not live
	"11023", // max fee too low
	"11024", // reduce-only not supported with this time in force
	"11027", // subaccount in liquidation
	"12001", // instrument not found
	"14001", // subaccount not found
	"14014", // signature invalid
	"14021", // request refused before it is read; testnet uses it for an IP outside the allowlist
	"14023", // signer is not a registered session key
	"14029", // session key IP not allowed
	"14030", // session key expired
	"14031", // session key scope
	"16000", // restricted region
	"16001", // account disabled
]);

type Contract = {
	symbol: string;
	type: "option" | "swap";
	base: string;
	settle: string;
	amountStep?: string;
	priceTick?: string;
	minAmount?: string;
	maxAmount?: string;
	active: boolean;
	expiry?: number;
};

export type ContractOrderTerms = ContractOrderPayload & {
	contract: Contract;
	subaccountId?: number;
};

type ContractOrderCheck =
	| { valid: true; terms: ContractOrderTerms }
	| { valid: false; reasons: ActionValidationReason[] };

export function isContractOrderExchange(cex: string): boolean {
	return CONTRACT_ORDER_EXCHANGES.has(cex.trim().toLowerCase());
}

function decimalText(value: unknown): string | undefined {
	if (typeof value === "number" && Number.isFinite(value)) {
		return new Precise(String(value)).toString();
	}
	return typeof value === "string" && /^-?[0-9]+(?:\.[0-9]+)?$/.test(value)
		? value
		: undefined;
}

function readContract(
	exchange: Exchange,
	symbol: string,
): Contract | undefined {
	const markets = exchange.markets as Record<string, unknown> | undefined;
	const market =
		markets && Object.hasOwn(markets, symbol) ? markets[symbol] : undefined;
	if (
		!isRecord(market) ||
		market.symbol !== symbol ||
		(market.type !== "option" && market.type !== "swap")
	) {
		return undefined;
	}
	const info = isRecord(market.info) ? market.info : {};
	const precision = isRecord(market.precision) ? market.precision : {};
	const limits = isRecord(market.limits) ? market.limits : {};
	const amount = isRecord(limits.amount) ? limits.amount : {};
	return {
		symbol,
		type: market.type,
		base: String(market.base),
		settle: String(market.settle),
		// The venue's own text avoids rounding a step through a double.
		amountStep: decimalText(info.amount_step) ?? decimalText(precision.amount),
		priceTick: decimalText(info.tick_size) ?? decimalText(precision.price),
		minAmount: decimalText(info.minimum_amount) ?? decimalText(amount.min),
		maxAmount: decimalText(info.maximum_amount) ?? decimalText(amount.max),
		active: market.active === true,
		expiry: typeof market.expiry === "number" ? market.expiry : undefined,
	};
}

type MarketLoad = { loadedAt: number; loading?: Promise<void> };
const marketLoads = new WeakMap<Exchange, MarketLoad>();

/**
 * Loads the markets now, sharing a load that is already running. CCXT's own
 * loadMarkets(true) is not used: it keeps the rejected promise of a failed load
 * and returns it to every later loadMarkets call on the shared client.
 */
async function loadContractMarkets(exchange: Exchange): Promise<void> {
	const state = marketLoads.get(exchange) ?? { loadedAt: 0 };
	marketLoads.set(exchange, state);
	state.loading ??= (async () => {
		try {
			await exchange.loadMarketsHelper(true);
			state.loadedAt = Date.now();
		} finally {
			state.loading = undefined;
		}
	})();
	await state.loading;
}

function marketAge(exchange: Exchange): number {
	return Date.now() - (marketLoads.get(exchange)?.loadedAt ?? 0);
}

export async function ensureContractMarkets(exchange: Exchange): Promise<void> {
	if (exchange.markets === undefined) {
		await loadContractMarkets(exchange);
	}
}

/**
 * Reads a contract by its exact symbol. A missing or unacceptable contract is
 * read again from fresh markets, so a new listing or a changed step is seen.
 */
async function findContract(
	exchange: Exchange,
	symbol: string,
	acceptable: (contract: Contract) => boolean,
): Promise<Contract | undefined> {
	await ensureContractMarkets(exchange);
	const known = readContract(exchange, symbol);
	if (known && acceptable(known)) {
		return known;
	}
	if (marketAge(exchange) < MARKET_RELOAD_INTERVAL_MS) {
		return known;
	}
	await loadContractMarkets(exchange);
	return readContract(exchange, symbol);
}

/** True when the exchange lists the contract, after one refresh if needed. */
export async function isListedContract(
	exchange: Exchange,
	symbol: string,
): Promise<boolean> {
	return (await findContract(exchange, symbol, () => true)) !== undefined;
}

function checkPolicy(
	policy: PolicyConfig,
	cex: string,
): ActionValidationReason | undefined {
	const rule = policy.order.rule;
	const everyMarket = new Set(["*", `${cex.trim().toUpperCase()}:*`]);
	if (
		!rule.markets.some((pattern) =>
			everyMarket.has(pattern.trim().toUpperCase()),
		)
	) {
		return {
			code: "policy_denied",
			message: `policy_order_denied: A contract order needs a policy that admits every ${cex.trim().toUpperCase()} market`,
		};
	}
	if ((rule.limits ?? []).length > 0) {
		return {
			code: "policy_denied",
			message:
				"policy_order_denied: The policy sets from/to token limits, which cannot be applied to a contract order",
		};
	}
	return undefined;
}

function isMultiple(value: string, step: string): boolean {
	return (
		Precise.stringGt(step, "0") &&
		Precise.stringEq(Precise.stringMod(value, step) ?? "1", "0")
	);
}

function checkContract(
	order: ContractOrderPayload,
	contract: Contract,
): ActionValidationReason[] {
	const reasons: ActionValidationReason[] = [];
	if (!contract.active) {
		reasons.push({
			code: "market_unavailable",
			field: "symbol",
			message: `Contract ${contract.symbol} is not active`,
		});
	}
	if (contract.expiry !== undefined && contract.expiry <= Date.now()) {
		reasons.push({
			code: "market_unavailable",
			field: "symbol",
			message: `Contract ${contract.symbol} has expired`,
		});
	}
	const violated = (field: string, message: string) =>
		reasons.push({ code: "market_limit_violated", field, message });
	if (contract.amountStep === undefined) {
		violated("amountBase", "The contract's amount step is not known");
	} else if (!isMultiple(order.amountBase, contract.amountStep)) {
		violated(
			"amountBase",
			`Amount ${order.amountBase} is not a multiple of ${contract.amountStep}`,
		);
	}
	if (contract.priceTick === undefined) {
		violated("price", "The contract's tick size is not known");
	} else if (!isMultiple(order.price, contract.priceTick)) {
		violated(
			"price",
			`Price ${order.price} is not a multiple of ${contract.priceTick}`,
		);
	}
	if (
		contract.minAmount !== undefined &&
		Precise.stringLt(order.amountBase, contract.minAmount)
	) {
		violated(
			"amountBase",
			`Amount ${order.amountBase} is below the minimum ${contract.minAmount}`,
		);
	}
	if (
		contract.maxAmount !== undefined &&
		Precise.stringGt(order.amountBase, contract.maxAmount)
	) {
		violated(
			"amountBase",
			`Amount ${order.amountBase} exceeds the maximum ${contract.maxAmount}`,
		);
	}
	return reasons;
}

/**
 * Every check placement makes before it submits. A venue that cannot be read
 * throws, because "could not check" is not "would be refused".
 */
export async function checkContractOrder(input: {
	policy: PolicyConfig;
	exchange: Exchange;
	cex: string;
	symbol: string | undefined;
	payload: Record<string, string> | undefined;
}): Promise<ContractOrderCheck> {
	const reasons: ActionValidationReason[] = [];
	const parsed = parsePayload(ContractOrderPayloadSchema, input.payload ?? {});
	if (!parsed.success) {
		reasons.push({ code: "invalid_request", message: parsed.message });
	}
	const symbol = input.symbol ?? "";
	if (!symbol) {
		reasons.push({
			code: "invalid_request",
			field: "symbol",
			message: "ValidationError: Symbol required",
		});
	}
	const denied = checkPolicy(input.policy, input.cex);
	if (denied) {
		reasons.push(denied);
	}
	const order = parsed.success ? parsed.data : undefined;
	if (
		order?.reduceOnly &&
		order.timeInForce !== "IOC" &&
		order.timeInForce !== "FOK"
	) {
		reasons.push({
			code: "time_in_force_invalid",
			field: "reduceOnly",
			message: "reduceOnly requires timeInForce IOC or FOK",
		});
	}
	const contract = symbol
		? await findContract(
				input.exchange,
				symbol,
				(known) => !order || checkContract(order, known).length === 0,
			)
		: undefined;
	if (symbol && !contract) {
		reasons.push({
			code: "market_unavailable",
			field: "symbol",
			message: `${symbol} is not an option or perpetual listed by ${input.cex}`,
		});
	}
	if (order && contract) {
		reasons.push(...checkContract(order, contract));
	}
	if (reasons.length > 0 || !order || !contract) {
		return { valid: false, reasons };
	}
	return {
		valid: true,
		terms: {
			...order,
			contract,
			subaccountId: getSessionKeyAccount(input.exchange)?.subaccountId,
		},
	};
}

export async function validateContractOrderAction(
	input: ActionValidationInput,
): Promise<ActionValidationOutcome> {
	input.checks.push(
		"payload",
		"order_policy",
		"contract_resolution",
		"market_status",
		"market_precision",
		"market_limits",
		"market_time_in_force",
	);
	const check = await checkContractOrder({
		policy: input.policy,
		exchange: input.broker,
		cex: input.cex,
		symbol: input.symbol,
		payload: input.payload,
	});
	if (!check.valid) {
		return { valid: false, reasons: check.reasons };
	}
	const { terms } = check;
	return {
		valid: true,
		normalized: {
			symbol: terms.contract.symbol,
			marketType: terms.contract.type,
			contractType: terms.contract.type,
			side: terms.side,
			orderType: "limit",
			amount: terms.amountBase,
			price: terms.price,
			maxFee: terms.maxFee,
			maxFeeUnit: `${terms.contract.settle} per ${terms.contract.base}`,
			timeInForce: terms.timeInForce,
			postOnly: terms.timeInForce === "PO",
			reduceOnly: terms.reduceOnly,
			clientOrderId: terms.clientOrderId,
			subaccountId: terms.subaccountId,
			adjustments: [],
		},
	};
}

/** CCXT params for a checked order. The exchange clock bounds the signature. */
export function contractOrderParams(
	exchange: Exchange,
	terms: ContractOrderTerms,
): Record<string, string | number | boolean> {
	const immediate = terms.timeInForce === "IOC" || terms.timeInForce === "FOK";
	const lifetime = immediate
		? IMMEDIATE_SIGNATURE_SECONDS
		: RESTING_SIGNATURE_SECONDS;
	return {
		max_fee: terms.maxFee,
		clientOrderId: terms.clientOrderId,
		signature_expiry_sec: Math.floor(exchange.nonce() / 1000) + lifetime,
		// CCXT sends post-only whenever the key is present, even when false.
		...(terms.timeInForce === "PO"
			? { postOnly: true }
			: { timeInForce: terms.timeInForce }),
		...(terms.reduceOnly && { reduceOnly: true }),
	};
}

/** The venue's own rejection, or undefined when the outcome is not known. */
export function establishedRejection(error: unknown): string | undefined {
	if (!(error instanceof ccxt.ExchangeError)) {
		return undefined;
	}
	const start = error.message.indexOf("{");
	if (start < 0) {
		return undefined;
	}
	let reply: unknown;
	try {
		reply = JSON.parse(error.message.slice(start));
	} catch {
		return undefined;
	}
	const venueError = isRecord(reply) ? reply.error : undefined;
	if (!isRecord(venueError)) {
		return undefined;
	}
	const code = String(venueError.code);
	if (!REJECTION_CODES.has(code)) {
		return undefined;
	}
	const detail = [venueError.message, venueError.data]
		.filter((part): part is string => typeof part === "string")
		.join(": ")
		.replace(/\s+/g, " ")
		.slice(0, 300);
	return `order_rejected: ${code} ${detail}`.trim();
}

const VENUE_STATUS: Record<string, string> = {
	open: "open",
	untriggered: "open",
	filled: "closed",
	cancelled: "canceled",
	canceled: "canceled",
	expired: "expired",
	rejected: "rejected",
};

function contractSymbol(exchange: Exchange, instrument: string): string {
	const byId = exchange.markets_by_id as Record<string, unknown> | undefined;
	const known = byId?.[instrument];
	const market = Array.isArray(known) ? known[0] : known;
	if (isRecord(market) && typeof market.symbol === "string") {
		return market.symbol;
	}
	// An expired contract is no longer listed, so it is named from its id.
	const option = /^([A-Z0-9]+)-20([0-9]{6})-([0-9]+(?:_[0-9]+)?)-([CP])$/.exec(
		instrument,
	);
	return option
		? `${option[1]}/USDC:USDC-${option[2]}-${option[3]?.replace("_", ".")}-${option[4]}`
		: instrument;
}

export type ContractOrderResult = Record<string, unknown> & {
	id?: string;
	clientOrderId?: string;
	symbol?: string;
};

/**
 * One order as the venue reports it. CCXT's parsed order is not used: it reads
 * an expired order as rejected and can infer a cost from the limit price.
 */
export function normalizeContractOrder(
	exchange: Exchange,
	raw: unknown,
): ContractOrderResult {
	const order = isRecord(raw) ? raw : {};
	const text = (value: unknown) =>
		typeof value === "string" && value !== "" ? value : undefined;
	const instrument = text(order.instrument_name);
	const venueStatus = text(order.order_status);
	const filled = decimalText(order.filled_amount);
	const reportedAverage = decimalText(order.average_price);
	const hasFill =
		filled !== undefined &&
		Precise.stringGt(filled, "0") &&
		reportedAverage !== undefined &&
		Precise.stringGt(reportedAverage, "0");
	const fee = decimalText(order.order_fee);
	const timeInForce = text(order.time_in_force);
	const id = text(order.order_id);
	return Object.fromEntries(
		Object.entries({
			id,
			orderId: id,
			clientOrderId: text(order.label),
			symbol: instrument && contractSymbol(exchange, instrument),
			side: text(order.direction),
			type: text(order.order_type),
			timeInForce:
				timeInForce === "post_only" ? "PO" : timeInForce?.toUpperCase(),
			reduceOnly:
				typeof order.reduce_only === "boolean" ? order.reduce_only : undefined,
			status: venueStatus && (VENUE_STATUS[venueStatus] ?? venueStatus),
			venueStatus,
			cancelReason: text(order.cancel_reason),
			amount: decimalText(order.amount),
			price: decimalText(order.limit_price),
			filled,
			...(hasFill && {
				average: reportedAverage,
				cost: Precise.stringMul(filled, reportedAverage),
			}),
			...(fee !== undefined && { fee: { cost: fee, currency: "USDC" } }),
			timestamp:
				typeof order.creation_timestamp === "number"
					? order.creation_timestamp
					: undefined,
			lastUpdateTimestamp:
				typeof order.last_update_timestamp === "number"
					? order.last_update_timestamp
					: undefined,
		}).filter(([, value]) => value !== undefined && value !== ""),
	);
}
