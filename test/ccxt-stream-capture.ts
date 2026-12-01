import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Exchange } from "ccxt";
import { createBroker } from "../src/helpers/broker";

/**
 * Records what the broker's CCXT streams send, and what they make of constructed
 * frames, against a loopback WebSocket server. No venue is contacted. Frames are
 * constructed, so this compares CCXT versions; it is not venue evidence.
 */

const VENUES = ["binance", "mexc", "okx", "bybit", "hyperliquid"] as const;
type Venue = (typeof VENUES)[number];
type Frame = Record<string, unknown>;

export type StreamCase = {
	outcome: string;
	path: string[];
	sent: unknown[];
	rest: string[];
	result?: unknown;
};
export type StreamCapture = Record<string, StreamCase>;

const T = Date.UTC(2026, 0, 1);
const WAIT_MS = 1_000;
const OWNER = "0x00000000000000000000000000000000000000b2";

async function mexcFrame(frame: Frame): Promise<Uint8Array> {
	const dir = dirname(fileURLToPath(import.meta.resolve("ccxt")));
	const compiled = await import(join(dir, "src/protobuf/mexc/compiled.cjs"));
	const wrapper = (compiled.default ?? compiled).PushDataV3ApiWrapper;
	return wrapper.encode(wrapper.fromObject(frame)).finish();
}

