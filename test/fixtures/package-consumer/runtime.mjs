import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as grpc from "@grpc/grpc-js";
import * as loader from "@grpc/proto-loader";
import protobuf from "protobufjs";

// The verifier must scrub configuration before starting either consumer.
assert.deepEqual(Object.keys(process.env).filter(
	(key) => key.startsWith("CEX_BROKER_") || key.startsWith("OTEL_"),
), [], "Packed runtime must not inherit operator configuration");
const output = [];
const originalConsole = {};
for (const method of ["log", "info", "warn", "error", "debug"]) {
	originalConsole[method] = console[method];
	console[method] = (...args) => output.push(args.join(" "));
}
const { default: CEXBroker, Action, BatchResponseEnvelopeSchema, MAX_BATCH_REQUEST_BYTES } =
	await import("@fiet/exchange-broker");
const { default: descriptor } = await import("@fiet/exchange-broker/proto/node.descriptor");
const protoPath = fileURLToPath(import.meta.resolve("@fiet/exchange-broker/proto/node.proto"));
assert.deepEqual((await protobuf.load(protoPath)).toJSON(), descriptor);

const fakeKey = "fixture-not-a-real-api-key";
const fakeSecret = "fixture-not-a-real-api-secret";
// The broker must install its REST transport when it creates an exchange: on
// Node, ccxt otherwise loads its own undici client on the first request and never
// consults a transport assigned later.
const realVenue = new CEXBroker({ mexc: { apiKey: fakeKey, apiSecret: fakeSecret } }, {
	withdraw: { rule: [] }, deposit: {}, order: { rule: { markets: [], limits: [] } },
}).brokers.mexc.primary.exchange;
const platformFetch = globalThis.fetch;
const fetched = [];
globalThis.fetch = async (url) => { fetched.push(String(url)); return Response.json({ serverTime: 1 }); };
try {
	assert.equal(await realVenue.fetchTime(), 1);
} finally {
	globalThis.fetch = platformFetch;
}
assert.deepEqual(fetched, ["https://api.mexc.com/api/v3/time"], "first exchange request must use the broker transport");
// Markets are not needed for the balance request; keep the venue offline.
realVenue.markets = {};
const calls = [];
function exchange(account) {
	const markets = Object.fromEntries(["USDC", "USDT"].map((quote) => [
		`ARB/${quote}`, {
			id: `ARB${quote}`, symbol: `ARB/${quote}`, base: "ARB", quote,
			type: "spot", spot: true, active: true, precision: { price: 0.0001, amount: 0.01 },
			limits: { amount: { min: 0.1 }, price: {}, cost: { min: 1 } },
		},
	]));
	const venue = {
		id: "mexc", apiKey: fakeKey, secret: fakeSecret, precisionMode: 4,
		has: { fetchTradingFee: true }, markets,
		loadMarkets: async () => markets,
		market: (symbol) => markets[symbol],
		fetchTradingFee: async (symbol) => {
			calls.push(`${account}:fees:${symbol}`);
			return { symbol, maker: "0", taker: symbol === "ARB/USDC" ? "0" : "0.0005",
				info: { makerCommission: "0", apiKey: fakeKey, secret: fakeSecret } };
		},
		fetchCurrencies: async () => {
			calls.push(`${account}:currency`);
			return { USDC: { code: "USDC", networks: { BSC: {
				id: "BSC", network: "BSC", deposit: true, withdraw: true, fee: "0.25",
				limits: { withdraw: { min: "1", max: "50000" } },
			} } } };
		},
		fetchTicker: async (symbol) => {
			calls.push(`${account}:ticker:${symbol}`);
			if (symbol === "fail") throw new Error(`AuthenticationError: ${fakeKey} ${fakeSecret}`);
			return { symbol, last: 1 };
		},
	};
	return venue;
}
const broker = new CEXBroker({}, {
	withdraw: { rule: [] }, deposit: {}, order: { rule: { markets: [], limits: [] } },
});
// Existing runtime property only: no package export or production test seam.
const pool = { primary: { exchange: exchange("primary"), label: "primary" },
	secondaryBrokers: [
		{ exchange: exchange("secondary:1"), label: "secondary:1", index: 1 },
		{ exchange: realVenue, label: "secondary:2", index: 2 },
	] };
