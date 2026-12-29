import { afterEach, describe, expect, test } from "bun:test";
import type { Exchange } from "ccxt";
import { createBroker } from "../src/helpers/broker";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

function createMexc(): Exchange {
	const exchange = createBroker("mexc", { apiKey: "k", apiSecret: "s" });
	if (!exchange) throw new Error("mexc broker was not created");
	(exchange as unknown as Record<string, unknown>).loadMarkets =
		async () => ({});
	return exchange;
}

/** Answers every platform fetch with the body and records the requests. */
function stubFetch(body: unknown) {
	const sent: { url: string; init: RequestInit }[] = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		sent.push({ url, init });
		return Response.json(body);
	}) as unknown as typeof fetch;
	return sent;
}

describe("exchange REST transport", () => {
	test("a new broker sends its first request with the platform fetch and refuses redirects", async () => {
		const sent = stubFetch({ serverTime: 1700000000000 });

		expect(await createMexc().fetchTime()).toBe(1700000000000);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.url).toBe("https://api.mexc.com/api/v3/time");
		expect(sent[0]?.init.method).toBe("GET");
		expect(sent[0]?.init.redirect).toBe("error");
	});

	test("an authenticated request keeps its headers", async () => {
		const sent = stubFetch({
			balances: [{ asset: "USDC", free: "12.5", locked: "0.5" }],
		});

		const balance = await createMexc().fetchBalance();

		expect(balance.USDC).toEqual({ free: 12.5, used: 0.5, total: 13 });
		expect(sent).toHaveLength(1);
		expect(sent[0]?.url).toStartWith("https://api.mexc.com/api/v3/account?");
		expect(sent[0]?.init.redirect).toBe("error");
		expect(
			(sent[0]?.init.headers as Record<string, string>)["X-MEXC-APIKEY"],
		).toBe("k");
	});
});