/** Frames the server pushes after it receives `sent`. */
async function replies(
	venue: Venue,
	sent: unknown,
): Promise<(string | Uint8Array)[]> {
	const text = typeof sent === "string" ? sent : JSON.stringify(sent);
	const out: (Frame | Uint8Array)[] = [];
	const message = (typeof sent === "object" ? sent : {}) as Frame;
	if (venue === "binance") {
		out.push({ result: null, id: message.id });
		if (message.method === "SUBSCRIBE") {
			if (text.includes("@depth")) {
				out.push({
					e: "depthUpdate",
					E: T,
					s: "ETHUSDT",
					U: 101,
					u: 102,
					b: [
						["2500.00", "2"],
						["2498.00", "0"],
					],
					a: [["2502.00", "3"]],
				});
				out.push({
					e: "depthUpdate",
					E: T,
					s: "ETHUSDT",
					U: 103,
					u: 104,
					b: [["2499.00", "5"]],
					a: [],
				});
			}
			if (text.includes("miniTicker"))
				out.push({
					e: "24hrMiniTicker",
					E: T,
					s: "ETHUSDT",
					c: "2501",
					o: "2490",
					h: "2510",
					l: "2480",
					v: "10",
					q: "25000",
				});
			if (text.includes("@ticker"))
				out.push({
					e: "24hrTicker",
					E: T,
					s: "ETHUSDT",
					p: "1",
					P: "0.1",
					w: "2500",
					x: "2499",
					c: "2501",
					Q: "1",
					b: "2500",
					B: "1",
					a: "2502",
					A: "2",
					o: "2490",
					h: "2510",
					l: "2480",
					v: "10",
					q: "25000",
					O: T,
					C: T,
					F: 1,
					L: 2,
					n: 2,
				});
			if (text.includes("trade"))
				out.push({
					e: "trade",
					E: T,
					s: "ETHUSDT",
					t: 7,
					p: "2501.5",
					q: "0.4",
					T,
					m: true,
					M: true,
				});
			if (text.includes("aggTrade"))
				out.push({
					e: "aggTrade",
					E: T,
					s: "ETHUSDT",
					a: 7,
					p: "2501.5",
					q: "0.4",
					f: 1,
					l: 1,
					T,
					m: true,
					M: true,
				});
			if (text.includes("kline"))
				out.push({
					e: "kline",
					E: T,
					s: "ETHUSDT",
					k: {
						t: T,
						T,
						s: "ETHUSDT",
						i: "1m",
						f: 1,
						L: 2,
						o: "1",
						c: "2",
						h: "3",
						l: "0.5",
						v: "10",
						n: 2,
						x: false,
						q: "20",
						V: "5",
						Q: "10",
					},
				});
		}
	}
	if (venue === "mexc" && message.method === "SUBSCRIPTION") {
		const channel = String((message.params as string[])[0]);
		out.push({ id: message.id, code: 0, msg: channel });
		const base = { channel, symbol: "ETHUSDT", sendTime: String(T) };
		if (channel.includes("private.orders"))
			out.push(
				await mexcFrame({
					...base,
					privateOrders: {
						id: "1",
						clientId: "c1",
						price: "2500",
						quantity: "1",
						amount: "2500",
						avgPrice: "0",
						orderType: 1,
						tradeType: 1,
						isMaker: false,
						remainAmount: "2500",
						remainQuantity: "1",
						cumulativeQuantity: "0",
						cumulativeAmount: "0",
						status: 1,
						createTime: String(T),
					},
				}),
			);
		if (channel.includes("private.account"))
			out.push(
				await mexcFrame({
					...base,
					privateAccount: {
						vcoinName: "USDT",
						coinId: "u",
						balanceAmount: "90",
						balanceAmountChange: "-10",
						frozenAmount: "10",
						frozenAmountChange: "10",
						type: "ENTRUST_PLACE",
						time: String(T),
					},
				}),
			);
		if (channel.includes("depth")) {
			// CCXT buffers 25 frames before it asks for the snapshot.
			for (let i = 0; i < 40; i++) {
				const version = String(101 + i);
				out.push(
					await mexcFrame({
						...base,
						publicAggreDepths: {
							bids: [{ price: "2500.00", quantity: String(1 + i) }],
							asks: [{ price: "2502.00", quantity: "3" }],
							eventType: "spot",
							fromVersion: version,
							toVersion: version,
						},
					}),
				);
			}
		}
		if (channel.includes("bookTicker"))
			out.push(
				await mexcFrame({
					...base,
					publicAggreBookTicker: {
						bidPrice: "2500",
						bidQuantity: "1",
						askPrice: "2502",
						askQuantity: "2",
					},
				}),
			);
		if (channel.includes("deals"))
			out.push(
				await mexcFrame({
					...base,
					publicAggreDeals: {
						deals: [
							{
								price: "2501.5",
								quantity: "0.4",
								tradeType: 1,
								time: String(T),
							},
						],
						eventType: "spot",
					},
				}),
			);
		if (channel.includes("kline"))
			out.push(
				await mexcFrame({
					...base,
					publicSpotKline: {
						interval: "Min1",
						windowStart: String(T / 1000),
						openingPrice: "1",
						closingPrice: "2",
						highestPrice: "3",
						lowestPrice: "0.5",
						volume: "10",
						amount: "20",
						windowEnd: String(T / 1000 + 60),
					},
				}),
			);
	}
	if (venue === "okx") {
		if (message.op === "unsubscribe")
			for (const arg of message.args as Frame[])
				out.push({ event: "unsubscribe", arg, connId: "c" });
		if (message.op === "login")
			out.push({ event: "login", code: "0", msg: "" });
		for (const arg of message.op === "subscribe"
			? (message.args as Frame[])
			: []) {
			out.push({ event: "subscribe", arg });
			const channel = String(arg.channel);
			const push = (data: Frame | unknown[], extra: Frame = {}) =>
				out.push({ arg, ...extra, data: [data] });
			if (channel.startsWith("books"))
				push(
					{
						asks: [["2502", "3", "0", "1"]],
						bids: [["2500", "2", "0", "1"]],
						ts: String(T),
						seqId: 10,
						prevSeqId: -1,
					},
					{ action: "snapshot" },
				);
			if (channel === "tickers")
				push({
					instType: "SPOT",
					instId: "ETH-USDT",
					last: "2501",
					lastSz: "1",
					askPx: "2502",
					askSz: "2",
					bidPx: "2500",
					bidSz: "1",
					open24h: "2490",
					high24h: "2510",
					low24h: "2480",
					volCcy24h: "25000",
					vol24h: "10",
					ts: String(T),
				});
			if (channel.startsWith("trades"))
				push({
					instId: "ETH-USDT",
					tradeId: "7",
					px: "2501.5",
					sz: "0.4",
					side: "buy",
					ts: String(T),
				});
			if (channel === "account")
				push({
					uTime: String(T),
					totalEq: "100",
					details: [
						{
							ccy: "USDT",
							cashBal: "100",
							availBal: "90",
							availEq: "90",
							eq: "100",
							frozenBal: "10",
							ordFrozen: "10",
							uTime: String(T),
						},
					],
				});
			if (channel === "orders")
				push({
					instType: "SPOT",
					instId: "ETH-USDT",
					ordId: "1",
					clOrdId: "c1",
					px: "2500",
					sz: "1",
					ordType: "limit",
					side: "buy",
					state: "live",
					accFillSz: "0",
					avgPx: "",
					fee: "0",
					feeCcy: "ETH",
					cTime: String(T),
					uTime: String(T),
				});
			if (channel.startsWith("candle"))
				push([String(T), "1", "3", "0.5", "2", "10", "20", "20", "0"]);
		}
	}
	if (venue === "bybit") {
		if (message.op === "unsubscribe")
			out.push({
				success: true,
				ret_msg: "",
				op: "unsubscribe",
				req_id: message.req_id,
				conn_id: "c",
			});
		if (message.op === "auth")
			out.push({ success: true, ret_msg: "", op: "auth", conn_id: "c" });
		for (const topic of message.op === "subscribe"
			? (message.args as string[])
			: []) {
			out.push({ success: true, ret_msg: "", op: "subscribe", conn_id: "c" });
			const base = { topic, ts: T, type: "snapshot" };
			if (topic === "order")
				out.push({
					id: "m",
					topic,
					creationTime: T,
					data: [
						{
							category: "spot",
							symbol: "ETHUSDT",
							orderId: "1",
							orderLinkId: "c1",
							side: "Buy",
							orderStatus: "New",
							orderType: "Limit",
							price: "2500",
							qty: "1",
							leavesQty: "1",
							cumExecQty: "0",
							cumExecValue: "0",
							cumExecFee: "0",
							avgPrice: "",
							timeInForce: "GTC",
							createdTime: String(T),
							updatedTime: String(T),
						},
					],
				});
			if (topic === "wallet")
				out.push({
					id: "m",
					topic,
					creationTime: T,
					data: [
						{
							accountType: "UNIFIED",
							totalEquity: "100",
							coin: [
								{
									coin: "USDT",
									equity: "100",
									walletBalance: "100",
									locked: "10",
									free: "90",
									availableToWithdraw: "90",
								},
							],
						},
					],
				});
			if (topic.startsWith("orderbook")) {
				out.push({
					...base,
					data: {
						s: "ETHUSDT",
						b: [["2500", "2"]],
						a: [["2502", "3"]],
						u: 10,
						seq: 10,
					},
				});
				out.push({
					...base,
					type: "delta",
					data: { s: "ETHUSDT", b: [["2499", "5"]], a: [], u: 11, seq: 11 },
				});
			}
			if (topic.startsWith("tickers"))
				out.push({
					...base,
					data: {
						symbol: "ETHUSDT",
						lastPrice: "2501",
						highPrice24h: "2510",
						lowPrice24h: "2480",
						prevPrice24h: "2490",
						volume24h: "10",
						turnover24h: "25000",
						price24hPcnt: "0.01",
					},
				});
			if (topic.startsWith("publicTrade"))
				out.push({
					...base,
					data: [
						{
							T,
							s: "ETHUSDT",
							S: "Buy",
							v: "0.4",
							p: "2501.5",
							i: "7",
							BT: false,
						},
					],
				});
			if (topic.startsWith("kline"))
				out.push({
					...base,
					data: [
						{
							start: T,
							end: T,
							interval: "1",
							open: "1",
							close: "2",
							high: "3",
							low: "0.5",
							volume: "10",
							turnover: "20",
							confirm: false,
							timestamp: T,
						},
					],
				});
		}
	}
	if (venue === "hyperliquid" && message.method === "unsubscribe")
		out.push({ channel: "subscriptionResponse", data: message });
	if (venue === "hyperliquid" && message.method === "subscribe") {
		const sub = message.subscription as Frame;
		out.push({ channel: "subscriptionResponse", data: message });
		if (sub.type === "l2Book")
			out.push({
				channel: "l2Book",
				data: {
					coin: sub.coin,
					time: T,
					levels: [
						[{ px: "2500", sz: "2", n: 1 }],
						[{ px: "2502", sz: "3", n: 1 }],
					],
				},
			});
		if (sub.type === "trades")
			out.push({
				channel: "trades",
				data: [
					{
						coin: sub.coin,
						side: "B",
						px: "2501.5",
						sz: "0.4",
						time: T,
						hash: "0x1",
						tid: 7,
						users: [OWNER, OWNER],
					},
				],
			});
		if (sub.type === "candle")
			out.push({
				channel: "candle",
				data: {
					t: T,
					T,
					s: sub.coin,
					i: "1m",
					o: "1",
					c: "2",
					h: "3",
					l: "0.5",
					v: "10",
					n: 2,
				},
			});
		if (sub.type === "activeAssetCtx")
			out.push({
				channel: "activeAssetCtx",
				data: {
					coin: sub.coin,
					ctx: {
						dayNtlVlm: "25000",
						prevDayPx: "2490",
						markPx: "2501",
						midPx: "2501",
						funding: "0.0001",
						openInterest: "5",
						oraclePx: "2501",
					},
				},
			});
		if (sub.type === "orderUpdates")
			out.push({
				channel: "orderUpdates",
				data: [
					{
						order: {
							coin: "ETH",
							side: "B",
							limitPx: "2500",
							sz: "1",
							oid: 1,
							timestamp: T,
							origSz: "1",
							cloid: null,
						},
						status: "open",
						statusTimestamp: T,
					},
				],
			});
		if (sub.type === "clearinghouseState")
			out.push({
				channel: "clearinghouseState",
				data: {
					user: OWNER,
					clearinghouseState: {
						marginSummary: {
							accountValue: "100",
							totalMarginUsed: "10",
							totalNtlPos: "0",
							totalRawUsd: "100",
						},
						crossMarginSummary: { accountValue: "100", totalMarginUsed: "10" },
						withdrawable: "90",
						assetPositions: [],
						time: T,
					},
				},
			});
		if (sub.type === "allMids")
			out.push({ channel: "allMids", data: { mids: { ETH: "2501" } } });
	}
	return out.map((frame) =>
		frame instanceof Uint8Array ? frame : JSON.stringify(frame),
	);
}

