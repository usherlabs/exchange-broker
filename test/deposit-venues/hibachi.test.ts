import { describe, expect, test } from "bun:test";
import ccxt, { type Exchange } from "ccxt";
import {
	markRequestAccount,
	setWalletAddress,
} from "../../src/helpers/account-address";
import { createBroker, createBrokerPool } from "../../src/helpers/broker";
import type { DepositClaim } from "../../src/helpers/deposit-credit";
import { hibachi as venue } from "../../src/helpers/deposit-venues/hibachi";
import { describeDepositVenue } from "../deposit-conformance";
import recorded from "../fixtures/hibachi-deposit/mainnet.json";
import { json, stubSources } from "../hyperliquid-deposit-fixtures";

/**
 * Replies recorded from Hibachi and Arbitrum mainnet; see the fixture for what
 * is replaced or built. Tests answer from these and never open a connection.
 */

/** A test value, not the key of any account. */
const KEY = `0x${"11".repeat(32)}`;
const ACCOUNT = recorded.account;
const API_KEY = "test-api-key";
const INVENTORY = "https://data-api.hibachi.xyz/market/inventory";
const HISTORY = "https://api.hibachi.xyz/capital/history?accountId=77";
const RPC = "https://arb1.arbitrum.io/rpc";
const CONTRACT = "0x0e9c1a3aa696299e38b00a8144bf6dc16c1f5400";
const HASH = recorded.transactionHash;
const WORD = (value: number) => `0x${value.toString(16).padStart(64, "0")}`;

type Entry = (typeof recorded.history.transactions)[number];
type Receipt = typeof recorded.receipt;

type Replies = {
	inventory?: typeof recorded.inventory;
	views?: Partial<typeof recorded.views>;
	history?: Partial<Entry>[];
	receipt?: Receipt | null;
	historyStatus?: number;
};

const SELECTORS: Record<string, keyof typeof recorded.views> = {
	"0x22f3e2d4": "isActive",
	"0x33eeb147": "isFrozen",
	"0x42dd96f7": "killswitch",
	"0xb9eed8e6": "nativeAssetInfo",
	"0x313ce567": "decimals",
};

function stubHibachiSources(replies: Replies = {}) {
	const views = { ...recorded.views, ...replies.views };
	const history = replies.history
		? replies.history.map((entry) => ({
				...recorded.history.transactions[0],
				...entry,
			}))
		: recorded.history.transactions;
	return stubSources(({ url, body }) => {
		if (url === INVENTORY) return json(replies.inventory ?? recorded.inventory);
		if (url === HISTORY) {
			return json({ transactions: history }, replies.historyStatus ?? 200);
		}
		if (url !== RPC) return undefined;
		const { method, params } = body as { method: string; params: unknown[] };
		const reply = (result: unknown) => json({ jsonrpc: "2.0", id: 1, result });
		if (method === "eth_call") {
			const [{ data }] = params as [{ data: string }];
			const view = SELECTORS[data.slice(0, 10)];
			return view && reply(views[view]);
		}
		if (method === "eth_getTransactionReceipt") {
			return reply(
				replies.receipt === undefined ? recorded.receipt : replies.receipt,
			);
		}
		if (method === "eth_getBlockByNumber") return reply(recorded.block);
		return undefined;
	});
}

function account(secret = KEY, address: string | null = ACCOUNT): Exchange {
	const broker = createBroker("hibachi", {
		apiKey: API_KEY,
		apiSecret: secret,
	});
	if (!broker) throw new Error("no hibachi broker");
	(broker as Exchange & { accountId?: string }).accountId = "77";
	if (address !== null) setWalletAddress(broker, "hibachi test", address);
	return broker;
}

describeDepositVenue("hibachi", venue, {
	"hibachi-deposit": {
		broker: () => account(),
		account: ACCOUNT,
		symbol: "USDT",
		chain: "ARBITRUM",
		amountAtoms: "30000000",
		sources: (disagrees) =>
			stubHibachiSources(
				disagrees
					? { views: { nativeAssetInfo: recordedAssetInfoFor("22") } }
					: {},
			),
	},
});

