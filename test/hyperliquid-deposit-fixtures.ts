import { expect, spyOn } from "bun:test";
import ccxt, { type Exchange } from "ccxt";
import { handleDeposit } from "../src/handlers/execute-action/deposit";
import { handlePassThrough } from "../src/handlers/execute-action/pass-through";
import { Action } from "../src/helpers/constants";
import { setExchangeTransport } from "../src/helpers/exchange-transport";
import type { PolicyConfig } from "../src/types";
import circleFees from "./fixtures/hyperliquid-deposit/circle-fees.json";
import circleMessages from "./fixtures/hyperliquid-deposit/circle-messages.json";
import linked from "./fixtures/hyperliquid-deposit/hyperevm-linked.json";
import ledger from "./fixtures/hyperliquid-deposit/hyperliquid-ledger.json";
import unit from "./fixtures/hyperliquid-deposit/unit.json";
import { createActionContext, testPolicy } from "./order-bounds-fixtures";

/**
 * Replies recorded from Circle, Hyperliquid and Unit for public deposits. Those
 * below are of one testnet deposit: 5 USDC burned on Sepolia, 4.759463 USDC
 * credited. Tests answer from these and never open a connection.
 */

export const ACCOUNT = "0x4cc612378f2fd369e8bcb90357ca4a08326eee1f";
export const TRANSACTION_HASH =
	"0x483943ea70c2f710612bcc9acb0ee07aa997f2c5b8c0ee887d0ba7c72159c897";
/** The time of the Sepolia transaction's block. */
export const SOURCE_TIME = 1798011252000;
/** A key that signs for the account but has another address. */
export const SIGNER_KEY = `0x${"11".repeat(32)}`;

export const FEES_URL =
	"https://iris-api-sandbox.circle.com/v2/burn/USDC/fees/0/19?forward=true&hyperCoreDeposit=true";
export const MESSAGES_URL = `https://iris-api-sandbox.circle.com/v2/messages/0?transactionHash=${TRANSACTION_HASH}`;
export const MAINNET_INFO_URL = "https://api.hyperliquid.xyz/info";
export const TESTNET_INFO_URL = "https://api.hyperliquid-testnet.xyz/info";

export const MAINNET_RPC_URL = "https://rpc.hyperliquid.xyz/evm";

export const recordedFees = () => structuredClone(circleFees);
export const recordedMessages = () => structuredClone(circleMessages);
export const recordedLedger = () => structuredClone(ledger);

export function hyperliquid(
	options: { sandbox?: boolean; walletAddress?: string } = {},
): Exchange {
	const exchange = new ccxt.hyperliquid({
		walletAddress: options.walletAddress ?? ACCOUNT,
		privateKey: SIGNER_KEY,
	}) as unknown as Exchange;
	if (options.sandbox ?? true) {
		exchange.setSandboxMode(true);
	}
	// As the broker does at creation; it makes CCXT use the stubbed fetch.
	setExchangeTransport(exchange);
	return exchange;
}

export type SourceRequest = {
	url: string;
	body?: Record<string, unknown>;
};

export const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

/** Stands in for fetch; an unexpected request fails the test's action. */
export function stubSources(
	answer: (request: SourceRequest) => Response | undefined,
) {
	const requests: SourceRequest[] = [];
	const spy = spyOn(globalThis, "fetch").mockImplementation((async (
		url: string,
		init?: RequestInit,
	) => {
		const request = {
			url: String(url),
			...(init?.body !== undefined && {
				body: JSON.parse(String(init.body)),
			}),
		};
		requests.push(request);
		const response = answer(request);
		if (!response) {
			throw new Error(`No recorded reply for ${request.url}`);
		}
		return response;
	}) as unknown as typeof fetch);
	return { requests, restore: () => spy.mockRestore() };
}

/** Asks for the deposit method on a mainnet account. */
export async function fetchMainnetMethod(
	account: string,
	symbol: string,
	chain: string,
	options: { params?: Record<string, string>; policy?: PolicyConfig } = {},
) {
	const fixture = createActionContext(
		Action.FetchDepositAddresses,
		hyperliquid({ sandbox: false, walletAddress: account }),
		{
			symbol,
			payload: {
				chain,
				...(options.params && { params: JSON.stringify(options.params) }),
			},
			policy: options.policy ?? testPolicy({ deposit: {} }),
		},
	);
	await handlePassThrough(fixture.ctx);
	expect(fixture.getCallbackCount()).toBe(1);
	return fixture;
}

/** Asks whether a deposit was credited, on mainnet unless told otherwise. */
export async function confirmDeposit(
	account: string,
	symbol: string,
	network: string,
	payload: Record<string, string>,
	sandbox = false,
) {
	const fixture = createActionContext(
		Action.Deposit,
		hyperliquid({ sandbox, walletAddress: account }),
		{
			symbol,
			payload: {
				recipientAddress: account,
				params: JSON.stringify({ network }),
				...payload,
			},
		},
	);
	await handleDeposit(fixture.ctx);
	expect(fixture.getCallbackCount()).toBe(1);
	return fixture;
}

const MAINNET_FEES_URL =
	"https://iris-api.circle.com/v2/burn/USDC/fees/3/19?forward=true&hyperCoreDeposit=true";
export const UNIT_API = "https://api.hyperunit.xyz";
export const UNIT_ERC20 = "0x0B3e328455c4059EEb9e3f84b5543F74E24e7E1b";

const unitAssets = [
	...unit.flows.assets,
	{
		...unit.flows.assets.find(({ symbol }) => symbol === "VIRTUAL"),
		symbol: "TKN",
		nativeChain: "ethereum",
		erc20TokenInfo: { contractAddress: UNIT_ERC20 },
	},
];

/** Every source that preparing a Hyperliquid deposit reads. */
export function stubPrepareSources(
	options: {
		fees?: unknown;
		role?: string;
		spotMeta?: unknown;
		unitAddress?: unknown;
	} = {},
) {
	return stubSources(({ url, body }) => {
		if (url === MAINNET_INFO_URL || url === TESTNET_INFO_URL) {
			return json(
				body?.type === "spotMeta"
					? (options.spotMeta ?? linked.spotMeta)
					: { role: options.role ?? "user" },
			);
		}
		if (url === FEES_URL || url === MAINNET_FEES_URL)
			return json(options.fees ?? recordedFees());
		if (url === `${UNIT_API}/flows`) return json({ assets: unitAssets });
		if (url === `${UNIT_API}/v2/estimate-fees`) {
			return json({
				...unit.fees,
				"ethereum-erc20": unit.fees["base-erc20"],
			});
		}
		if (url.startsWith(`${UNIT_API}/gen/ethereum/hyperliquid/`)) {
			return json(options.unitAddress ?? unit.addresses.virtual);
		}
		return undefined;
	});
}
