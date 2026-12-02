import { describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import ccxt, { type Exchange } from "ccxt";
import { handleOrders } from "../src/handlers/execute-action/orders";
import { handleValidateAction } from "../src/handlers/execute-action/validate";
import { Action } from "../src/helpers/constants";
import type { PolicyConfig } from "../src/types";
import {
	createActionContext,
	createOfflineExchange,
	testPolicy,
} from "./order-bounds-fixtures";
import {
	contractMarket,
	emptyListing,
	fullListing,
	instrument,
	listing,
	MARKETS,
	OPTION,
	OWNER,
	PERP,
	privateSent,
	type Reply,
	rawOrder,
	SESSION_ADDRESS,
	SESSION_KEY,
	sessionKeyPool,
} from "./session-key-fixtures";

const policyOf = (markets: string[], limits: unknown[] = []) =>
	testPolicy({ order: { rule: { markets, limits } } } as never);
const OPEN_POLICY = policyOf(["DERIVE:*"]);
const ORDER = {
	side: "buy",
	amountBase: "0.2",
	price: "12.5",
	maxFee: "1.5",
	timeInForce: "IOC",
	clientOrderId: "client-1",
};
const accepted: Reply = () => ({
	result: { order: rawOrder(), trades: [] },
});

async function act(
	action: (typeof Action)[keyof typeof Action],
	options: {
		payload?: Record<string, string>;
		symbol?: string;
		policy?: PolicyConfig;
		reply?: Reply;
	} = {},
) {
	const { exchange, sent } = sessionKeyPool(options.reply ?? accepted);
	const context = createActionContext(action, exchange, {
		payload: options.payload ?? ORDER,
		symbol: options.symbol ?? OPTION,
		policy: options.policy ?? OPEN_POLICY,
		cex: "derive",
	});
	await handleOrders(context.ctx);
	expect(context.getCallbackCount()).toBe(1);
	return {
		error: context.getError(),
		result: context.getResult(),
		sent: privateSent(sent),
		orders: sent.filter((request) => request.path === "private/order"),
	};
}

async function validate(
	payload: Record<string, string>,
	options: { symbol?: string; policy?: PolicyConfig } = {},
) {
	const { exchange, sent } = sessionKeyPool(fullListing);
	const context = createActionContext(Action.ValidateAction, exchange, {
		payload: {
			request: JSON.stringify({
				action: Action.CreateOrder,
				symbol: options.symbol ?? OPTION,
				payload,
			}),
		},
		policy: options.policy ?? OPEN_POLICY,
		cex: "derive",
	});
	await handleValidateAction(context.ctx);
	return {
		result: context.getResult(),
		error: context.getError(),
		sent: privateSent(sent),
	};
}

describe("contract order placement", () => {
	test.each([
		[OPTION, "ETH-20261225-3000-P"],
		[PERP, "ETH-PERP"],
	])("sends exactly the named contract %s", async (symbol, instrument) => {
		const { error, orders } = await act(Action.CreateOrder, {
			symbol,
			reply: () => ({
				result: { order: rawOrder({ instrument_name: instrument }) },
			}),
		});
		expect(error).toBeNull();
		expect(orders).toHaveLength(1);
		expect(orders[0]?.body).toMatchObject({
			instrument_name: instrument,
			direction: "buy",
			order_type: "limit",
			amount: "0.2",
			limit_price: "12.5",
			max_fee: "1.5",
			time_in_force: "ioc",
			label: "client-1",
			subaccount_id: 7,
			signer: SESSION_ADDRESS,
		});
		expect(orders[0]?.body).not.toHaveProperty("referral_code");
		expect(orders[0]?.body).not.toHaveProperty("reduce_only");
		expect(orders[0]?.headers["X-DeriveWallet"]).toBe(OWNER);
	});

	test.each([
		["IOC", "ioc", 600],
		["FOK", "fok", 600],
		["GTC", "gtc", 604800],
		["PO", "post_only", 604800],
	])("sets %s and bounds the signature", async (mode, wire, seconds) => {
		const { orders } = await act(Action.CreateOrder, {
			payload: { ...ORDER, timeInForce: mode },
		});
		expect(orders[0]?.body.time_in_force).toBe(wire);
		const left =
			Number(orders[0]?.body.signature_expiry_sec) - Date.now() / 1000;
		expect(Math.abs(left - seconds)).toBeLessThan(5);
	});

	test("signs for the owner, subaccount and exact terms", async () => {
		const signatureOf = async (
			exchange: Exchange,
			sent: { body: Record<string, unknown> }[],
			params: Record<string, unknown>,
			maxFee = "1.000000000000000001",
		) => {
			exchange.nonceString = () => "1767225600000123456";
			await exchange.createOrder(
				OPTION,
				"limit",
				"buy",
				"0.2" as never,
				"12.5" as never,
				{
					max_fee: maxFee,
					clientOrderId: "client-1",
					signature_expiry_sec: 1769817600,
					timeInForce: "IOC",
					...params,
				},
			);
			return sent.at(-1)?.body.signature;
		};
		const { exchange, sent } = sessionKeyPool(accepted);
		const reference = (owner: string, subaccountId: number) => {
			const client = new ccxt.derive({
				walletAddress: SESSION_ADDRESS,
				privateKey: SESSION_KEY,
				options: { deriveWalletAddress: owner, subaccount_id: subaccountId },
			});
			client.setMarkets(MARKETS as never);
			const bodies: { body: Record<string, unknown> }[] = [];
			client.fetchImplementation = async (
				_url: string,
				init: { body?: string },
			) => {
				bodies.push({ body: JSON.parse(init.body ?? "{}") });
				return Response.json({ result: { order: rawOrder() } });
			};
			return { client: client as unknown as Exchange, bodies };
		};
		const signature = await signatureOf(exchange, sent, {});
		const same = reference(OWNER, 7);
		expect(signature).toBe(await signatureOf(same.client, same.bodies, {}));
		for (const [owner, subaccountId] of [
			[SESSION_ADDRESS, 7],
			[OWNER, 8],
		] as const) {
			const other = reference(owner, subaccountId);
			expect(signature).not.toBe(
				await signatureOf(other.client, other.bodies, {}),
			);
		}
		const fee = reference(OWNER, 7);
		expect(signature).not.toBe(
			await signatureOf(fee.client, fee.bodies, {}, "1.000000000000000002"),
		);
	});

	test("an order that could not be signed was not submitted", async () => {
		const { exchange, sent } = sessionKeyPool(accepted);
		(exchange as unknown as { signOrder: () => never }).signOrder = () => {
			throw new Error("cannot sign");
		};
		const context = createActionContext(Action.CreateOrder, exchange, {
			payload: ORDER,
			symbol: OPTION,
			policy: OPEN_POLICY,
			cex: "derive",
		});
		await handleOrders(context.ctx);
		expect(context.getError()?.message).toStartWith("order_not_submitted");
		expect(sent).toHaveLength(0);
	});

	test("opens a short", async () => {
		const { orders } = await act(Action.CreateOrder, {
			payload: { ...ORDER, side: "sell" },
			reply: () => ({ result: { order: rawOrder({ direction: "sell" }) } }),
		});
		expect(orders[0]?.body.direction).toBe("sell");
	});

	test("passes reduce-only for an immediate order", async () => {
		const { orders } = await act(Action.CreateOrder, {
			payload: { ...ORDER, reduceOnly: "true" },
		});
		expect(orders[0]?.body.reduce_only).toBe(true);
	});

	test("keeps decimal text that a double would change", async () => {
		const { orders } = await act(Action.CreateOrder, {
			payload: { ...ORDER, maxFee: "1.000000000000000001" },
		});
		expect(orders[0]?.body.max_fee).toBe("1.000000000000000001");
	});

	const refused: {
		name: string;
		payload: Record<string, string>;
		symbol?: string;
		policy?: PolicyConfig;
	}[] = [
		{ name: "amount off step", payload: { ...ORDER, amountBase: "0.205" } },
		{ name: "price off tick", payload: { ...ORDER, price: "12.55" } },
		{ name: "amount below minimum", payload: { ...ORDER, amountBase: "0.05" } },
		{
			name: "amount above maximum",
			payload: { ...ORDER, amountBase: "1000.01" },
		},
		{ name: "missing price", payload: { ...ORDER, price: "" } },
		{ name: "missing max fee", payload: { ...ORDER, maxFee: "" } },
		{ name: "missing time in force", payload: { ...ORDER, timeInForce: "" } },
		{
			name: "missing client order id",
			payload: { ...ORDER, clientOrderId: "" },
		},
		{
			name: "long client order id",
			payload: { ...ORDER, clientOrderId: "x".repeat(65) },
		},
		{ name: "exponent", payload: { ...ORDER, price: "1e1" } },
		{ name: "leading zero", payload: { ...ORDER, price: "012.5" } },
		{ name: "extra params", payload: { ...ORDER, params: "{}" } },
		{ name: "trigger", payload: { ...ORDER, triggerPrice: "1" } },
		{ name: "market type", payload: { ...ORDER, marketType: "swap" } },
		{
			name: "pair form",
			payload: { ...ORDER, fromToken: "USDC", toToken: "ETH" },
		},
		{
			name: "reduce-only resting",
			payload: { ...ORDER, timeInForce: "GTC", reduceOnly: "true" },
		},
		{
			name: "reduce-only post-only",
			payload: { ...ORDER, timeInForce: "PO", reduceOnly: "true" },
		},
		{
			name: "inactive contract",
			payload: ORDER,
			symbol: "ETH/USDC:USDC-261225-9-C",
		},
		{
			name: "expired contract",
			payload: ORDER,
			symbol: "ETH/USDC:USDC-200101-1-C",
		},
		{ name: "no symbol", payload: ORDER, symbol: "" },
		{ name: "instrument id as symbol", payload: ORDER, symbol: "ETH-PERP" },
		{ name: "inherited name as symbol", payload: ORDER, symbol: "constructor" },
		{
			name: "pair policy",
			payload: ORDER,
			policy: policyOf(["DERIVE:ETH/USDC"]),
		},
		{
			name: "other exchange policy",
			payload: ORDER,
			policy: policyOf(["BINANCE:*"]),
		},
		{
			name: "second colon policy",
			payload: ORDER,
			policy: policyOf(["DERIVE:*:ETH"]),
		},
		{
			name: "token limits",
			payload: ORDER,
			policy: policyOf(["*"], [{ from: "USDC", to: "ETH", min: 1, max: 2 }]),
		},
	];
	test.each(
		refused,
	)("refuses before submission, as validation does: $name", async ({
		payload,
		symbol,
		policy,
	}) => {
		const placed = await act(Action.CreateOrder, {
			payload,
			symbol,
			policy,
			reply: fullListing,
		});
		expect(placed.error?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(placed.sent).toHaveLength(0);
		const { result, sent } = await validate(payload, { symbol, policy });
		expect(result.valid).toBe(false);
		expect(
			result.reasons
				.map((reason: { message: string }) => reason.message)
				.join("; "),
		).toBe(placed.error?.message ?? "");
		expect(sent).toHaveLength(0);
	});

	test("an unknown symbol reloads the markets once", async () => {
		const { exchange, sent } = sessionKeyPool(emptyListing);
		for (const _attempt of [1, 2]) {
			const context = createActionContext(Action.CreateOrder, exchange, {
				payload: ORDER,
				symbol: "ETH/USDC:USDC-261225-1-C",
				policy: OPEN_POLICY,
				cex: "derive",
			});
			await handleOrders(context.ctx);
			expect(context.getError()?.code).toBe(grpc.status.INVALID_ARGUMENT);
		}
		expect(privateSent(sent)).toHaveLength(0);
		const listings = sent.filter((request) =>
			request.path.includes("get_all_instruments"),
		);
		// Spot, perpetual and option listings of one reload.
		expect(listings).toHaveLength(3);
	});

	test("a failed reload does not block the next order", async () => {
		const { exchange, sent } = sessionKeyPool((request) =>
			request.path.startsWith("private/")
				? { result: { order: rawOrder() } }
				: new Response("unavailable", { status: 503 }),
		);
		const place = async (symbol: string) => {
			const context = createActionContext(Action.CreateOrder, exchange, {
				payload: ORDER,
				symbol,
				policy: OPEN_POLICY,
				cex: "derive",
			});
			await handleOrders(context.ctx);
			return context.getError();
		};
		const failed = await place("ETH/USDC:USDC-261225-1-C");
		expect(failed?.code).toBe(grpc.status.UNAVAILABLE);
		expect(failed?.message).toStartWith("order_not_submitted");
		expect(privateSent(sent)).toHaveLength(0);
		// Another attempt is still "could not check", not "not listed".
		expect((await place("ETH/USDC:USDC-261225-1-C"))?.code).toBe(
			grpc.status.UNAVAILABLE,
		);
		expect(await place(OPTION)).toBeNull();
		expect(privateSent(sent)).toHaveLength(1);
		// Other actions on the shared client are not affected.
		await exchange.loadMarkets();
	});

	const onMarkets = async (
		action: (typeof Action)[keyof typeof Action],
		markets: unknown[],
		payload: Record<string, string>,
		reply: Reply,
	) => {
		const { exchange, sent } = sessionKeyPool(reply);
		exchange.setMarkets(markets as never);
		const context = createActionContext(action, exchange, {
			payload,
			symbol: OPTION,
			policy: OPEN_POLICY,
			cex: "derive",
		});
		await handleOrders(context.ctx);
		return { error: context.getError(), sent: privateSent(sent) };
	};

	test.each([
		{ name: "was not listed", markets: [MARKETS[1]] },
		{ name: "was inactive", markets: [contractMarket({ active: false })] },
		{
			name: "had another tick size",
			markets: [
				contractMarket({ info: { ...contractMarket().info, tick_size: "5" } }),
			],
		},
	])("an order is checked against fresh markets: $name", async ({
		markets,
	}) => {
		const { error, sent } = await onMarkets(
			Action.CreateOrder,
			markets,
			ORDER,
			listing([instrument()]),
		);
		expect(error).toBeNull();
		expect(sent).toHaveLength(1);
	});

	test("an order on a contract listed since is cancelled", async () => {
		const { error, sent } = await onMarkets(
			Action.CancelOrder,
			[MARKETS[1]],
			{ orderId: "order-1" },
			listing([instrument()]),
		);
		expect(error).toBeNull();
		expect(sent.map((request) => request.path)).toEqual(["private/cancel"]);
	});

	test("a venue that is not enabled refuses the form", async () => {
		const { broker, calls } = createOfflineExchange("binance");
		const context = createActionContext(Action.CreateOrder, broker, {
			payload: ORDER,
			symbol: "BTC/USDT",
			policy: policyOf(["*"]),
		});
		await handleOrders(context.ctx);
		expect(context.getError()?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(calls.createOrder).toHaveLength(0);
	});
});

describe("contract order outcomes", () => {
	const venueError =
		(code: number | string, message: string): Reply =>
		() => ({ error: { code, message } });

	test.each([
		[11000, "Insufficient funds"],
		[11008, "Post-only reject"],
		[11009, "Zero liquidity"],
		[11023, "Max fee order param is too low"],
		[14031, "Unauthorized key scope"],
	])("reports rejection %p", async (code, message) => {
		const { error, orders } = await act(Action.CreateOrder, {
			reply: venueError(code, message),
		});
		expect(error?.code).toBe(grpc.status.FAILED_PRECONDITION);
		expect(error?.message).toBe(`order_rejected: ${code} ${message}`);
		expect(orders).toHaveLength(1);
	});

	const unknown: [string, Reply][] = [
		["9000", venueError(9000, "Order confirmation timeout")],
		["9001", venueError(9001, "Engine confirmation timeout")],
		["-32603", venueError(-32603, "Internal error")],
		["used nonce", venueError(11017, "Non unique nonce")],
		["self-crossing", venueError(11007, "Self-crossing disallowed")],
		["unlisted code", venueError(99999, "Something new")],
		["rate limit", venueError(-32000, "Rate limit exceeded")],
		[
			"connection lost",
			() => {
				throw new TypeError("fetch failed");
			},
		],
		["bad gateway", () => new Response("bad gateway", { status: 502 })],
		["not JSON", () => new Response("<html>", { status: 200 })],
		["no order", () => ({ result: {} })],
		[
			"another order",
			() => ({ result: { order: rawOrder({ label: "other" }) } }),
		],
	];
	test.each(
		unknown,
	)("reports unknown and sends once: %s", async (_name, reply) => {
		const { error, orders } = await act(Action.CreateOrder, { reply });
		expect(error?.code).toBe(grpc.status.UNKNOWN);
		expect(error?.message).toStartWith("order_outcome_unknown");
		expect(error?.message).toContain("client-1");
		expect(orders).toHaveLength(1);
	});
});

describe("contract order results", () => {
	const resultOf = async (overrides: Record<string, unknown>) =>
		(
			await act(Action.CreateOrder, {
				reply: () => ({ result: { order: rawOrder(overrides) } }),
			})
		).result;

	test("a fill reports its own price and fee", async () => {
		expect(await resultOf({})).toEqual({
			id: "order-1",
			orderId: "order-1",
			clientOrderId: "client-1",
			symbol: OPTION,
			side: "buy",
			type: "limit",
			timeInForce: "IOC",
			status: "closed",
			venueStatus: "filled",
			amount: "0.2",
			price: "12.5",
			filled: "0.2",
			average: "12.1",
			cost: "2.42",
			fee: { cost: "0.03", currency: "USDC" },
			timestamp: 1767225600000,
			lastUpdateTimestamp: 1767225600100,
		});
	});

	test("no fill has no cost", async () => {
		const result = await resultOf({
			order_status: "cancelled",
			filled_amount: "0",
			average_price: "0",
			order_fee: "0",
		});
		expect(result).toMatchObject({ status: "canceled", filled: "0" });
		expect(result).not.toHaveProperty("cost");
		expect(result).not.toHaveProperty("average");
	});

	test("an expired order keeps its partial fill", async () => {
		expect(
			await resultOf({ order_status: "expired", filled_amount: "0.1" }),
		).toMatchObject({ status: "expired", filled: "0.1", cost: "1.21" });
	});

	test("leaves out what the venue did not report", async () => {
		const result = await resultOf({
			order_fee: undefined,
			average_price: undefined,
			filled_amount: undefined,
		});
		for (const field of ["fee", "average", "cost", "filled"]) {
			expect(result).not.toHaveProperty(field);
		}
	});

	test("cancel uses the same result", async () => {
		const { result, sent } = await act(Action.CancelOrder, {
			payload: { orderId: "order-1" },
			reply: () => ({ result: rawOrder({ order_status: "cancelled" }) }),
		});
		expect(sent.map((request) => request.path)).toEqual(["private/cancel"]);
		expect(result).toMatchObject({ status: "canceled", cost: "2.42" });
	});

	test.each([
		["no order", {}],
		["another order", rawOrder({ order_id: "order-2" })],
	])("a cancel reply with %s is unknown", async (_name, reply) => {
		const { error } = await act(Action.CancelOrder, {
			payload: { orderId: "order-1" },
			reply: () => ({ result: reply }),
		});
		expect(error?.code).toBe(grpc.status.UNKNOWN);
		expect(error?.message).toStartWith("order_outcome_unknown");
	});

	test("cancel refuses extra fields", async () => {
		const { error, sent } = await act(Action.CancelOrder, {
			payload: { orderId: "order-1", params: '{"label":"x"}' },
		});
		expect(error?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(sent).toHaveLength(0);
	});
});

describe("contract order validation", () => {
	test("returns the normalized terms and places nothing", async () => {
		const { result, sent } = await validate({ ...ORDER, reduceOnly: "true" });
		expect(result).toMatchObject({
			schemaVersion: "cex-broker-action-validation/v1",
			exchange: "derive",
			valid: true,
			normalized: {
				symbol: OPTION,
				contractType: "option",
				side: "buy",
				amount: "0.2",
				price: "12.5",
				maxFee: "1.5",
				maxFeeUnit: "USDC per ETH",
				timeInForce: "IOC",
				reduceOnly: true,
				clientOrderId: "client-1",
				subaccountId: 7,
			},
		});
		expect(sent).toHaveLength(0);
	});

	test("lists every refusal", async () => {
		const { result } = await validate(
			{ ...ORDER, amountBase: "0.205", price: "12.55" },
			{ policy: policyOf(["BINANCE:*"]) },
		);
		expect(
			result.reasons.map((reason: { code: string }) => reason.code),
		).toEqual([
			"policy_denied",
			"market_limit_violated",
			"market_limit_violated",
		]);
	});
});

describe("contract order lookup", () => {
	const SINCE = "1767225000000";
	const lookup = (
		open: unknown[],
		pages: unknown[][],
		payload: Record<string, string> = {
			clientOrderId: "client-1",
			since: SINCE,
		},
		symbol = OPTION,
	) =>
		act(Action.GetOrderDetails, {
			payload,
			symbol,
			reply: ({ path, body }) =>
				path === "private/get_open_orders"
					? { result: { orders: open } }
					: {
							result: {
								orders: pages[Number(body.page) - 1] ?? [],
								pagination: { num_pages: pages.length, count: 0 },
							},
						},
		});

	test.each([
		["open", [rawOrder({ order_status: "open" })], [[]], "open"],
		["filled", [], [[rawOrder()]], "closed"],
		[
			"cancelled",
			[],
			[[], [rawOrder({ order_status: "cancelled" })]],
			"canceled",
		],
		["expired", [], [[rawOrder({ order_status: "expired" })]], "expired"],
	])("finds an order that is %s", async (_name, open, pages, status) => {
		const { result, sent } = await lookup(open, pages as unknown[][]);
		expect(result).toMatchObject({ orderId: "order-1", status });
		expect(sent[0]?.path).toBe("private/get_open_orders");
		expect(Number(sent[1]?.body.to_timestamp)).toBeGreaterThan(Date.now());
		expect(sent[1]?.body).toMatchObject({
			subaccount_id: 7,
			from_timestamp: Number(SINCE),
			page: 1,
		});
	});

	test("an order that completes between the reads is one order", async () => {
		const { result } = await lookup(
			[rawOrder({ order_status: "open", filled_amount: "0" })],
			[[rawOrder()]],
		);
		expect(result).toMatchObject({ status: "closed", filled: "0.2" });
	});

	test("an order repeated across pages is one order", async () => {
		const { result } = await lookup([], [[rawOrder()], [rawOrder()]]);
		expect(result).toMatchObject({ orderId: "order-1" });
	});

	test("several orders are ambiguous", async () => {
		const { error } = await lookup(
			[rawOrder()],
			[[rawOrder({ order_id: "order-2" })]],
		);
		expect(error?.code).toBe(grpc.status.FAILED_PRECONDITION);
		expect(error?.message).toStartWith("client_order_id_ambiguous");
	});

	test("matches the id exactly", async () => {
		const { error } = await lookup(
			[rawOrder({ label: "client-10" }), rawOrder({ label: "CLIENT-1" })],
			[[]],
		);
		expect(error?.code).toBe(grpc.status.NOT_FOUND);
		expect(error?.message).toStartWith("order_not_observed");
	});

	test("a window that is too long is incomplete, even with a match", async () => {
		const { error, sent } = await lookup(
			[rawOrder()],
			Array.from({ length: 21 }, () => []),
		);
		expect(error?.code).toBe(grpc.status.FAILED_PRECONDITION);
		expect(error?.message).toStartWith("order_lookup_incomplete");
		expect(sent).toHaveLength(21);
	});

	test("a malformed page is incomplete", async () => {
		const { error } = await act(Action.GetOrderDetails, {
			payload: { clientOrderId: "client-1", since: SINCE },
			reply: () => ({ result: { orders: [] } }),
		});
		expect(error?.message).toStartWith("order_lookup_incomplete");
	});

	test.each([
		["no start time", { clientOrderId: "client-1" }],
		["seconds", { clientOrderId: "client-1", since: "1767225000" }],
		["future", { clientOrderId: "client-1", since: "9999999999999" }],
		["both ids", { clientOrderId: "client-1", orderId: "o", since: SINCE }],
		["neither id", { since: SINCE }],
		["extra params", { orderId: "o", params: '{"x":1}' }],
	])("refuses %s", async (_name, payload) => {
		const { error, sent } = await act(Action.GetOrderDetails, {
			payload: payload as Record<string, string>,
		});
		expect(error?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(sent).toHaveLength(0);
	});

	test("finds an order of an expired contract by order id", async () => {
		const symbol = "ETH/USDC:USDC-250131-2.5-C";
		const { result, sent } = await act(Action.GetOrderDetails, {
			payload: { orderId: "order-1" },
			symbol,
			reply: () => ({
				result: rawOrder({ instrument_name: "ETH-20250131-2_5-C" }),
			}),
		});
		expect(result).toMatchObject({ symbol, orderId: "order-1" });
		expect(sent.map((request) => request.path)).toEqual(["private/get_order"]);
	});

	test("refuses an order of another contract", async () => {
		const { error } = await act(Action.GetOrderDetails, {
			payload: { orderId: "order-1" },
			symbol: PERP,
			reply: () => ({ result: rawOrder() }),
		});
		expect(error?.message).toStartWith("order_symbol_mismatch");
	});

	test("an absent order is not found", async () => {
		const { error } = await act(Action.GetOrderDetails, {
			payload: { orderId: "order-1" },
			reply: () => ({ error: { code: 11006, message: "Does not exist" } }),
		});
		expect(error?.code).toBe(grpc.status.NOT_FOUND);
	});
});
