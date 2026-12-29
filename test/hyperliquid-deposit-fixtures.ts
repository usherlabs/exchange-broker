import { spyOn } from "bun:test";
import ccxt, { type Exchange } from "ccxt";
import circleFees from "./fixtures/hyperliquid-deposit/circle-fees.json";
import circleMessages from "./fixtures/hyperliquid-deposit/circle-messages.json";
import ledger from "./fixtures/hyperliquid-deposit/hyperliquid-ledger.json";

/**
 * Replies recorded from Circle's sandbox and Hyperliquid testnet for one public
 * testnet deposit: 5 USDC burned on Sepolia, 4.759463 USDC credited. Tests
 * answer from these and never open a connection.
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
