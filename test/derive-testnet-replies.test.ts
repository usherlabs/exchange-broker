import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleOrders } from "../src/handlers/execute-action/orders";
import { Action } from "../src/helpers/constants";
import { createActionContext, testPolicy } from "./order-bounds-fixtures";
import {
	contractMarket,
	instrument,
	listing,
	MARKETS,
	PERP,
	type Reply,
	sessionKeyPool,
} from "./session-key-fixtures";

/**
 * Replies recorded on Derive testnet through the broker's session-key client,
 * with the owner, signer, subaccount and signatures replaced by fixture values.
 */
const recorded = (name: string) =>
	JSON.parse(
		readFileSync(
			join(import.meta.dir, "fixtures/derive-testnet", `${name}.json`),
			"utf8",
		),
	) as { path: string; reply?: unknown; error?: unknown };

// ETH-PERP as testnet lists it.
const PERP_RULES = {
	precision: { amount: 0.001, price: 0.01 },
	limits: { amount: { min: 0.1, max: 1000 } },
	info: {
		...contractMarket().info,
		amount_step: "0.001",
		tick_size: "0.01",
		minimum_amount: "0.1",
	},
};
const testnetListing = listing(
	[],
	[
		instrument({
			instrument_type: "perp",
			instrument_name: "ETH-PERP",
			option_details: undefined,
			amount_step: "0.001",
			tick_size: "0.01",
		}),
	],
);

function replay(routes: Record<string, string>): Reply {
	return (request) => {
		const name = routes[request.path];
		if (!name) return testnetListing(request);
		const { reply, error } = recorded(name);
		return error ? Response.json(error, { status: 400 }) : reply;
	};
}

async function act(
	action: (typeof Action)[keyof typeof Action],
	payload: Record<string, string>,
	routes: Record<string, string>,
	symbol = PERP,
) {
	const { exchange, sent } = sessionKeyPool(replay(routes));
	exchange.setMarkets(
		MARKETS.map((market) =>
			market.symbol === PERP ? { ...market, ...PERP_RULES } : market,
		) as never,
	);
	const context = createActionContext(action, exchange, {
		payload,
		symbol,
		policy: testPolicy({
			order: { rule: { markets: ["DERIVE:*"], limits: [] } },
		} as never),
		cex: "derive",
	});
	await handleOrders(context.ctx);
	return {
		error: context.getError() as { code?: number; message?: string } | null,
		order: context.getResult(),
		sent: sent.filter((request) => request.path.startsWith("private/")),
	};
}

describe("recorded Derive testnet replies", () => {
	test("a filled immediate order reports the venue's fill and fee", async () => {
		const { error, order } = await act(
			Action.CreateOrder,
			{
				side: "buy",
				amountBase: "0.1",
				price: "1707.48",
				maxFee: "5",
				timeInForce: "IOC",
				clientOrderId: "tn-cap-order-filled-86150236",
			},
			{ "private/order": "order-filled" },
		);
		expect(error).toBeNull();
		expect(order).toMatchObject({
			id: "dc18f326-ffb0-4104-b8fc-6bc802039c4b",
			symbol: PERP,
			side: "buy",
			status: "closed",
			venueStatus: "filled",
			amount: "0.1",
			price: "1707.48",
			filled: "0.1",
			average: "1674.99",
			fee: { cost: "0.060235259767", currency: "USDC" },
		});
	});

	test("a reduce-only close reports its fill", async () => {
		const { error, order } = await act(
			Action.CreateOrder,
			{
				side: "sell",
				amountBase: "0.1",
				price: "1643.14",
				maxFee: "5",
				timeInForce: "IOC",
				reduceOnly: "true",
				clientOrderId: "tn-cap-order-reduce-only-filled-86150891",
			},
			{ "private/order": "order-reduce-only-filled" },
		);
		expect(error).toBeNull();
		expect(order).toMatchObject({
			side: "sell",
			status: "closed",
			filled: "0.1",
		});
	});

	test("a resting order is open with no fill, cost or average", async () => {
		const { error, order } = await act(
			Action.CreateOrder,
			{
				side: "buy",
				amountBase: "0.1",
				price: "1643.14",
				maxFee: "5",
				timeInForce: "GTC",
				clientOrderId: "tn-cap-order-resting-86149006",
			},
			{ "private/order": "order-resting" },
		);
		expect(error).toBeNull();
		expect(order).toMatchObject({
			status: "open",
			filled: "0",
			timeInForce: "GTC",
		});
		expect(order.cost).toBeUndefined();
		expect(order.average).toBeUndefined();
	});

	test("cancel returns the cancelled order", async () => {
		const { error, order } = await act(
			Action.CancelOrder,
			{ orderId: "69412b4d-2f3f-4a17-8465-c841b4fffa59" },
			{ "private/cancel": "cancel" },
		);
		expect(error).toBeNull();
		expect(order).toMatchObject({
			id: "69412b4d-2f3f-4a17-8465-c841b4fffa59",
			status: "canceled",
			venueStatus: "cancelled",
		});
	});

	test("lookup by order id reads the venue's order", async () => {
		const { error, order } = await act(
			Action.GetOrderDetails,
			{ orderId: "69412b4d-2f3f-4a17-8465-c841b4fffa59" },
			{ "private/get_order": "order-by-id" },
			"",
		);
		expect(error).toBeNull();
		expect(order).toMatchObject({ symbol: PERP, status: "canceled" });
	});

	test("lookup by client order id finds the one order in history", async () => {
		const { error, order } = await act(
			Action.GetOrderDetails,
			{
				clientOrderId: "tn-cap-order-filled-86150236",
				since: "1796186000000",
			},
			{
				"private/get_open_orders": "open-orders",
				"private/get_order_history": "order-history",
			},
		);
		expect(error).toBeNull();
		expect(order).toMatchObject({
			id: "dc18f326-ffb0-4104-b8fc-6bc802039c4b",
			status: "closed",
		});
	});

	test("max fee too low is a rejection", async () => {
		const { error } = await act(
			Action.CreateOrder,
			{
				side: "buy",
				amountBase: "0.1",
				price: "1707.48",
				maxFee: "1",
				timeInForce: "IOC",
				clientOrderId: "tn-max-fee",
			},
			{ "private/order": "reject-max-fee" },
		);
		expect(error?.message).toStartWith("order_rejected: 11023");
	});

	test("a reduce-only refusal leaves the outcome unknown", async () => {
		const { error } = await act(
			Action.CreateOrder,
			{
				side: "sell",
				amountBase: "0.1",
				price: "1643.14",
				maxFee: "5",
				timeInForce: "IOC",
				reduceOnly: "true",
				clientOrderId: "tn-reduce-only",
			},
			{ "private/order": "reject-reduce-only" },
		);
		expect(error?.message).toStartWith("order_outcome_unknown");
	});
});
