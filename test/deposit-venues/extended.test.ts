import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as grpc from "@grpc/grpc-js";
import type { Exchange } from "ccxt";
import { handleDeposit } from "../../src/handlers/execute-action/deposit";
import { handlePrepareDeposit } from "../../src/handlers/execute-action/prepare-deposit";
import { setWalletAddress } from "../../src/helpers/account-address";
import { createBroker } from "../../src/helpers/broker";
import { Action } from "../../src/helpers/constants";
import { extended as venue } from "../../src/helpers/deposit-venues/extended";
import { DEPOSIT_VENUES } from "../../src/helpers/deposit-venues/index";
import { describeDepositVenue } from "../deposit-conformance";
import recorded from "../fixtures/extended-deposit/mainnet.json";
import { createActionContext, testPolicy } from "../order-bounds-fixtures";

/**
 * Recorded on Arc and from Extended's public API: GET /info/arc, the Arc assets
 * of GET /info/assets, the contract reads and the receipt of one public deposit
 * of 449.98134 USDC. The replies that need an API key (account, client and
 * deposit history) are written here in the documented shape; none was recorded.
 * Tests answer from these and never open a connection.
 */

const ACCOUNT = recorded.deposit.depositor;
const POSITION = recorded.deposit.position;
const HASH = recorded.deposit.hash;
const AMOUNT = "449.98134";
const CONTRACT = "0x4445aacacc2de174b77b37eb27529ce0b36bc580";
const USDC = "0x3600000000000000000000000000000000000000";
const WETH = "0x128cc466b61f542da60c70e3aa11c10e19b84edb";
const EURC = "0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1";
const API = "https://api.starknet.extended.exchange/api/v1";
const RPC = "https://rpc.mainnet.arc.io";
const BLOCK_TIME = Number(recorded.deposit.block.timestamp) * 1000;

const account = {
	status: "ACTIVE",
	l2Vault: POSITION,
	accountId: 100009,
};
const client = {
	id: 7,
	status: "ACTIVE",
	evmWalletAddress: ACCOUNT,
	walletCheckPassed: true,
};
const record = {
	id: "1951255127004282880",
	type: "DEPOSIT",
	status: "COMPLETED",
	amount: "449.9813400000000000",
	fee: "0",
	asset: 1,
	time: BLOCK_TIME + 5_000,
	accountId: account.accountId,
	transactionHash: HASH,
};

type Replies = {
	arc?: Record<string, unknown>;
	/** Replaces fields of the listed asset of this name. */
	asset?: [string, Record<string, unknown>];
	/** Replaces a contract read, by `to:data`. */
	reads?: Record<string, string>;
	account?: Record<string, unknown>;
	client?: Record<string, unknown>;
	/** The HTTP status of the replies that need the API key. */
	keyStatus?: number;
	/** Salts whose deposit the contract has registered. */
	used?: Set<string>;
	/** The pages of the deposit history, as raw JSON. */
	history?: string[];
	receipt?: Record<string, unknown> | null;
};

const page = (data: unknown[], cursor?: string) =>
	`{"status":"OK","data":${JSON.stringify(data)}${cursor ? `,"pagination":{"cursor":${cursor},"count":${data.length}}` : ""}}`;

const json = (body: unknown, status = 200) =>
	new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
	});

const rpcResult = (result: unknown) => json({ jsonrpc: "2.0", id: 1, result });

let restore = () => {};
afterEach(() => restore());