/** The contract's asset 1 with another token. */
function recordedAssetInfoFor(byte: string): string {
	const info = recorded.views.nativeAssetInfo;
	return `${info.slice(0, 2 + 64 + 24)}${byte.repeat(20)}${info.slice(2 + 128)}`;
}

async function withSources<T>(
	replies: Replies,
	run: (requests: { url: string }[]) => Promise<T>,
): Promise<T> {
	const stub = stubHibachiSources(replies);
	try {
		return await run(stub.requests);
	} finally {
		stub.restore();
	}
}

const request = () => venue.parse(account(), "USDT", "ARBITRUM");
const prepare = (amountAtoms = "30000000") =>
	venue.prepare(request(), { amountAtoms });

describe("Hibachi deposit plan", () => {
	test("calls deposit() for the account's own address", () =>
		withSources({}, async () => {
			const steps = await prepare();
			expect(steps).toMatchObject({
				method: "hibachi-deposit",
				sourceChain: "eip155:42161",
				kind: "evm-contract-call",
				to: CONTRACT,
				asset: {
					address: "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",
					symbol: "USDT",
					decimals: 6,
				},
				approval: { spender: CONTRACT, amountAtoms: "30000000" },
				call: {
					signature: "deposit(address,uint256,uint256,uint256)",
					args: [ACCOUNT, 1, "30000000", "0"],
					valueAtoms: "0",
				},
				credit: {
					account: ACCOUNT,
					estimatedAtoms: "29995142",
					estimatedFeeAtoms: "4858",
					minimumAtoms: "9717",
					maxFeeAtoms: null,
					nativeFeeAtoms: null,
				},
				confirmation: { action: "Deposit", params: { network: "ARBITRUM" } },
			});
			expect(steps.preconditions.warnings.join(" ")).toContain("RFC 6979");
		}));

	test("reads the history with the account's API key", () =>
		withSources({}, async () => {
			await prepare();
			const calls = (
				globalThis.fetch as unknown as { mock: { calls: unknown[][] } }
			).mock.calls;
			const [, init] = calls.find(([url]) => url === HISTORY) ?? [];
			expect((init as RequestInit).headers).toEqual({ authorization: API_KEY });
		}));
});