function restReply(venue: Venue, url: string): unknown {
	const depth = {
		lastUpdateId: 100,
		bids: [
			["2499.50", "1"],
			["2498.00", "4"],
		],
		asks: [["2503.00", "1"]],
	};
	if (venue === "binance" || venue === "mexc") {
		if (url.includes("depth")) return depth;
		if (/userDataStream|listenKey/i.test(url))
			return { listenKey: "capture-listen-key" };
		return {};
	}
	if (venue === "okx") return { code: "0", msg: "", data: [] };
	if (venue === "bybit") return { retCode: 0, retMsg: "OK", result: {} };
	return {};
}

function market(venue: Venue) {
	const perp = venue === "hyperliquid";
	const id = perp ? "1" : venue === "okx" ? "ETH-USDT" : "ETHUSDT";
	const quote = perp ? "USDC" : "USDT";
	return {
		id,
		lowercaseId: id.toLowerCase(),
		symbol: perp ? "ETH/USDC:USDC" : "ETH/USDT",
		base: "ETH",
		quote,
		baseId: perp ? "1" : "ETH",
		baseName: "ETH",
		quoteId: quote,
		...(perp && { settle: "USDC", settleId: "USDC" }),
		type: perp ? "swap" : "spot",
		spot: !perp,
		swap: perp,
		future: false,
		option: false,
		margin: false,
		contract: perp,
		active: true,
		linear: perp ? true : undefined,
		inverse: perp ? false : undefined,
		subType: perp ? "linear" : undefined,
		precision: { amount: 0.0001, price: 0.01 },
		limits: {},
		info: { orderTypes: ["LIMIT", "MARKET"], szDecimals: "4", name: "ETH" },
	};
}

