import type { Exchange } from "ccxt";
import { createBrokerPool } from "../src/helpers/broker";

export const SESSION_KEY = `0x${"11".repeat(32)}`;
export const SESSION_ADDRESS = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";
export const OWNER = "0x00000000000000000000000000000000000000b2";
export const OPTION = "ETH/USDC:USDC-261225-3000-P";
export const PERP = "ETH/USDC:USDC";
const FAR = Date.UTC(2099, 0, 1);

export function contractMarket(overrides: Record<string, unknown> = {}) {
	return {
		id: "ETH-20261225-3000-P",
		symbol: OPTION,
		base: "ETH",
		quote: "USDC",
		settle: "USDC",
		type: "option",
		spot: false,
		option: true,
		swap: false,
		contract: true,
		active: true,
		expiry: FAR,
		precision: { amount: 0.01, price: 0.1 },
		limits: { amount: { min: 0.1, max: 1000 } },
		info: {
			amount_step: "0.01",
			tick_size: "0.1",
			minimum_amount: "0.1",
			maximum_amount: "1000",
			base_asset_address: "0x00000000000000000000000000000000000000c3",
			base_asset_sub_id: "39614082287924319838483674368",
		},
		...overrides,
	};
}

export const MARKETS = [
	contractMarket(),
	contractMarket({
		id: "ETH-PERP",
		symbol: PERP,
		type: "swap",
		option: false,
		swap: true,
		expiry: undefined,
	}),
	contractMarket({
		id: "ETH-20200101-1-C",
		symbol: "ETH/USDC:USDC-200101-1-C",
		expiry: 1,
	}),
	contractMarket({
		id: "ETH-20261225-9-C",
		symbol: "ETH/USDC:USDC-261225-9-C",
		active: false,
	}),
];

export function rawOrder(overrides: Record<string, unknown> = {}) {
	return {
		order_id: "order-1",
		label: "client-1",
		instrument_name: "ETH-20261225-3000-P",
		direction: "buy",
		order_type: "limit",
		time_in_force: "ioc",
		order_status: "filled",
		amount: "0.2",
		limit_price: "12.5",
		filled_amount: "0.2",
		average_price: "12.1",
		order_fee: "0.03",
		creation_timestamp: 1767225600000,
		last_update_timestamp: 1767225600100,
		signature: `0x${"ab".repeat(65)}`,
		...overrides,
	};
}

export type Sent = {
	path: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
};
export type Reply = (sent: Sent) => unknown;

/**
 * A real pool with the real pinned client. Requests go to a local reply
 * function. It says nothing about what the venue accepts.
 */
export function sessionKeyPool(
	reply: Reply,
	creds: Record<string, unknown> = {},
) {
	const pool = createBrokerPool({
		derive: {
			apiKey: OWNER,
			apiSecret: SESSION_KEY,
			subAccountId: "7",
			...creds,
		},
	} as never);
	const entry = pool.derive;
	if (!entry) throw new Error("derive pool missing");
	const exchange = entry.primary.exchange;
	const sent: Sent[] = [];
	exchange.setMarkets(MARKETS as never);
	exchange.fetchImplementation = async (
		url: string,
		init: { headers?: Record<string, string>; body?: string },
	) => {
		const request = {
			path: url.replace(/^.*\/v3\//, ""),
			headers: { ...(init.headers ?? {}) },
			body: JSON.parse(init.body ?? "{}"),
		};
		sent.push(request);
		const result = await reply(request);
		return result instanceof Response ? result : Response.json(result);
	};
	return { pool, exchange: exchange as Exchange, sent };
}

/** An exchange that lists no contract. */
export const emptyListing: Reply = ({ path }) => {
	if (path.startsWith("public/get_time")) return { result: Date.now() };
	if (path.startsWith("public/get_all_currencies")) return { result: [] };
	return { result: { instruments: [], pagination: { count: 0 } } };
};

export const instrument = (overrides: Record<string, unknown> = {}) => ({
	instrument_type: "option",
	instrument_name: "ETH-20261225-3000-P",
	base_currency: "ETH",
	quote_currency: "USDC",
	is_active: true,
	option_details: {
		expiry: Date.UTC(2026, 11, 25, 8) / 1000,
		strike: "3000",
		option_type: "P",
	},
	amount_step: "0.01",
	tick_size: "0.1",
	minimum_amount: "0.1",
	maximum_amount: "1000",
	base_asset_address: "0x00000000000000000000000000000000000000c3",
	base_asset_sub_id: "39614082287924319838483674368",
	...overrides,
});

/** An exchange that lists the given options and accepts private requests. */
export const listing =
	(
		options: Record<string, unknown>[],
		perps: Record<string, unknown>[] = [],
	): Reply =>
	(request) => {
		if (request.path.startsWith("private/cancel"))
			return { result: rawOrder({ order_status: "cancelled" }) };
		if (request.path.startsWith("private/"))
			return { result: { order: rawOrder() } };
		if (!request.path.includes("get_all_instruments"))
			return emptyListing(request);
		const type = request.body.instrument_type;
		const instruments =
			type === "option" ? options : type === "perp" ? perps : [];
		return {
			result: { instruments, pagination: { count: instruments.length } },
		};
	};

/** The contracts of MARKETS, as the exchange lists them. */
export const fullListing = listing(
	[
		instrument(),
		instrument({
			instrument_name: "ETH-20261225-9-C",
			is_active: false,
			option_details: {
				expiry: Date.UTC(2026, 11, 25, 8) / 1000,
				strike: "9",
				option_type: "C",
			},
		}),
		instrument({
			instrument_name: "ETH-20200101-1-C",
			option_details: {
				expiry: Date.UTC(2020, 0, 1, 8) / 1000,
				strike: "1",
				option_type: "C",
			},
		}),
	],
	[
		instrument({
			instrument_type: "perp",
			instrument_name: "ETH-PERP",
			option_details: undefined,
		}),
	],
);

export const privateSent = (sent: Sent[]) =>
	sent.filter((request) => request.path.startsWith("private/"));
