import { spyOn } from "bun:test";
import ccxt, { type Exchange } from "ccxt";
import { dispatchExecuteAction } from "../src/handlers/execute-action/registry";
import { normalizeBrokerNetworkId } from "../src/helpers";
import { createBroker } from "../src/helpers/broker";
import { Action } from "../src/helpers/constants";
import type { PolicyConfig } from "../src/types";
import circleFees from "./fixtures/hyperliquid-deposit/circle-fees.json";
import {
	createActionContext,
	WHITELISTED_ADDRESS,
} from "./order-bounds-fixtures";

/**
 * Records the requests the broker's own handlers send through real CCXT
 * classes. Nothing leaves the process: the REST transport is replaced, keys are
 * constants, and every reply is constructed here. Constructed replies prove
 * request parity between CCXT versions, never venue behavior.
 */

export const CAPTURE_TIME = Date.UTC(2026, 0, 1);

const VENUES = ["binance", "mexc", "okx", "bybit", "hyperliquid"] as const;
type Venue = (typeof VENUES)[number];
type Payload = Record<string, string>;
type Case = { name: string; run: (exchange: Exchange) => Promise<string> };

export type CapturedRequest = {
	method: string;
	url: string;
	headers: Record<string, string>;
	body?: string;
};
export type CapturedCase = { outcome: string; requests: CapturedRequest[] };
export type Capture = Record<string, CapturedCase>;

const OWNER = "0x00000000000000000000000000000000000000b2";
const PRIVATE_KEY = `0x${"11".repeat(32)}`;
const TX_HASH = `0x${"ab".repeat(32)}`;
const QUESTIONNAIRE = { isAddressOwner: 1, sendTo: 1, declaration: true };

const OPERATOR_NETWORKS = [
	"ETH",
	"ERC20",
	"BSC",
	"BEP20",
	"BNB",
	"ARB",
	"ARBITRUM",
	"ARBONE",
	"MATIC",
	"POLYGON",
	"OPTIMISM",
	"OP",
	"TRX",
	"TRC20",
	"SOL",
	"BASE",
	"AVAXC",
	"AVAX",
];

// Venue network ids for the currency listings, as each venue names them.
const VENUE_NETWORK_IDS: Record<Exclude<Venue, "hyperliquid">, string[]> = {
	binance: [
		"ETH",
		"BSC",
		"ARBITRUM",
		"MATIC",
		"OPTIMISM",
		"TRX",
		"SOL",
		"BASE",
		"AVAXC",
	],
	mexc: [
		"ETH",
		"BSC",
		"ARB",
		"MATIC",
		"OP",
		"TRX",
		"SOL",
		"BASE",
		"AVAX_CCHAIN",
	],
	okx: [
		"USDT-ERC20",
		"USDT-BSC",
		"USDT-Arbitrum One",
		"USDT-Polygon",
		"USDT-Optimism",
		"USDT-TRC20",
		"USDT-Solana",
		"USDT-Base",
		"USDT-Avalanche C-Chain",
	],
	bybit: ["ETH", "BSC", "ARBI", "MATIC", "OP", "TRX", "SOL", "BASE", "CAVAX"],
};

function currencyListing(venue: Venue): unknown {
	const ids = venue === "hyperliquid" ? [] : VENUE_NETWORK_IDS[venue];
	if (venue === "binance") {
		return [
			{
				coin: "USDT",
				name: "Tether",
				trading: true,
				depositAllEnable: true,
				withdrawAllEnable: true,
				isLegalMoney: false,
				networkList: ids.map((network) => ({
					network,
					coin: "USDT",
					name: network,
					isDefault: network === "ETH",
					depositEnable: true,
					withdrawEnable: true,
					withdrawFee: "1",
					withdrawMin: "10",
					withdrawMax: "1000000",
					depositDust: "0.01",
					withdrawIntegerMultiple: "0.000001",
					sameAddress: false,
				})),
			},
		];
	}
	if (venue === "mexc") {
		return [
			{
				coin: "USDT",
				name: "Tether",
				networkList: ids.map((netWork) => ({
					coin: "USDT",
					name: "Tether",
					network: netWork,
					netWork,
					depositEnable: true,
					withdrawEnable: true,
					withdrawFee: "1",
					withdrawMin: "10",
					withdrawMax: "1000000",
					withdrawIntegerMultiple: "6",
					minConfirm: 1,
					contract: "",
				})),
			},
		];
	}
	if (venue === "okx") {
		return {
			code: "0",
			msg: "",
			data: ids.map((chain) => ({
				ccy: "USDT",
				chain,
				name: "Tether",
				canDep: true,
				canWd: true,
				canInternal: true,
				minFee: "1",
				maxFee: "2",
				fee: "1",
				minWd: "10",
				maxWd: "1000000",
				wdTickSz: "6",
				mainNet: false,
				needTag: false,
				minDep: "1",
			})),
		};
	}
	return {
		retCode: 0,
		retMsg: "",
		result: {
			rows: [
				{
					name: "USDT",
					coin: "USDT",
					remainAmount: "1000000",
					chains: ids.map((chain) => ({
						chain,
						chainType: chain,
						confirmation: "1",
						withdrawFee: "1",
						depositMin: "1",
						withdrawMin: "10",
						chainDeposit: "1",
						chainWithdraw: "1",
						minAccuracy: "6",
						withdrawPercentageFee: "0",
					})),
				},
			],
		},
	};
}

