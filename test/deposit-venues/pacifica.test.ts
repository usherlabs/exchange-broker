import { afterEach, describe, expect, test } from "bun:test";
import type { Exchange } from "ccxt";
import { setWalletAddress } from "../../src/helpers/account-address";
import { createBroker } from "../../src/helpers/broker";
import type { DepositClaim } from "../../src/helpers/deposit-credit";
import { pacifica as venue } from "../../src/helpers/deposit-venues/pacifica";
import { describeDepositVenue } from "../deposit-conformance";
import recorded from "../fixtures/pacifica-deposit/mainnet.json";
import { json, stubSources } from "../hyperliquid-deposit-fixtures";

const ACCOUNT = recorded.account;
const BRIDGE = "0xa549288dd12deda8c209e1bae3752edb6ac900b4";
const USDC = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
const [recordedEntry] = recorded.history.data;
if (!recordedEntry) throw new Error("no recorded entry");
const TX_TIME = Number(recorded.block.timestamp) * 1000;

type History = { data: unknown[]; has_more: boolean; next_cursor?: string };

type Replies = {
	code?: string;
	paused?: string;
	assetStatus?: string;
	decimals?: string;
	/** null: Pacifica has no account for the wallet. */
	accountInfo?: Record<string, string> | null;
	/** Replaces the account answer. */
	accountResponse?: () => Response;
	history?: (cursor: string | null) => History;
	receipt?: unknown;
};

const word = (value: number) => `0x${value.toString(16).padStart(64, "0")}`;
const words = (...values: number[]) =>
	`0x${values.map((value) => word(value).slice(2)).join("")}`;

/** Every source that a Pacifica deposit reads, on either chain. */
function stubPacifica(replies: Replies = {}) {
	return stubSources(({ url, body }) => {
		if (url.includes("pacifica.fi/api/v1/account?account=")) {
			if (replies.accountResponse) return replies.accountResponse();
			return replies.accountInfo === null
				? json(recorded.accountNotFound, 404)
				: json({
						...recorded.accountInfo,
						data: { ...recorded.accountInfo.data, ...replies.accountInfo },
					});
		}
		if (url.includes("pacifica.fi/api/v1/account/balance/history?")) {
			const cursor = new URL(url).searchParams.get("cursor");
			return json({
				success: true,
				...(replies.history?.(cursor) ?? recorded.history),
			});
		}
		if (url.includes("arbitrum.io/rpc")) {
			const { method, params } = body as {
				method: string;
				params: [{ data: string }];
			};
			const receipt =
				replies.receipt === undefined ? recorded.receipt : replies.receipt;
			const sentBlock = Number(recorded.receipt.blockNumber);
			const results: Record<string, () => unknown> = {
				eth_blockNumber: () => `0x${(sentBlock + 100_000).toString(16)}`,
				eth_getLogs: () =>
					recorded.receipt.logs
						.filter((log) => log.address === BRIDGE)
						.map(({ data }) => ({
							data,
							transactionHash: recorded.transactionHash,
						})),
				eth_getCode: () => replies.code ?? recorded.code,
				eth_call: () =>
					({
						"0x5c975abb": replies.paused ?? recorded.paused,
						"0xe1970e11": replies.assetStatus ?? recorded.assetStatus,
						"0x313ce567": replies.decimals ?? recorded.decimals,
					})[params[0].data.slice(0, 10)],
				eth_getTransactionReceipt: () => receipt,
				// About four blocks a second, around the deposit's.
				eth_getBlockByNumber: () => {
					const behind = sentBlock - Number(params[0] as unknown as string);
					const seconds = Number(recorded.block.timestamp) - behind / 4;
					return { timestamp: `0x${Math.floor(seconds).toString(16)}` };
				},
			};
			return json({ jsonrpc: "2.0", id: 1, result: results[method]?.() });
		}
		return undefined;
	});
}

function pacifica(account = ACCOUNT, sandbox = false): Exchange {
	const broker = createBroker("pacifica", {
		apiKey: "unused",
		apiSecret: "unused",
	});
	if (!broker) throw new Error("no pacifica broker");
	setWalletAddress(broker, "pacifica", account);
	if (sandbox) broker.setSandboxMode(true);
	return broker;
}

describeDepositVenue("pacifica", venue, {
	"pcfa-bridge-deposit": {
		broker: pacifica,
		account: ACCOUNT,
		symbol: "USDC",
		chain: "ARBITRUM",
		amountAtoms: "11000000",
		sources: (disagrees) =>
			stubPacifica(disagrees ? { assetStatus: words(0, 0) } : {}),
	},
});

let restore = () => {};
afterEach(() => restore());

function sources(replies?: Replies) {
	restore();
	const stub = stubPacifica(replies);
	restore = stub.restore;
	return stub.requests;
}

async function prepare({
	amountAtoms = "11000000",
	symbol = "USDC",
	chain = "ARBITRUM",
	broker = pacifica(),
} = {}) {
	return venue.prepare(venue.parse(broker, symbol, chain), { amountAtoms });
}