/** Every source that an Extended deposit reads. */
function sources(replies: Replies = {}) {
	restore();
	const requests: { url: string; headers: Record<string, string> }[] = [];
	const reads: Record<string, string> = {
		...recorded.contractReads,
		...replies.reads,
	};
	const salts = new Map<string, string>();
	const spy = spyOn(globalThis, "fetch").mockImplementation((async (
		input: string,
		init?: RequestInit,
	) => {
		const url = String(input);
		const headers = (init?.headers ?? {}) as Record<string, string>;
		requests.push({ url, headers });
		if (url === `${API}/info/arc`) {
			return json({
				status: "OK",
				data: { ...recorded.infoArc.data, ...replies.arc },
			});
		}
		if (url === `${API}/info/assets`) {
			const [name, fields] = replies.asset ?? [];
			return json({
				status: "OK",
				data: recorded.infoAssets.data.map((asset) =>
					asset.name === name ? { ...asset, ...fields } : asset,
				),
			});
		}
		if (url.startsWith(`${API}/user/`)) {
			if (replies.keyStatus) return json("", replies.keyStatus);
			if (url === `${API}/user/account/info`) {
				return json({
					status: "OK",
					data: { ...account, ...replies.account },
				});
			}
			if (url === `${API}/user/client/info`) {
				return json({ status: "OK", data: { ...client, ...replies.client } });
			}
			const { pathname, searchParams } = new URL(url);
			if (pathname.endsWith("/user/assetOperations")) {
				const history = replies.history ?? [page([record])];
				const cursor = searchParams.get("cursor");
				const index = cursor
					? history.findIndex((text) => text.includes(`"cursor":${cursor},`)) +
						1
					: 0;
				return json(history[index] ?? page([]));
			}
		}
		if (url === RPC) {
			const { method, params } = JSON.parse(String(init?.body));
			if (method === "eth_getTransactionReceipt") {
				return rpcResult(
					replies.receipt === undefined
						? recorded.deposit.receipt
						: replies.receipt,
				);
			}
			if (method === "eth_getBlockByNumber") {
				return rpcResult(recorded.deposit.block);
			}
			const [{ to, data }] = params as [{ to: string; data: string }];
			// depositHash(...) ends with the salt; registeredDeposits(hash) follows.
			if (data.startsWith("0x0460574c")) {
				const hash = createHash("sha256").update(data).digest("hex");
				salts.set(hash, `0x${data.slice(-64)}`);
				return rpcResult(`0x${hash}`);
			}
			if (data.startsWith("0x21eaff6f")) {
				const salt = salts.get(data.slice(10)) ?? "";
				return rpcResult(word(replies.used?.has(salt) ? 1 : 0));
			}
			const result = reads[`${to}:${data}`];
			return result === undefined
				? json({
						jsonrpc: "2.0",
						id: 1,
						error: { code: 3, message: "execution reverted" },
					})
				: rpcResult(result);
		}
		throw new Error(`No recorded reply for ${url}`);
	}) as unknown as typeof fetch);
	restore = () => spy.mockRestore();
	return { requests, restore };
}

const word = (value: bigint | number) =>
	`0x${value.toString(16).padStart(64, "0")}`;

/** The recorded read of a view of the contract, by selector and argument. */
const readKey = (selector: string, argument?: bigint | string) =>
	`${CONTRACT}:${selector}${argument === undefined ? "" : word(BigInt(argument)).slice(2)}`;

/** The registry entry of a token with one word replaced. */
function registry(token: string, index: number, value: bigint) {
	const key = readKey("0x49d6fd53", token);
	const reads: Record<string, string> = recorded.contractReads;
	const words = (reads[key] as string).slice(2).match(/.{64}/g) ?? [];
	words[index] = word(value).slice(2);
	return { [key]: `0x${words.join("")}` };
}

function configured(apiKey = "test-api-key"): Exchange {
	const broker = createBroker("extended", { apiKey, apiSecret: "unused" });
	if (!broker) throw new Error("no extended broker");
	return broker;
}

function extended(): Exchange {
	const broker = configured();
	setWalletAddress(broker, "extended", ACCOUNT);
	return broker;
}

describeDepositVenue("extended", venue, {
	"perp-settlement-deposit": {
		broker: extended,
		account: ACCOUNT,
		symbol: "USDC",
		chain: "ARC",
		amountAtoms: "5000000",
		sources: (disagrees) =>
			sources(disagrees ? { arc: { arcPerpsContract: EURC } } : {}),
	},
});

/** Runs the handlers with the venue joined to the registry. */
async function run(
	action: typeof Action.PrepareDeposit | typeof Action.Deposit,
	symbol: string,
	payload: Record<string, string>,
	broker = extended(),
) {
	const registered = DEPOSIT_VENUES.extended;
	DEPOSIT_VENUES.extended = { name: "extended", ...venue };
	try {
		const fixture = createActionContext(action, broker, {
			symbol,
			payload,
			policy: testPolicy({ deposit: {} }),
		});
		fixture.ctx.cex = "extended";
		fixture.ctx.normalizedCex = "extended";
		await (action === Action.Deposit ? handleDeposit : handlePrepareDeposit)(
			fixture.ctx,
		);
		expect(fixture.getCallbackCount()).toBe(1);
		return fixture;
	} finally {
		if (registered) DEPOSIT_VENUES.extended = registered;
		else delete DEPOSIT_VENUES.extended;
	}
}