// biome-ignore lint/suspicious/noExplicitAny: CCXT's URL tree is untyped
function redirectUrls(node: any, port: number): any {
	if (typeof node === "string") {
		return node.replace(/^wss?:\/\//, `ws://127.0.0.1:${port}/`);
	}
	if (node === null || typeof node !== "object") return node;
	return Object.fromEntries(
		Object.entries(node).map(([key, value]) => [
			key,
			redirectUrls(value, port),
		]),
	);
}

type Watch = {
	name: string;
	run: (exchange: Exchange, symbol: string) => Promise<unknown>;
};
const call = (exchange: Exchange, method: string, ...args: unknown[]) => {
	const fn = (exchange as unknown as Record<string, unknown>)[method];
	if (typeof fn !== "function") throw new Error(`missing ${method}`);
	return (fn as (...a: unknown[]) => Promise<unknown>).apply(exchange, args);
};
const PUBLIC: Watch[] = [
	{ name: "orderbook", run: (e, s) => call(e, "watchOrderBook", s) },
	{ name: "orderbook.limit", run: (e, s) => call(e, "watchOrderBook", s, 50) },
	{
		name: "orderbook.unwatch",
		run: async (e, s) => {
			await call(e, "watchOrderBook", s);
			return call(e, "unWatchOrderBook", s);
		},
	},
	{ name: "ticker", run: (e, s) => call(e, "watchTicker", s) },
	{
		name: "ticker.unwatch",
		run: async (e, s) => {
			await call(e, "watchTicker", s);
			return call(e, "unWatchTicker", s);
		},
	},
	{ name: "trades", run: (e, s) => call(e, "watchTrades", s) },
	{
		name: "trades.unwatch",
		run: async (e, s) => {
			await call(e, "watchTrades", s);
			return call(e, "unWatchTrades", s);
		},
	},
	{ name: "ohlcv", run: (e, s) => call(e, "watchOHLCV", s, "1m") },
	{
		name: "ohlcv.unwatch",
		run: async (e, s) => {
			await call(e, "watchOHLCV", s, "1m");
			return call(e, "unWatchOHLCV", s, "1m");
		},
	},
];
// Binance account streams use the broker's own client, not CCXT's.
const PRIVATE: Watch[] = [
	{ name: "balance", run: (e) => call(e, "watchBalance") },
	{ name: "orders", run: (e, s) => call(e, "watchOrders", s) },
];

async function captureWatch(venue: Venue, watch: Watch): Promise<StreamCase> {
	const path: string[] = [];
	const sent: unknown[] = [];
	const rest: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request, self) {
			const url = new URL(request.url);
			path.push(url.pathname + url.search);
			return self.upgrade(request)
				? undefined
				: new Response(null, { status: 400 });
		},
		websocket: {
			async message(socket, raw) {
				const text = String(raw);
				let frame: unknown = text;
				try {
					frame = JSON.parse(text);
				} catch {}
				sent.push(frame);
				for (const reply of await replies(venue, frame)) socket.send(reply);
			},
		},
	});
	const wallet = venue === "hyperliquid";
	const exchange = createBroker(venue, {
		apiKey: wallet ? OWNER : "capture-key",
		apiSecret: wallet ? `0x${"11".repeat(32)}` : "capture-secret",
	}) as Exchange;
	if (venue === "okx") exchange.password = "capture-passphrase";
	const own = exchange as unknown as Record<string, unknown>;
	// CCXT refuses plain ws:// URLs without a proxy agent; loopback needs none.
	own.getHttpAgentIfNeeded = () => undefined;
	for (const name of ["uuid", "uuid16", "uuid22"])
		own[name] = () => "0123456789abcdef";
	own.milliseconds = () => T;
	own.nonce = () => T;
	own.seconds = () => T / 1000;
	exchange.enableRateLimit = false;
	exchange.urls.api = redirectUrls(exchange.urls.api, server.port as number);
	exchange.fetchImplementation = async (
		url: string,
		init: { method: string },
	) => {
		rest.push(`${init.method} ${url}`);
		return Response.json(restReply(venue, String(url)));
	};
	exchange.setMarkets([market(venue)] as never);
	own.loadMarkets = async () => exchange.markets;
	const symbol = market(venue).symbol;
	let outcome = "ok";
	let result: unknown;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		result = await Promise.race([
			watch.run(exchange, symbol),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("timeout")), WAIT_MS);
			}),
		]);
		result = JSON.parse(JSON.stringify(result ?? null));
	} catch (error) {
		const message = (error as Error).message;
		outcome =
			message === "timeout"
				? "timeout"
				: `throw:${(error as Error).constructor.name}`;
	} finally {
		clearTimeout(timer);
		// Some unwatch calls resolve before their frame reaches the server.
		await Bun.sleep(200);
		await exchange.close().catch(() => {});
		server.stop(true);
	}
	// Pings depend on timing, not on the request.
	const stable = sent.filter(
		(frame) =>
			!/^"?ping|"op":"ping"|"method":"(ping|PING)"/.test(JSON.stringify(frame)),
	);
	return {
		outcome,
		path: [...new Set(path)],
		sent: stable,
		rest,
		...(result !== undefined && { result }),
	};
}

export async function captureStreams(): Promise<StreamCapture> {
	const capture: StreamCapture = {};
	for (const venue of VENUES) {
		const watches = venue === "binance" ? PUBLIC : [...PUBLIC, ...PRIVATE];
		for (const watch of watches)
			capture[`${venue}/${watch.name}`] = await captureWatch(venue, watch);
	}
	return capture;
}
