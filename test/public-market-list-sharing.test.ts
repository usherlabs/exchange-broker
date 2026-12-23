import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import ccxt, { type Exchange } from "ccxt";
import { PublicMarketDataFeedSupervisor } from "../src/helpers/public-market-data-feed";

type MarketRow = Record<string, unknown>;

function spotMarket(symbol: string): MarketRow {
	const [base, quote] = symbol.split("/") as [string, string];
	return {
		id: `${base}${quote}`,
		lowercaseId: `${base}${quote}`.toLowerCase(),
		symbol,
		base,
		quote,
		baseId: base,
		quoteId: quote,
		type: "spot",
		spot: true,
		active: true,
		precision: {},
		limits: {},
		info: { wsname: symbol },
	};
}

/** Real CCXT clients with only the network calls replaced. */
function publicVenue(id: "binance" | "kraken", listed: string[]) {
	const venue = {
		listed,
		failure: undefined as Error | undefined,
		loads: 0,
		watching: [] as { client: Exchange; symbol: string }[],
		closed: [] as Exchange[],
	};
	const create = (): Exchange => {
		const client = new ccxt.pro[id]({});
		Object.assign(client, {
			fetchCurrencies: async () => ({}),
			fetchMarkets: async () => {
				venue.loads += 1;
				await Bun.sleep(5);
				if (venue.failure) throw venue.failure;
				return venue.listed.map(spotMarket);
			},
			watchMultiple: (_url: string, hashes: string[]) => {
				venue.watching.push({
					client,
					symbol: hashes[0]?.split(":").at(-1) ?? "",
				});
				return new Promise(() => {});
			},
			unWatchOrderBook: async () => {},
			close: async () => {
				venue.closed.push(client);
			},
		});
		return client;
	};
	const supervisor = new PublicMarketDataFeedSupervisor({
		brokers: {},
		createRequestBroker: () => null,
		createPublicBroker: create,
		retirementTimeoutMs: 20,
	});
	const subscribe = (symbol: string, depthLimit?: number) =>
		supervisor.subscribe({
			exchange: id,
			symbol,
			feed: "ORDERBOOK",
			depthLimit,
		});
	const failure = async (symbol: string): Promise<string> => {
		const subscription = await subscribe(symbol);
		try {
			await subscription[Symbol.asyncIterator]().next();
		} catch (error) {
			return (error as Error).message;
		}
		throw new Error(`${symbol} did not fail`);
	};
	return { venue, create, supervisor, subscribe, failure };
}

async function waitFor(condition: () => boolean) {
	const deadline = performance.now() + 1_000;
	while (!condition()) {
		if (performance.now() >= deadline) throw new Error("condition not reached");
		await Bun.sleep(1);
	}
}

describe("keyless public market lists", () => {
	afterEach(() => {
		setSystemTime();
	});

	for (const id of ["binance", "kraken"] as const) {
		test(`${id}: concurrent feeds load markets once and keep their own clients`, async () => {
			const { venue, subscribe } = publicVenue(id, ["BTC/USD", "ETH/USD"]);
			await Promise.all([
				subscribe("BTC/USD", 10),
				subscribe("BTC/USD", 100),
				subscribe("ETH/USD", 10),
			]);
			await waitFor(() => venue.watching.length === 3);

			expect(venue.loads).toBe(1);
			const clients = venue.watching.map(({ client }) => client);
			expect(new Set(clients).size).toBe(3);
			expect(new Set(clients.map(({ markets }) => markets)).size).toBe(1);
		});
	}

	test("an unlisted symbol fails with the CCXT error and leaves other feeds alone", async () => {
		const { venue, subscribe, failure } = publicVenue("binance", ["BTC/USD"]);
		await subscribe("BTC/USD");
		await waitFor(() => venue.watching.length === 1);

		expect(await failure("NOPE/USD")).toBe(
			"Failed to fetch orderbook: binance does not have market symbol NOPE/USD",
		);
		await waitFor(() => venue.closed.length === 1);
		expect(venue.closed).not.toContain(venue.watching[0]?.client);
		expect(venue.loads).toBe(1);
	});

	test("a failed load reaches its feeds and the next subscription loads again", async () => {
		const { venue, subscribe, failure } = publicVenue("binance", ["BTC/USD"]);
		venue.failure = new Error("venue down");
		expect(await Promise.all([failure("BTC/USD"), failure("ETH/USD")])).toEqual(
			[
				"Failed to fetch orderbook: venue down",
				"Failed to fetch orderbook: venue down",
			],
		);
		expect(venue.loads).toBe(1);

		venue.failure = undefined;
		await subscribe("BTC/USD");
		await waitFor(() => venue.watching.length === 1);
		expect(venue.loads).toBe(2);
	});

	test("an old list is read again, and replaced only when the listings changed", async () => {
		const { venue, subscribe, failure } = publicVenue("binance", ["BTC/USD"]);
		const start = Date.now();
		await subscribe("BTC/USD", 1);
		await waitFor(() => venue.watching.length === 1);

		setSystemTime(start + 6 * 60_000);
		await failure("NEW/USD");
		await subscribe("BTC/USD", 2);
		await waitFor(() => venue.watching.length === 2);
		expect(venue.loads).toBe(2);
		expect(venue.watching[1]?.client.markets).toBe(
			venue.watching[0]?.client.markets as Exchange["markets"],
		);

		venue.listed = ["BTC/USD", "NEW/USD"];
		setSystemTime(start + 12 * 60_000);
		await subscribe("NEW/USD");
		await waitFor(() => venue.watching.length === 3);
		expect(venue.loads).toBe(3);
	});

	test("a failed refresh keeps the list already loaded", async () => {
		const { venue, subscribe } = publicVenue("binance", ["BTC/USD"]);
		const start = Date.now();
		await subscribe("BTC/USD", 1);
		await waitFor(() => venue.watching.length === 1);

		venue.failure = new Error("venue down");
		setSystemTime(start + 6 * 60_000);
		await subscribe("BTC/USD", 2);
		await waitFor(() => venue.watching.length === 2);
		expect(venue.loads).toBe(2);
	});

	test("request-credential clients load their own markets", async () => {
		const { venue, create } = publicVenue("binance", ["BTC/USD"]);
		const supervisor = new PublicMarketDataFeedSupervisor({
			brokers: {},
			createRequestBroker: create,
			createPublicBroker: () => null,
		});
		for (const depthLimit of [1, 2]) {
			await supervisor.subscribe({
				exchange: "binance",
				symbol: "BTC/USD",
				feed: "ORDERBOOK",
				depthLimit,
			});
		}
		await waitFor(() => venue.watching.length === 2);
		expect(venue.loads).toBe(2);
	});
});