function venueReply(venue: Venue, url: string): unknown {
	if (/capital\/config\/getall|asset\/currencies|query-info/.test(url)) {
		return currencyListing(venue);
	}
	if (venue === "okx") return { code: "0", msg: "", data: [] };
	if (venue === "bybit")
		return { retCode: 0, retMsg: "OK", result: { list: [], rows: [] } };
	if (/allOrders|openOrders|hisrec|history|myTrades/.test(url)) return [];
	if (venue === "hyperliquid")
		return {
			status: "ok",
			response: { data: { statuses: [{ resting: { oid: 1 } }] } },
		};
	return {};
}

function market(base: string, quote: string, extra: Record<string, unknown>) {
	return {
		base,
		quote,
		baseId: base,
		quoteId: quote,
		type: "spot",
		spot: true,
		margin: false,
		swap: false,
		future: false,
		option: false,
		contract: false,
		active: true,
		precision: { amount: 0.0001, price: 0.01 },
		limits: {
			amount: { min: 0.001 },
			price: { min: 0.01 },
			cost: { min: 5 },
			leverage: {},
		},
		info: {},
		...extra,
	};
}

function venueMarkets(venue: Venue) {
	if (venue === "hyperliquid") {
		return [
			market("ETH", "USDC", {
				id: "1",
				symbol: "ETH/USDC:USDC",
				baseId: "1",
				settle: "USDC",
				settleId: "USDC",
				type: "swap",
				spot: false,
				swap: true,
				contract: true,
				linear: true,
				inverse: false,
				contractSize: 1,
				subType: "linear",
				info: { szDecimals: "4" },
			}),
			market("HYPE", "USDC", {
				id: "107",
				symbol: "HYPE/USDC",
				baseId: "10107",
				info: { szDecimals: "2" },
			}),
		];
	}
	const id = venue === "okx" ? "ETH-USDT" : "ETHUSDT";
	return [
		market("ETH", "USDT", {
			id,
			symbol: "ETH/USDT",
			info: { orderTypes: ["LIMIT", "LIMIT_MAKER", "MARKET"] },
		}),
	];
}

function capturePolicy(travelRule: boolean): PolicyConfig {
	const networks = [
		...new Set(OPERATOR_NETWORKS.map((n) => normalizeBrokerNetworkId(n))),
	];
	return {
		withdraw: {
			rule: VENUES.flatMap((venue) =>
				networks.map((network) => ({
					exchange: venue.toUpperCase(),
					network,
					whitelist: [WHITELISTED_ADDRESS],
				})),
			),
		},
		deposit: {
			rule: VENUES.flatMap((venue) =>
				networks.map((network) => ({
					exchange: venue.toUpperCase(),
					network,
				})),
			),
		},
		order: { rule: { markets: ["*"], limits: [] } },
		...(travelRule && {
			travelRule: {
				rule: [
					{
						exchange: "BINANCE",
						enabled: true,
						addresses: {
							[WHITELISTED_ADDRESS]: { questionnaire: QUESTIONNAIRE },
						},
					},
				],
			},
		}),
	} as unknown as PolicyConfig;
}

function action(
	name: string,
	act: Action,
	payload: Payload,
	symbol?: string,
	travelRule = false,
): Case {
	return {
		name,
		run: async (exchange) => {
			const { ctx, getError } = createActionContext(act, exchange, {
				payload,
				symbol,
				policy: capturePolicy(travelRule),
			});
			await dispatchExecuteAction(ctx);
			const error = getError();
			return error ? `grpc:${error.code}` : "ok";
		},
	};
}

function implicit(
	name: string,
	method: string,
	params: Record<string, unknown>,
): Case {
	return {
		name,
		run: async (exchange) => {
			const fn = (exchange as unknown as Record<string, unknown>)[method];
			if (typeof fn !== "function") return `missing:${method}`;
			await (fn as (p: unknown) => Promise<unknown>).call(exchange, params);
			return "ok";
		},
	};
}