const brokers = broker.brokers;
const originalBind = grpc.Server.prototype.bindAsync;
let bound;
const ready = new Promise((resolve, reject) => {
	grpc.Server.prototype.bindAsync = function (_address, credentials, callback) {
		return originalBind.call(this, "127.0.0.1:0", credentials, (error, port) => {
			callback(error, port);
			if (error) reject(error); else { bound = port; resolve(); }
		});
	};
});
let client;
try {
	await broker.run();
	await ready;
	// Empty-account startup avoids enabling archive/user-stream services. Handlers retain this map.
	brokers.mexc = pool;
	grpc.Server.prototype.bindAsync = originalBind;
	const definition = loader.loadSync(protoPath, { enums: Number, longs: String, defaults: true });
	const service = grpc.loadPackageDefinition(definition).cex_broker.cex_service;
	client = new service(`127.0.0.1:${bound}`, grpc.credentials.createInsecure());
	const metadata = new grpc.Metadata();
	metadata.set("use-secondary-key", "1");
	const execute = (request) => new Promise((resolve, reject) => client.ExecuteAction(
		request, metadata, { deadline: Date.now() + 5000 }, (error, response) => error ? reject(error) : resolve(response),
	));
	const child = (id, action, symbol, payload = {}) => ({ id, action, symbol, payload });
	const request = (children) => ({ action: Action.Batch, cex: "mexc", payload: { requests: JSON.stringify(children) } });
	const evidence = await execute(request([
		child("fees-usdc", Action.FetchFees, "ARB/USDC"), child("fees-usdt", Action.FetchFees, "ARB/USDT"),
		child("rules", Action.FetchMarketRules, "ARB/USDC"), child("network", Action.FetchCurrency, "USDC", { network: "BSC" }),
	]));
	writeFileSync(process.argv[2], JSON.stringify(evidence));
	const envelope = BatchResponseEnvelopeSchema.parse(JSON.parse(evidence.result));
	const values = envelope.responses.map((entry) => { assert.equal(entry.error, null); return JSON.parse(entry.response.result); });
	assert.deepEqual(values.slice(0, 2).map((fee) => fee.takerBasisPoints), ["0", "5"]);
	assert.notEqual(values[0].sourceDigest, values[1].sourceDigest);
	for (const value of values) {
		assert.equal(value.accountSelector, "secondary:1");
		assert.equal(value.credentialSource, "configured_pool");
		assert.equal(value.effectiveFrom, undefined); assert.equal(value.effectiveUntil, undefined);
	}
	assert(calls.every((call) => call.startsWith("secondary:1:")));
	assert.equal(calls.filter((call) => call.includes(":fees:")).length, 2);
	const isolated = await execute(request([
		child("first", Action.FetchTicker, "plain"), child("failed", Action.FetchTicker, "fail"), child("plain", Action.FetchTicker, "plain"),
	]));
	const entries = BatchResponseEnvelopeSchema.parse(JSON.parse(isolated.result)).responses;
	assert.deepEqual(Object.keys(isolated), ["result"]);
	assert.equal(entries[0].error, null);
	assert(entries[1].error); assert.equal(entries[1].response, null);
	assert.equal(entries[2].error, null);
	assert.deepEqual(entries.map((entry) => entry.id), ["first", "failed", "plain"]);
	// An action on a real ccxt venue uses the broker transport too.
	const venueMetadata = new grpc.Metadata();
	venueMetadata.set("use-secondary-key", "2");
	const venueRequests = [];
	globalThis.fetch = async (url, init) => { venueRequests.push([String(url), init.redirect]); return Response.json({ balances: [] }); };
	try {
		await new Promise((resolve, reject) => client.ExecuteAction(
			{ action: Action.FetchBalances, cex: "mexc", payload: {} }, venueMetadata, { deadline: Date.now() + 5000 },
			(error, response) => error ? reject(error) : resolve(response),
		));
	} finally {
		globalThis.fetch = platformFetch;
	}
	assert.equal(venueRequests.length, 1);
	assert(venueRequests[0][0].startsWith("https://api.mexc.com/api/v3/account?"));
	assert.equal(venueRequests[0][1], "error");
	await execute(request(Array.from({ length: 32 }, (_, n) => child(String(n), Action.FetchTicker, "plain"))));
	const boundaryChild = child("boundary", Action.FetchTicker, "");
	const overhead = Buffer.byteLength(JSON.stringify([boundaryChild]));
	boundaryChild.symbol = "x".repeat(MAX_BATCH_REQUEST_BYTES - overhead);
	await execute(request([boundaryChild]));
	const beforeRejected = calls.length;
	for (const invalid of [
		request(Array.from({ length: 33 }, (_, n) => child(String(n), Action.FetchTicker, "plain"))),
		request([{ ...boundaryChild, symbol: `${boundaryChild.symbol}x` }]),
		request([child("nested", Action.Batch, "")]),
		request([child("generic", Action.Call, "", { functionName: "fetchMarkets" })]),
		request([child("write", Action.Withdraw, "USDC")]),
		request([child("duplicate", Action.FetchTicker, "plain"), child("duplicate", Action.FetchTicker, "plain")]),
	]) await assert.rejects(execute(invalid), { code: grpc.status.INVALID_ARGUMENT });
	assert.equal(calls.length, beforeRejected, "Invalid batches must not reach provider");
	const captured = JSON.stringify([evidence, isolated, output]);
	assert(!captured.includes(fakeKey) && !captured.includes(fakeSecret));
} finally {
	grpc.Server.prototype.bindAsync = originalBind;
	client?.close();
	await broker.stop();
	for (const [method, original] of Object.entries(originalConsole)) console[method] = original;
}
console.log("Packed loopback RPC: account/pair evidence, error isolation, bounds and redaction passed");