describe("pacifica deposit plan", () => {
	test("approves the exact amount and calls deposit for the account", async () => {
		sources();
		expect(await prepare()).toMatchObject({
			method: "pcfa-bridge-deposit",
			sourceChain: "eip155:42161",
			to: BRIDGE,
			asset: { address: USDC, symbol: "USDC", decimals: 6 },
			approval: { token: USDC, spender: BRIDGE, amountAtoms: "11000000" },
			call: {
				signature: "deposit(address,uint256,address,bytes)",
				args: [USDC, "11000000", ACCOUNT, "0x"],
			},
			credit: {
				account: ACCOUNT,
				estimatedAtoms: "11000000",
				minimumAtoms: "10000000",
				maxFeeAtoms: "0",
			},
			preconditions: { accountKnown: true, senderMustMatchAccount: false },
			confirmation: { action: "Deposit", params: { network: "ARBITRUM" } },
		});
	});

	test("takes exactly the minimum", async () => {
		sources();
		expect((await prepare({ amountAtoms: "10000000" })).approval).toMatchObject(
			{
				amountAtoms: "10000000",
			},
		);
	});

	test("uses the testnet bridge and token in sandbox mode", async () => {
		sources();
		expect(
			await prepare({
				symbol: "USDP",
				chain: "ARBITRUM_SEPOLIA",
				broker: pacifica(ACCOUNT, true),
			}),
		).toMatchObject({
			sourceChain: "eip155:421614",
			to: "0xf1ebae01a80cde42a9a13b3c14abc9bc30ce7a7b",
			asset: {
				address: "0x0b7557838ace0c0f2a9bce24b005248c1f3505eb",
				symbol: "USDP",
			},
		});
	});

	test("prepares a first deposit on testnet only", async () => {
		sources({ accountInfo: null });
		expect(
			await prepare({
				symbol: "USDP",
				chain: "ARBITRUM_SEPOLIA",
				broker: pacifica(ACCOUNT, true),
			}),
		).toMatchObject({ preconditions: { accountKnown: false } });
		await expect(prepare()).rejects.toThrow("deposit_account_unknown");
	});

	test("warns when the contract has withdrawals switched off", async () => {
		sources({ assetStatus: words(1, 0) });
		expect((await prepare()).preconditions.warnings).toContainEqual(
			expect.stringContaining("withdrawals"),
		);
	});

	test("lets an EOA with an EIP-7702 delegation deposit", async () => {
		sources({ code: `0xef0100${"ab".repeat(20)}` });
		expect((await prepare()).to).toBe(BRIDGE);
	});
});

describe("pacifica fund-loss cases give no step", () => {
	test("an amount below 10 USDC, which the contract would take", async () => {
		const requests = sources();
		await expect(prepare({ amountAtoms: "9999999" })).rejects.toThrow(
			"deposit_amount_below_minimum",
		);
		expect(requests).toEqual([]);
	});

	test.each([
		["another token", { symbol: "USDC.E" }],
		["the testnet token on mainnet", { symbol: "USDP" }],
		["another chain", { chain: "ETHEREUM" }],
		["Solana", { chain: "SOL" }],
		["the testnet chain", { chain: "ARBITRUM_SEPOLIA" }],
	])("%s", async (_, change) => {
		const requests = sources();
		await expect(prepare(change)).rejects.toThrow("deposit_method_unsupported");
		expect(requests).toEqual([]);
	});

	test("the zero address, which would credit the sender", async () => {
		const requests = sources();
		await expect(
			prepare({ broker: pacifica(`0x${"0".repeat(40)}`) }),
		).rejects.toThrow("zero address");
		expect(requests).toEqual([]);
	});

	test.each([
		["a contract wallet", { code: "0x6080604052" }, "contract wallet"],
		["a paused bridge", { paused: word(1) }, "paused"],
		["a disabled token", { assetStatus: words(0, 1) }, "does not take USDC"],
		["other decimals", { decimals: word(18) }, "do not match"],
		[
			"an amount over the account's cap",
			{ accountInfo: { account_equity: "499990" } },
			"hold part of this deposit",
		],
		[
			"money already held back",
			{
				accountInfo: { account_equity: "499980", pending_balance: "10" },
			},
			"hold part of this deposit",
		],
	])("%s", async (_, replies, message) => {
		sources(replies);
		await expect(prepare()).rejects.toThrow(message);
	});

	test.each([
		["is rate limited", () => json({}, 429)],
		["answers another shape", () => json({ success: true, data: {} })],
		["does not say the account is unknown", () => json({}, 404)],
	])("an account request that %s", async (_, accountResponse) => {
		sources({ accountResponse });
		await expect(prepare()).rejects.toThrow("deposit_observation_unavailable");
	});
});