function venueCases(venue: Venue): Case[] {
	const perp = venue === "hyperliquid";
	const symbol = perp ? "ETH/USDC:USDC" : "ETH/USDT";
	const quote = perp ? "USDC" : "USDT";
	const asset = quote;
	const order: Payload = {
		fromToken: "ETH",
		toToken: quote,
		amount: "0.5",
		price: "2500.25",
		...(perp && { marketType: "swap" }),
	};
	const cases = [
		action(
			"order.limit",
			Action.CreateOrder,
			{ ...order, orderType: "limit" },
			symbol,
		),
		action(
			"order.market",
			Action.CreateOrder,
			{ ...order, orderType: "market" },
			symbol,
		),
		action(
			"order.limit.buy",
			Action.CreateOrder,
			{ ...order, fromToken: quote, toToken: "ETH", amount: "1250" },
			symbol,
		),
		action(
			"order.amount-base",
			Action.CreateOrder,
			{ ...order, amountBase: "0.5" },
			symbol,
		),
		action(
			"order.passive",
			Action.CreateOrder,
			{ ...order, orderIntent: "passive_only" },
			symbol,
		),
		action(
			"order.client-id",
			Action.CreateOrder,
			{ ...order, clientOrderId: perp ? `0x${"cd".repeat(16)}` : "client1" },
			symbol,
		),
		...["GTC", "IOC", "FOK", "PO"].map((tif) =>
			action(
				`order.tif.${tif}`,
				Action.CreateOrder,
				{ ...order, timeInForce: tif },
				symbol,
			),
		),
		action("order.cancel", Action.CancelOrder, { orderId: "12345" }, symbol),
		action(
			"order.lookup.id",
			Action.GetOrderDetails,
			{ orderId: "12345" },
			symbol,
		),
		action(
			"order.lookup.client-id",
			Action.GetOrderDetails,
			{ clientOrderId: "client1" },
			symbol,
		),
		...["free", "used", "total"].map((balanceType) =>
			action(`balance.${balanceType}`, Action.FetchBalances, { balanceType }),
		),
		action(
			"deposit.lookup",
			Action.Deposit,
			{
				recipientAddress: WHITELISTED_ADDRESS,
				amount: "10",
				transactionHash: TX_HASH,
			},
			asset,
		),
		action(
			"deposit.lookup.network",
			Action.Deposit,
			{
				recipientAddress: WHITELISTED_ADDRESS,
				amount: "10",
				transactionHash: TX_HASH,
				params: JSON.stringify({ network: "ARB" }),
			},
			asset,
		),
		...OPERATOR_NETWORKS.flatMap((chain) => [
			action(
				`withdraw.${chain}`,
				Action.Withdraw,
				{
					recipientAddress: WHITELISTED_ADDRESS,
					amount: "12.5",
					chain,
				},
				asset,
			),
			action(
				`deposit-address.${chain}`,
				Action.FetchDepositAddresses,
				{ chain },
				asset,
			),
		]),
		action(
			"withdraw.params",
			Action.Withdraw,
			{
				recipientAddress: WHITELISTED_ADDRESS,
				amount: "12.5",
				chain: "ETH",
				params: JSON.stringify({ withdrawOrderId: "w1" }),
			},
			asset,
		),
		action(
			"withdraw.tag-param",
			Action.Withdraw,
			{
				recipientAddress: WHITELISTED_ADDRESS,
				amount: "12.5",
				chain: "ETH",
				params: JSON.stringify({ tag: "memo1" }),
			},
			asset,
		),
		action("call.withdraw.positional-tag", Action.Call, {
			functionName: "withdraw",
			args: JSON.stringify([
				asset,
				12.5,
				WHITELISTED_ADDRESS,
				null,
				{ network: "ETH" },
			]),
		}),
		action("call.fetchWithdrawals", Action.Call, {
			functionName: "fetchWithdrawals",
			args: JSON.stringify([asset]),
		}),
		action("call.fetchMyTrades", Action.Call, {
			functionName: "fetchMyTrades",
			args: JSON.stringify([symbol]),
		}),
		action("call.fetchOpenOrders", Action.Call, {
			functionName: "fetchOpenOrders",
			args: JSON.stringify([symbol]),
		}),
		action("call.cancelAllOrders", Action.Call, {
			functionName: "cancelAllOrders",
			args: JSON.stringify([symbol]),
		}),
		action("ticker", Action.FetchTicker, {}, symbol),
	];
	if (perp) {
		cases.push(
			action("perp.state", Action.GetPerpConfigState, { symbol }),
			action("perp.leverage", Action.SetPerpConfigState, {
				symbol,
				leverage: "3",
				marginMode: "cross",
			}),
		);
	}
	if (venue === "okx") {
		// Without a fee, CCXT refuses these before sending anything.
		for (const chain of ["ETH", "BSC", "ARB"]) {
			cases.push(
				action(
					`withdraw.fee.${chain}`,
					Action.Withdraw,
					{
						recipientAddress: WHITELISTED_ADDRESS,
						amount: "12.5",
						chain,
						params: JSON.stringify({ fee: "1" }),
					},
					asset,
				),
			);
		}
	}
	if (venue === "binance") {
		cases.push(
			action(
				"travel-rule.withdraw",
				Action.Withdraw,
				{
					recipientAddress: WHITELISTED_ADDRESS,
					amount: "12.5",
					chain: "ARBITRUM",
				},
				asset,
				true,
			),
			implicit(
				"travel-rule.deposit.history",
				"sapiGetLocalentityDepositHistory",
				{},
			),
			implicit(
				"travel-rule.questionnaire",
				"sapiGetLocalentityQuestionnaireRequirements",
				{},
			),
			implicit(
				"travel-rule.deposit.provide-info",
				"sapiPutLocalentityDepositProvideInfo",
				{
					tranId: "1",
					questionnaire: JSON.stringify({
						depositOriginator: 1,
						receiveFrom: 1,
						declaration: true,
					}),
				},
			),
			implicit("user-asset", "sapiV3PostAssetGetUserAsset", {}),
			implicit("withdraw.history", "sapiGetCapitalWithdrawHistory", {}),
		);
	}
	return cases;
}