describe("Hibachi deposits that would lose funds", () => {
	test.each([
		"ETHEREUM",
		"BASE",
		"ARC",
		"BSC",
	])("refuses %s before reading", (chain) =>
		withSources({}, async (requests) => {
			expect(() => venue.parse(account(), "USDT", chain)).toThrow(
				"deposit_method_unsupported",
			);
			expect(requests).toEqual([]);
		}));

	test.each(["USDC", "ETH"])("refuses %s before reading", (symbol) =>
		withSources({}, async (requests) => {
			expect(() => venue.parse(account(), symbol, "ARBITRUM")).toThrow(
				"takes USDT only",
			);
			expect(requests).toEqual([]);
		}));

	test("refuses an amount that the fee could consume", () =>
		withSources({}, async () => {
			for (const amount of ["4858", "4859", "9716"]) {
				await expect(prepare(amount)).rejects.toThrow(
					"deposit_amount_below_minimum",
				);
			}
			await expect(prepare("9717")).resolves.toMatchObject({
				method: "hibachi-deposit",
			});
		}));

	test("refuses a fee above the caller's maximum", () =>
		withSources({}, async () => {
			const under = (maxFeeAtoms: string) =>
				venue.prepare(request(), { amountAtoms: "30000000", maxFeeAtoms });
			await expect(under("4857")).rejects.toThrow("deposit_fee_exceeds_max");
			await expect(under("4858")).resolves.toMatchObject({
				method: "hibachi-deposit",
			});
		}));

	test("takes the higher of the two published fees", () => {
		const inventory = structuredClone(recorded.inventory);
		inventory.feeConfig.depositFees = "0.0100001";
		return withSources({ inventory }, async () => {
			await expect(prepare("20002")).rejects.toThrow(
				"deposit_amount_below_minimum",
			);
		});
	});

	const elsewhere = structuredClone(recorded.receipt);
	for (const log of elsewhere.logs) {
		if (log.address === CONTRACT) log.topics[1] = WORD(0xa1);
	}
	const sweep = structuredClone(recorded.receipt);
	sweep.logs.push(...structuredClone(sweep.logs));

	test.each<[string, Replies]>([
		["no deposit", { history: [] }],
		["only a pending deposit", { history: [{ status: "pending" }] }],
		["only a deposit of another asset", { history: [{ assetId: 6 }] }],
		["only a rejected deposit", { history: [{ status: "rejected" }] }],
		[
			"only a plain transfer to a deposit address",
			{
				receipt: {
					...recorded.receipt,
					logs: recorded.receipt.logs.slice(0, 1),
				},
			},
		],
		["only another address's deposit", { receipt: elsewhere }],
		["only a transaction with several deposits", { receipt: sweep }],
		[
			"only a failed transaction",
			{ receipt: { ...recorded.receipt, status: "0x0" } },
		],
		["only a transaction of another chain", { receipt: null }],
	])("refuses an account with %s", (_, replies) =>
		withSources(replies, async () => {
			await expect(prepare()).rejects.toThrow(
				"deposit_account_unknown: Hibachi lists no contract deposit",
			);
		}));

	test("refuses when the history cannot be read", () =>
		withSources({ historyStatus: 401 }, async () => {
			await expect(prepare()).rejects.toThrow(
				"deposit_observation_unavailable",
			);
		}));

	test.each<[string, Replies]>([
		["inactive", { views: { isActive: WORD(0) } }],
		["frozen", { views: { isFrozen: WORD(1) } }],
		["switched off", { views: { killswitch: WORD(0) } }],
	])("refuses while the contract is %s", (_, replies) =>
		withSources(replies, async () => {
			await expect(prepare()).rejects.toThrow("takes no deposits now");
		}));

	test("refuses other decimals than the token's", () =>
		withSources({ views: { decimals: WORD(18) } }, async () => {
			await expect(prepare()).rejects.toThrow("disagree about its decimals");
		}));

	test("refuses an exchange-managed account", () => {
		expect(() =>
			venue.parse(account("A".repeat(44)), "USDT", "ARBITRUM"),
		).toThrow("exchange-managed");
	});

	test("refuses a wallet address that is not the key's", () => {
		const owner = "0x00000000000000000000000000000000000000a1";
		expect(() => venue.parse(account(KEY, owner), "USDT", "ARBITRUM")).toThrow(
			ACCOUNT,
		);
	});

	test("refuses without a configured address", () => {
		expect(() => venue.parse(account(KEY, null), "USDT", "ARBITRUM")).toThrow(
			"CEX_BROKER_HIBACHI_WALLET_ADDRESS",
		);
	});

	test("refuses credentials from request metadata", () => {
		const broker = account();
		markRequestAccount(broker);
		expect(() => venue.parse(broker, "USDT", "ARBITRUM")).toThrow(
			"needs a configured account",
		);
	});

	test("refuses without the account id", () => {
		const broker = account();
		(broker as Exchange & { accountId?: string }).accountId = undefined;
		expect(() => venue.parse(broker, "USDT", "ARBITRUM")).toThrow(
			"CEX_BROKER_HIBACHI_ACCOUNT_ID",
		);
	});

	test("refuses a testnet account", () => {
		const broker = account();
		broker.isSandboxModeEnabled = true;
		expect(() => venue.parse(broker, "USDT", "ARBITRUM")).toThrow(
			"no public testnet",
		);
	});
});