describe("pacifica deposit confirmation", () => {
	const claim: DepositClaim = {
		recipientAddress: ACCOUNT,
		amount: 11,
		transactionHash: recorded.transactionHash,
		params: { network: "ARBITRUM" },
	};
	const confirm = (change: Partial<DepositClaim> = {}) =>
		venue.confirm(venue.parse(pacifica(), "USDC", "ARBITRUM"), {
			...claim,
			...change,
		});
	const history =
		(...data: object[]) =>
		() => ({ data, has_more: false });
	const entry = (change: object = {}) => ({ ...recordedEntry, ...change });

	test("credits the one matching deposit entry", async () => {
		sources();
		expect(await confirm()).toEqual({
			status: "credited",
			account: ACCOUNT,
			creditedAmount: "11",
			creditedAt: recordedEntry.created_at,
			entry: recordedEntry,
		});
	});

	test.each([
		["no entry yet", history()],
		[
			"only an entry from before the transaction",
			history(entry({ created_at: TX_TIME - 1 })),
		],
		["only an entry of another amount", history(entry({ amount: "12" }))],
		[
			"only a release of held money",
			history(entry({ event_type: "deposit_release" })),
		],
		["money held back", history(entry({ pending_balance: "1" }))],
		["two matching entries", history(entry(), entry())],
	])("is pending with %s", async (_, answer) => {
		sources({ history: answer });
		expect(await confirm()).toMatchObject({ status: "pending" });
	});

	test("is not found before the transaction is mined", async () => {
		sources({ receipt: null });
		expect(await confirm()).toEqual({ status: "not_found" });
	});

	test("is pending when the transaction failed", async () => {
		sources({ receipt: { ...recorded.receipt, status: "0x0" } });
		expect(await confirm()).toMatchObject({ status: "pending" });
	});

	test.each([
		["another account's deposit", { topic: 3, value: word(1) }],
		["a spot deposit", { topic: 1, value: word(1) }],
		["another token's deposit", { topic: 2, value: word(1) }],
	])("does not credit %s", async (_, { topic, value }) => {
		const logs = recorded.receipt.logs.map((log) => ({
			...log,
			topics: log.topics.map((old, i) => (i === topic ? value : old)),
		}));
		sources({ receipt: { ...recorded.receipt, logs } });
		expect(await confirm()).toMatchObject({
			status: "mismatch",
			message: expect.stringContaining("deposit_address_mismatch"),
		});
	});

	test("refuses another amount than the transaction deposits", async () => {
		sources();
		expect(await confirm({ amount: 12 })).toMatchObject({
			status: "mismatch",
			message: expect.stringContaining("deposit_amount_mismatch"),
		});
	});

	test("never credits an amount below the minimum", async () => {
		const requests = sources();
		expect(await confirm({ amount: 9 })).toMatchObject({
			status: "mismatch",
			message: expect.stringContaining("deposit_amount_below_minimum"),
		});
		expect(requests).toEqual([]);
	});

	test("reads every page of the history", async () => {
		sources({
			history: (cursor) =>
				cursor
					? { data: [entry()], has_more: false }
					: { data: [entry()], has_more: true, next_cursor: "a" },
		});
		expect(await confirm()).toMatchObject({ status: "pending" });
	});

	test("keeps confirming after an equal deposit hours later", async () => {
		sources({
			history: history(
				entry({ created_at: recordedEntry.created_at + 3 * 3_600_000 }),
				entry(),
			),
		});
		expect(await confirm()).toMatchObject({ status: "credited" });
	});

	test("does not take a later deposit's entry for its own", async () => {
		sources({
			history: history(
				entry({ created_at: recordedEntry.created_at + 3 * 3_600_000 }),
			),
		});
		expect(await confirm()).toMatchObject({ status: "pending" });
	});

	const older = entry({ created_at: TX_TIME - 2 * 3_600_000 });
	const pages = (requests: { url: string }[]) =>
		requests.filter(({ url }) => url.includes("balance/history"));

	test("stops at the first entry older than the transaction", async () => {
		const requests = sources({
			history: () => ({
				data: [entry(), older],
				has_more: true,
				next_cursor: "a",
			}),
		});
		expect(await confirm()).toMatchObject({ status: "credited" });
		expect(pages(requests)).toHaveLength(1);
	});

	test("reads on when the history is not newest first", async () => {
		const requests = sources({
			history: (cursor) =>
				cursor
					? { data: [entry()], has_more: false }
					: { data: [older, entry(), older], has_more: true, next_cursor: "a" },
		});
		expect(await confirm()).toMatchObject({ status: "pending" });
		expect(pages(requests)).toHaveLength(2);
	});

	test("gives no answer when the history has no end", async () => {
		const requests = sources({
			history: () => ({ data: [entry()], has_more: true, next_cursor: "a" }),
		});
		await expect(confirm()).rejects.toThrow("deposit_observation_unavailable");
		expect(pages(requests)).toHaveLength(10);
	});
});