async function captureExchange(
	venue: Venue,
	requests: CapturedRequest[],
): Promise<Exchange> {
	const wallet = venue === "hyperliquid";
	const exchange = createBroker(venue, {
		apiKey: wallet ? OWNER : "capture-key",
		apiSecret: wallet ? PRIVATE_KEY : "capture-secret",
	});
	if (!exchange) throw new Error(`${venue} broker was not created`);
	if (venue === "okx") exchange.password = "capture-passphrase";
	const own = exchange as unknown as Record<string, unknown>;
	for (const name of ["uuid", "uuid16", "uuid22"]) {
		own[name] = () =>
			"0123456789abcdef0123456789abcdef".slice(
				0,
				name === "uuid" ? 32 : Number(name.slice(4)),
			);
	}
	exchange.enableRateLimit = false;
	exchange.fetchImplementation = async (
		url: string,
		init: { method: string; headers?: Record<string, string>; body?: string },
	) => {
		const headers = Object.entries(init.headers ?? {})
			.map(([key, value]) => [key.toLowerCase(), String(value)] as const)
			.filter(([key]) => key !== "user-agent")
			.sort(([a], [b]) => (a < b ? -1 : 1));
		requests.push({
			method: init.method,
			url: String(url),
			headers: Object.fromEntries(headers),
			...(init.body !== undefined && { body: init.body }),
		});
		return Response.json(venueReply(venue, String(url)));
	};
	// Currencies come from the venue's own parser, so network codes are CCXT's.
	const currencies =
		venue === "hyperliquid"
			? {
					USDC: { id: "USDC", code: "USDC", precision: 0.000001, networks: {} },
				}
			: await exchange.fetchCurrencies();
	exchange.setMarkets(venueMarkets(venue) as never, currencies as never);
	own.loadMarkets = async () => exchange.markets;
	requests.length = 0;
	return exchange;
}

export async function captureRequests(): Promise<Capture> {
	const capture: Capture = {};
	for (const venue of VENUES) {
		for (const testCase of venueCases(venue)) {
			const requests: CapturedRequest[] = [];
			const exchange = await captureExchange(venue, requests);
			// Hyperliquid deposits read Circle and the other sources without CCXT.
			// Circle's fee is answered, so that the account's request is captured too.
			const direct = spyOn(globalThis, "fetch").mockImplementation((async (
				url: string,
				init?: RequestInit,
			) => {
				requests.push({
					method: init?.method ?? "GET",
					url: String(url),
					headers: Object.fromEntries(new Headers(init?.headers)),
					...(init?.body !== undefined && { body: String(init.body) }),
				});
				return Response.json(circleFees);
			}) as unknown as typeof fetch);
			let outcome: string;
			try {
				outcome = await testCase.run(exchange);
			} catch (error) {
				outcome = `throw:${(error as Error).constructor.name}`;
			} finally {
				direct.mockRestore();
			}
			capture[`${venue}/${testCase.name}`] = {
				outcome,
				requests: [...requests],
			};
		}
	}
	return capture;
}

export const CAPTURED_CCXT_VERSION = ccxt.version;