const prepare = (
	symbol = "USDC",
	amountAtoms = "5000000",
	{ chain = "ARC", broker = extended() } = {},
) => run(Action.PrepareDeposit, symbol, { chain, amountAtoms }, broker);

const salt = (plan: { call: { args: string[] } }) =>
	plan.call.args[3] as string;

describe("PrepareDeposit for Extended", () => {
	test("approves the exact amount and deposits to the API key's position", async () => {
		const { requests } = sources();
		const result = (await prepare()).getResult();
		expect(result).toMatchObject({
			venue: "extended",
			method: "perp-settlement-deposit",
			sourceChain: "eip155:5042",
			asset: { address: USDC, symbol: "USDC", decimals: 6 },
			to: CONTRACT,
			approval: { token: USDC, spender: CONTRACT, amountAtoms: "5000000" },
			call: { valueAtoms: "0" },
			credit: {
				account: ACCOUNT,
				minimumAtoms: "5000000",
				maxFeeAtoms: "0",
				nativeFeeAtoms: null,
			},
			preconditions: { senderMustMatchAccount: true },
			confirmation: { action: "Deposit", params: { network: "ARC" } },
		});
		const [token, position, amount, saltArg] = result.call.args;
		expect(result.call.signature).toBe(
			"deposit(address,uint32,uint256,bytes32)",
		);
		expect([token, position, amount]).toEqual([USDC, POSITION, "5000000"]);
		expect(BigInt(saltArg)).toBeGreaterThan(0n);
		expect(BigInt(saltArg)).toBeLessThan(
			(1n << 251n) + 17n * (1n << 192n) + 1n,
		);

		// The key goes only to Extended's account endpoints.
		for (const { url, headers } of requests) {
			expect(headers["x-api-key"]).toBe(
				url.startsWith(`${API}/user/`) ? "test-api-key" : undefined,
			);
			if (url.startsWith(API)) expect(headers["user-agent"]).toBeDefined();
			expect(url).not.toContain("bridge");
		}
	});

	test("takes another salt once the contract has registered one", async () => {
		const used = new Set<string>();
		sources({ used });
		const next = async () => {
			const found = salt((await prepare()).getResult());
			expect(used.has(found)).toBe(false);
			expect(salt((await prepare()).getResult())).toBe(found);
			used.add(found);
		};
		for (let deposit = 0; deposit < 9; deposit++) await next();
		expect(used.size).toBe(9);
	});

	test.each([
		["cirBTC", "6000", "0x171a4217b86a807a64eb94757db6849fb4bdbaa0"],
		["WETH", "2000000000000000", WETH],
		["EURC", "5000000", EURC],
		["XTEN", "1000000", "0x10dedcbc9601aec2a941edbb4d13fca7fc820f38"],
	])("prepares %s", async (symbol, amount, token) => {
		sources();
		expect((await prepare(symbol, amount)).getResult()).toMatchObject({
			asset: { address: token, symbol },
			credit: { minimumAtoms: amount },
		});
	});

	test.each([
		["USDC", "4999999", "deposit_amount_below_minimum"],
		["cirBTC", "5999", "deposit_amount_below_minimum"],
		["WETH", "1999999999999999", "deposit_amount_below_minimum"],
		// The contract drops what is below its quantum of 10^12.
		["WETH", "2000000000000001", "deposit_amount"],
		// The cap of EURC counts what the contract and its custody already hold.
		["EURC", "10000000000000", "deposit_amount_above_maximum"],
	])("refuses %s of %s atoms", async (symbol, amount, error) => {
		sources();
		const fixture = await prepare(symbol, amount);
		expect(fixture.getError()?.message).toContain(error);
		expect(fixture.getResponse()).toBeNull();
	});

	test.each([
		["another network", "USDC", "BSC"],
		["a CCTP source chain", "USDC", "ETHEREUM"],
		["a token Extended does not take", "USDT", "ARC"],
		["a bridged token", "USDC.e", "ARC"],
		["a dropped token", "WBTC", "ARC"],
	])("refuses %s before it reads", async (_, symbol, chain) => {
		const { requests } = sources();
		const fixture = await prepare(symbol, "5000000", { chain });
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported",
		);
		expect(requests).toEqual([]);
	});

	test("refuses the testnet before it reads", async () => {
		const { requests } = sources();
		const broker = extended();
		broker.isSandboxModeEnabled = true;
		const fixture = await prepare("USDC", "5000000", { broker });
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported",
		);
		expect(requests).toEqual([]);
	});

	test("needs the configured wallet address", async () => {
		const { requests } = sources();
		const fixture = await prepare("USDC", "5000000", { broker: configured() });
		expect(fixture.getError()?.message).toContain("no wallet address");
		expect(requests).toEqual([]);
	});

	test.each<[string, Replies, string]>([
		[
			"the API key's wallet is another one",
			{ client: { evmWalletAddress: EURC } },
			"deposit_address_mismatch",
		],
		[
			"the API key belongs to a Starknet wallet",
			{ client: { evmWalletAddress: undefined } },
			"deposit_address_mismatch",
		],
		[
			"the account is blocked",
			{ account: { status: "BLOCKED" } },
			"is not ACTIVE",
		],
		[
			"the wallet's client is blocked",
			{ client: { status: "BLOCKED" } },
			"is not ACTIVE",
		],
		[
			"the wallet has not passed the compatibility check",
			{ client: { walletCheckPassed: undefined } },
			"compatibility check",
		],
		["the API key is refused", { keyStatus: 401 }, "observation_unavailable"],
		[
			"the position is missing",
			{ account: { l2Vault: undefined } },
			"observation_unavailable",
		],
		[
			"the position is not a uint32",
			{ account: { l2Vault: 2 ** 32 } },
			"not a uint32",
		],
		[
			"Extended names another contract",
			{ arc: { arcPerpsContract: EURC } },
			"another deposit contract",
		],
		[
			"Extended names another chain",
			{ arc: { chainId: 1 } },
			"another deposit contract",
		],
		[
			"Extended lists another token",
			{ asset: ["USD", { arcAddress: EURC }] },
			"another token or other decimals",
		],
		[
			"Extended lists other decimals",
			{ asset: ["USD", { l1Resolution: 100 }] },
			"another token or other decimals",
		],
		[
			"Extended has switched the asset off",
			{ asset: ["USD", { isActive: false }] },
			"does not take USDC deposits now",
		],
		[
			"the contract holds another asset id",
			{ reads: registry(USDC, 1, 2n) },
			"disagree on USDC",
		],
		[
			"the contract holds another token",
			{ reads: registry(USDC, 2, BigInt(EURC)) },
			"does not hold USDC",
		],
		[
			"the contract has switched the asset off",
			{ reads: registry(USDC, 6, 0n) },
			"does not take USDC deposits now",
		],
		[
			"the contract's asset takes no deposit",
			{ reads: registry(USDC, 5, 2n) },
			"does not take USDC deposits now",
		],
		[
			"the contract has paused the asset",
			{ reads: { [readKey("0x7d7f57d2", 0n)]: word(1) } },
			"does not take USDC deposits now",
		],
		[
			"the token has other decimals",
			{ reads: { [`${USDC}:0x313ce567`]: word(18) } },
			"does not have 6 decimals",
		],
		[
			"the contract cannot be read",
			{ reads: { [readKey("0x49d6fd53", USDC)]: "0x" } },
			"observation_unavailable",
		],
	])("gives no plan when %s", async (_, replies, error) => {
		sources(replies);
		const fixture = await prepare();
		expect(fixture.getError()?.message).toContain(error);
		expect(fixture.getResponse()).toBeNull();
	});
});

