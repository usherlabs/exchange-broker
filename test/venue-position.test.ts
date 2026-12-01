import { describe, expect, test } from "bun:test";
import ccxt from "ccxt";
import { createPublicBroker } from "../src/helpers/broker";

const SYMBOL = "ETH/USDT:USDT";
const reported = () => ({
	symbol: SYMBOL,
	side: "long",
	marginMode: "isolated",
	contracts: 1,
	contractSize: 1,
	entryPrice: 100,
	markPrice: 110,
	leverage: 10,
	initialMargin: 10,
	maintenanceMargin: 1,
	liquidationPrice: undefined,
	notional: undefined,
	unrealizedPnl: undefined,
	info: { venue: true },
});

describe("venue position fields", () => {
	test("CCXT estimates missing fields", () => {
		// The wrapper exists for this behavior; revisit it if this changes.
		const position = new ccxt.binance().safePosition(reported());
		expect(position.liquidationPrice).toBe(91);
		expect(position.unrealizedPnl).toBe(10);
	});

	test.each([
		"binance",
		"mexc",
		"okx",
		"bybit",
		"hyperliquid",
	])("%s reports only what the venue sent", (cex) => {
		const exchange = createPublicBroker(cex);
		if (!exchange) throw new Error("exchange unavailable");
		const position = exchange.safePosition(reported());
		expect(JSON.parse(JSON.stringify(position))).toEqual(
			JSON.parse(JSON.stringify(reported())),
		);
	});

	test("keeps the percentage of reported inputs", () => {
		const position = createPublicBroker("binance")?.safePosition({
			...reported(),
			unrealizedPnl: 5,
		});
		expect(position?.percentage).toBe(50);
		expect(position?.unrealizedPnl).toBe(5);
	});

	test("drops a percentage of an estimated input", () => {
		const position = createPublicBroker("binance")?.safePosition(reported());
		expect(position?.percentage).toBeUndefined();
	});

	test("takes a contract size from the market only", () => {
		const exchange = createPublicBroker("okx");
		if (!exchange) throw new Error("exchange unavailable");
		const unsized = () => ({
			...reported(),
			contractSize: undefined,
			notional: 220,
		});
		expect(exchange.safePosition(unsized()).contractSize).toBeUndefined();
		exchange.markets = {
			[SYMBOL]: { symbol: SYMBOL, contractSize: 0.1 },
		} as unknown as typeof exchange.markets;
		expect(exchange.safePosition(unsized()).contractSize).toBe(0.1);
	});
});