describe("Hibachi deposit confirmation", () => {
	const claim: DepositClaim = {
		recipientAddress: ACCOUNT,
		amount: 30,
		transactionHash: HASH,
		params: { network: "ARBITRUM" },
	};
	const confirm = (history?: Partial<Entry>[], replies: Replies = {}) =>
		withSources({ history, ...replies }, () => venue.confirm(request(), claim));

	test("credits the one completed entry of the transaction", async () => {
		await expect(confirm()).resolves.toMatchObject({
			status: "credited",
			account: ACCOUNT,
			creditedAmount: "30",
			creditedAt: recorded.history.transactions[0].timestampSec * 1000,
		});
	});

	test.each([
		"pending",
		"claimable",
	])("waits while the entry is %s", async (status) => {
		await expect(confirm([{ status }])).resolves.toEqual({
			status: "pending",
			reason: "Hibachi has not completed the deposit yet",
		});
	});

	test.each([
		"failed",
		"rejected",
	])("does not call a %s entry final", async (status) => {
		await expect(confirm([{ status }])).resolves.toEqual({
			status: "pending",
			reason:
				"The venue reports the deposit as failed; check before sending again",
		});
	});

	test("finds nothing for another transaction, asset or type", async () => {
		for (const entry of [
			{ transactionHash: `0x${"2".repeat(64)}` },
			{ assetId: 6 },
			{ transactionType: "transfer-in" },
		]) {
			await expect(confirm([entry])).resolves.toEqual({ status: "not_found" });
		}
	});

	test("does not choose between two entries", async () => {
		await expect(confirm([{}, { id: 2 }])).resolves.toMatchObject({
			status: "pending",
		});
	});

	test("refuses another amount", async () => {
		await expect(confirm([{ quantity: "29" }])).resolves.toMatchObject({
			status: "mismatch",
		});
	});

	test("credits no entry whose transaction deposits to another address", async () => {
		// Another account's key and id, with this wallet address configured.
		const receipt = structuredClone(recorded.receipt);
		for (const log of receipt.logs) {
			if (log.address === CONTRACT) log.topics[1] = WORD(0xa1);
		}
		await expect(confirm(undefined, { receipt })).resolves.toMatchObject({
			status: "mismatch",
			message: expect.stringContaining("deposit_address_mismatch"),
		});
	});

	test("refuses a hash that is not an EVM one", async () => {
		await expect(
			venue.confirm(request(), { ...claim, transactionHash: "0x1" }),
		).resolves.toMatchObject({ status: "invalid_request" });
	});
});

describe("Hibachi accounts", () => {
	test("each selected account has its own account id", () => {
		const entry = (accountId: string) => ({
			apiKey: API_KEY,
			apiSecret: KEY,
			accountId,
		});
		const pool = createBrokerPool({
			hibachi: { ...entry("77"), _secondaryMap: { 1: entry("78") } },
		});
		const { primary, secondaryBrokers } = pool.hibachi ?? {};
		expect(
			[primary, ...(secondaryBrokers ?? [])].map(
				(selected) =>
					(selected?.exchange as Exchange & { accountId?: string }).accountId,
			),
		).toEqual(["77", "78"]);
	});

	test("uses CCXT's REST class, whose streams are not supported", async () => {
		const broker = account();
		expect(broker).toBeInstanceOf(ccxt.hibachi);
		for (const watch of [
			() => broker.watchOrderBook("BTC/USDT:USDT"),
			() => broker.watchTicker("BTC/USDT:USDT"),
			() => broker.watchBalance(),
		]) {
			await expect(watch()).rejects.toThrow(ccxt.NotSupported);
		}
	});
});

describe("Hibachi private calls", () => {
	test("fail as not supported, and send nothing", () =>
		withSources({}, async (requests) => {
			const broker = account();
			// Markets are public; only the private call that follows is at issue.
			broker.loadMarkets = async () => ({});
			for (const call of [
				() => broker.fetchBalance(),
				() => broker.fetchOrder("1"),
				() => broker.cancelOrder("1"),
			]) {
				await expect(call()).rejects.toThrow(ccxt.NotSupported);
			}
			expect(requests).toEqual([]);
		}));
});