const confirm = (payload: Record<string, string> = {}) =>
	run(Action.Deposit, "USDC", {
		recipientAddress: ACCOUNT,
		amount: AMOUNT,
		transactionHash: HASH,
		params: '{"network":"ARC"}',
		...payload,
	});

/** The recorded receipt with its DepositQueued event changed. */
function receipt(
	change: (log: { topics: string[]; data: string }) => unknown[],
) {
	const { logs } = recorded.deposit.receipt;
	return {
		...recorded.deposit.receipt,
		logs: logs.flatMap((log) =>
			log.address === CONTRACT ? change(log) : [log],
		),
	};
}

describe("Deposit on Extended", () => {
	test("is credited by the one record of the transaction", async () => {
		sources();
		expect((await confirm()).getResult()).toMatchObject({
			status: "credited",
			observedAmount: 449.98134,
			observedAddress: ACCOUNT,
			creditedAt: record.time,
			raw: record,
		});
	});

	test("reads the history to the transaction, with cursors past 2^53", async () => {
		const other = { ...record, transactionHash: `0x${"2".repeat(64)}` };
		const { requests } = sources({
			history: [
				page([other], "1951255127004282881"),
				page([record], "1951255127004282880"),
				page([{ ...other, time: BLOCK_TIME - 2 * 86_400_000 }], "5"),
				page([record], "4"),
			],
		});
		expect((await confirm()).getResult().status).toBe("credited");
		const history = requests
			.filter(({ url }) => url.includes("assetOperations"))
			.map(({ url }) => new URL(url).search);
		expect(history).toEqual([
			"?type=DEPOSIT",
			"?type=DEPOSIT&cursor=1951255127004282881",
			"?type=DEPOSIT&cursor=1951255127004282880",
		]);
	});

	test("fails when the history does not end", async () => {
		sources({
			history: Array.from({ length: 41 }, (_, index) =>
				page([record], String(index + 1)),
			),
		});
		expect((await confirm()).getError()?.message).toContain(
			"deposit_observation_unavailable",
		);
	});

	test.each([
		["no record", [], "not_found"],
		["another account's record", [{ ...record, accountId: 1 }], "not_found"],
		["another asset's record", [{ ...record, asset: 427 }], "not_found"],
		[
			"another transaction's record",
			[{ ...record, transactionHash: `0x${"2".repeat(64)}` }],
			"not_found",
		],
		["a withdrawal", [{ ...record, type: "WITHDRAWAL" }], "not_found"],
		["a created record", [{ ...record, status: "CREATED" }], "pending"],
		["a record in progress", [{ ...record, status: "IN_PROGRESS" }], "pending"],
		["two matching records", [record, { ...record, id: "2" }], "pending"],
	])("is not credited with %s", async (_, records, status) => {
		sources({ history: [page(records)] });
		expect((await confirm()).getResult().status).toBe(status);
	});

	test("does not call a rejected deposit final", async () => {
		sources({
			history: [
				page([
					{
						...record,
						status: "REJECTED",
						statusReason: "WALLET_SCREENING_FAILED",
					},
				]),
			],
		});
		const result = (await confirm()).getResult();
		expect(result.status).toBe("pending");
		expect(result.reason).toBe(
			"The venue reports the deposit as failed; check before sending again",
		);
	});

	test("finds nothing before the transaction is mined", async () => {
		sources({ receipt: null });
		expect((await confirm()).getResult().status).toBe("not_found");
	});

	test("is pending when two events of the transaction match", async () => {
		sources({ receipt: receipt((log) => [log, log]) });
		expect((await confirm()).getResult().status).toBe("pending");
	});

	test.each<[string, Replies, Record<string, string>, string]>([
		["another amount", {}, { amount: "449" }, "deposit_amount_mismatch"],
		[
			"a failed transaction",
			{ receipt: { ...recorded.deposit.receipt, status: "0x0" } },
			{},
			"deposit_transaction_failed",
		],
		[
			"a deposit for another position",
			{ account: { l2Vault: POSITION + 1 } },
			{},
			"deposit_address_mismatch",
		],
		[
			"a plain transfer",
			{ receipt: receipt(() => []) },
			{},
			"deposit_address_mismatch",
		],
		[
			"a deposit by another sender",
			{
				receipt: receipt(({ topics: [topic, hash, , position], data }) => [
					{
						address: CONTRACT,
						topics: [topic, hash, word(BigInt(EURC)), position],
						data,
					},
				]),
			},
			{},
			"deposit_address_mismatch",
		],
	])("refuses %s", async (_, replies, claim, error) => {
		sources(replies);
		const fixture = await confirm(claim);
		expect(fixture.getError()?.code).toBe(grpc.status.FAILED_PRECONDITION);
		expect(fixture.getError()?.message).toStartWith(error);
	});
});
