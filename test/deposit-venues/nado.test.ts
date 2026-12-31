import { afterEach, describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import type { Exchange } from "ccxt";
import { handleDeposit } from "../../src/handlers/execute-action/deposit";
import { handlePrepareDeposit } from "../../src/handlers/execute-action/prepare-deposit";
import { createBroker } from "../../src/helpers/broker";
import { Action } from "../../src/helpers/constants";
import {
	DEPOSIT_VENUES,
	type DepositVenueEntry,
} from "../../src/helpers/deposit-venues/index";
import { nado as venue } from "../../src/helpers/deposit-venues/nado";
import { describeDepositVenue } from "../deposit-conformance";
import recorded from "../fixtures/nado-deposit/mainnet.json";
import { json, stubSources } from "../hyperliquid-deposit-fixtures";
import { createActionContext, testPolicy } from "../order-bounds-fixtures";

/**
 * Replies recorded from Nado's gateway and archive and from Ink's public RPC,
 * mainnet and testnet, with two public deposits of one public account:
 * 150.099925 USDT0 and 0.216078 WETH. Tests answer from these and never open a
 * connection.
 */

const ACCOUNT = recorded.account;
const OTHER = "0x00000000000000000000000000000000000000a1";
const ENDPOINT = "0x05ec92d78ed421f3d3ada77ffde167106565974e";
const CLEARINGHOUSE = "0xd218103918c19d0a10cf35300e4cfafbd444c5fe";
const SPOT_ENGINE = "0xfcd94770b95fd9cc67143132bb172eb17a0907fe";
const USDT0 = "0x0200c29006150606b650577bbe7b6248f58470c1";
const WETH = "0x4200000000000000000000000000000000000006";
const NAME = "64656661756c740000000000";
const SUBACCOUNT = `${ACCOUNT}${NAME}`;
const DEPOSIT = recorded.deposits.usdt0;
const HASH = DEPOSIT.transactionHash;
const WETH_DEPOSIT = recorded.deposits.weth;

const word = (value: bigint | string) =>
	`0x${BigInt(value).toString(16).padStart(64, "0")}`;
const priceCall = (productId: number) =>
	`${ENDPOINT} 0x368e4686${word(BigInt(productId)).slice(2)}`;
const tokenCall = (productId: number) =>
	`${SPOT_ENGINE} 0x45be7ed6${word(BigInt(productId)).slice(2)}`;

type HistoryEvent = (typeof DEPOSIT.events.events)[number];
type History = { events: HistoryEvent[]; txs: typeof DEPOSIT.events.txs };

type Replies = {
	/** Replaces recorded eth_call results, keyed by "contract data". */
	calls?: Record<string, string>;
	contracts?: { chain_id?: string; endpoint_addr?: string };
	assets?: typeof recorded.assets;
	unknownAccount?: boolean;
	subaccount?: string;
	history?: History;
	/** Events per answer, however many were asked for. */
	pageSize?: number;
	transaction?: Partial<typeof DEPOSIT.transaction> | null;
	receipt?: Partial<typeof DEPOSIT.receipt> | null;
};

/** Every source that a Nado deposit reads. */
function stubNadoSources(replies: Replies = {}) {
	const deposits = [DEPOSIT, WETH_DEPOSIT];
	return stubSources(({ url, body }) => {
		const testnet = url.includes(".test.nado.xyz") || url.includes("sepolia");
		const data = testnet ? recorded.testnet : recorded;
		const gateway = `https://gateway.${testnet ? "test" : "prod"}.nado.xyz`;
		if (url === `${gateway}/v1/query?type=contracts`) {
			return json({
				...data.contracts,
				data: { ...data.contracts.data, ...replies.contracts },
			});
		}
		if (url === `${gateway}/v2/assets`) {
			return json(replies.assets ?? data.assets);
		}
		if (url === `${gateway}/v1/query?type=all_products`) {
			return json(data.allProducts);
		}
		const prefix = `${gateway}/v1/query?type=subaccount_info&subaccount=`;
		if (url.startsWith(prefix)) {
			const subaccount = url.slice(prefix.length);
			const info = replies.unknownAccount
				? recorded.subaccountInfoUnknown
				: recorded.subaccountInfo;
			return json({
				...info,
				data: {
					...info.data,
					subaccount: replies.subaccount ?? subaccount,
					...(testnet && { exists: false }),
				},
			});
		}
		if (url === "https://archive.prod.nado.xyz/v1") {
			const { events: query } = body as {
				events: { product_ids: number[]; idx?: string };
			};
			const recordedHistory: History =
				replies.history ??
				(deposits.find((entry) => entry.productId === query.product_ids[0])
					?.events as History);
			const events = recordedHistory.events
				.filter(
					(event) =>
						query.idx === undefined ||
						BigInt(event.submission_idx) <= BigInt(query.idx),
				)
				.slice(0, replies.pageSize);
			const indexes = new Set(events.map((event) => event.submission_idx));
			return json({
				events,
				txs: recordedHistory.txs.filter((tx) => indexes.has(tx.submission_idx)),
			});
		}
		if (url.startsWith("https://rpc-gel")) {
			const { method, params } = body as { method: string; params: unknown[] };
			const answer = (result: unknown) =>
				json({ jsonrpc: "2.0", id: 1, result });
			if (method === "eth_call") {
				const [{ to, data: input }] = params as [{ to: string; data: string }];
				const key = `${to} ${input}`;
				const calls: Record<string, string> = {
					...data.calls,
					...replies.calls,
				};
				return calls[key] === undefined ? undefined : answer(calls[key]);
			}
			const deposit = deposits.find(
				(entry) => entry.transactionHash === params[0],
			);
			if (method === "eth_blockNumber") {
				return answer(
					`0x${(Number(DEPOSIT.receipt.blockNumber) + 100_000).toString(16)}`,
				);
			}
			if (method === "eth_getLogs") {
				const [{ address, topics }] = params as [
					{ address: string; topics: string[] },
				];
				return answer(
					deposits.flatMap((entry) =>
						entry.receipt.logs
							.filter(
								(log) =>
									log.address.toLowerCase() === address &&
									topics.every((topic, i) => log.topics[i] === topic),
							)
							.map(({ data }) => ({
								data,
								transactionHash: entry.transactionHash,
							})),
					),
				);
			}
			if (method === "eth_getTransactionByHash") {
				return answer(
					replies.transaction === null || !deposit
						? null
						: { ...deposit.transaction, ...replies.transaction },
				);
			}
			if (method === "eth_getTransactionReceipt") {
				return answer(
					replies.receipt === null || !deposit
						? null
						: { ...deposit.receipt, ...replies.receipt },
				);
			}
			// A block a second, around the deposits'.
			if (method === "eth_getBlockByNumber") {
				const block = Number(params[0]);
				const [near] = [...deposits].sort(
					(a, b) =>
						Math.abs(Number(a.receipt.blockNumber) - block) -
						Math.abs(Number(b.receipt.blockNumber) - block),
				);
				const seconds =
					Number(near?.block.timestamp) +
					block -
					Number(near?.receipt.blockNumber);
				return answer({ timestamp: `0x${seconds.toString(16)}` });
			}
		}
		return undefined;
	});
}

function nado(): Exchange {
	const broker = createBroker("nado", {
		apiKey: ACCOUNT,
		apiSecret: `0x${"11".repeat(32)}`,
	});
	if (!broker) throw new Error("no nado broker");
	return broker;
}

describeDepositVenue("nado", venue, {
	"deposit-collateral": {
		broker: nado,
		account: ACCOUNT,
		symbol: "USDT0",
		chain: "INK",
		amountAtoms: "5000000",
		sources: (disagrees) =>
			stubNadoSources(
				disagrees ? { calls: { [tokenCall(0)]: word(WETH) } } : {},
			),
	},
});

let restore = () => {};
let registered: DepositVenueEntry | undefined;
afterEach(() => {
	restore();
	if (registered) DEPOSIT_VENUES.nado = registered;
});

function sources(replies: Replies = {}) {
	restore();
	const stub = stubNadoSources(replies);
	restore = stub.restore;
	return stub.requests;
}

async function run(
	action: typeof Action.PrepareDeposit | typeof Action.Deposit,
	symbol: string,
	payload: Record<string, string>,
	broker = nado(),
) {
	registered = DEPOSIT_VENUES.nado;
	DEPOSIT_VENUES.nado = { name: "Nado", ...venue };
	const fixture = createActionContext(action, broker, {
		symbol,
		payload,
		policy: testPolicy({ deposit: {} }),
	});
	await (action === Action.Deposit ? handleDeposit : handlePrepareDeposit)(
		fixture.ctx,
	);
	DEPOSIT_VENUES.nado = registered as DepositVenueEntry;
	expect(fixture.getCallbackCount()).toBe(1);
	return fixture;
}

const prepare = (
	symbol: string,
	amountAtoms: string,
	extra: Record<string, string> = {},
	broker = nado(),
) =>
	run(
		Action.PrepareDeposit,
		symbol,
		{ chain: "INK", amountAtoms, ...extra },
		broker,
	);

const confirm = (payload: Record<string, string> = {}, symbol = "USDT0") =>
	run(Action.Deposit, symbol, {
		recipientAddress: ACCOUNT,
		amount: "150.099925",
		transactionHash: HASH,
		params: '{"network":"INK"}',
		...payload,
	});

describe("PrepareDeposit for Nado", () => {
	test("approves the exact amount and calls depositCollateral", async () => {
		sources();
		const result = (await prepare("usdt0", "5000000")).getResult();
		expect(result).toMatchObject({
			venue: "nado",
			method: "deposit-collateral",
			sourceChain: "eip155:57073",
			asset: { address: USDT0, symbol: "USDT0", decimals: 6 },
			kind: "evm-contract-call",
			to: ENDPOINT,
			approval: { token: USDT0, spender: ENDPOINT, amountAtoms: "5000000" },
			call: {
				signature: "depositCollateral(bytes12,uint32,uint128)",
				args: [`0x${NAME}`, 0, "5000000"],
				valueAtoms: "0",
			},
			credit: {
				account: ACCOUNT,
				balance: null,
				estimatedAtoms: "5000000",
				minimumAtoms: "5000000",
				maxFeeAtoms: "0",
			},
			preconditions: {
				accountKnown: true,
				senderMustMatchAccount: true,
				requiresBrokerTransfer: false,
			},
			confirmation: { action: "Deposit", params: { network: "INK" } },
		});
		expect(result.preconditions.warnings).toContain(
			"Never transfer the token to Nado's contracts; it would not be credited. Use depositCollateral().",
		);
	});

	test("takes no less than 5 USD on the first deposit and after it", async () => {
		for (const unknownAccount of [true, false]) {
			sources({ unknownAccount });
			const fixture = await prepare("USDT0", "4999999");
			expect(fixture.getError()?.message).toStartWith(
				"deposit_amount_below_minimum",
			);
			expect(fixture.getResponse()).toBeNull();
		}
	});

	test("warns that an account Nado has not seen is opened", async () => {
		sources({ unknownAccount: true });
		const result = (await prepare("USDT0", "5000000")).getResult();
		expect(result.preconditions.accountKnown).toBe(false);
		expect(result.preconditions.warnings).toContain(venue.newAccountWarning);
	});

	test("values the minimum at the Endpoint's price, rounded up", async () => {
		// 3 USD an ether: 5 USD is 1.666... ether.
		const calls = { [priceCall(3)]: word(3n * 10n ** 18n) };
		const least = "1666666666666666667";
		sources({ calls });
		const below = await prepare("WETH", "1666666666666666666");
		expect(below.getError()?.message).toStartWith(
			"deposit_amount_below_minimum",
		);
		sources({ calls });
		const result = (await prepare("WETH", least)).getResult();
		expect(result).toMatchObject({
			asset: { address: WETH, symbol: "WETH", decimals: 18 },
			call: { args: [`0x${NAME}`, 3, least] },
			credit: { minimumAtoms: least },
		});
	});

	test.each([
		["no price", 0n],
		["a negative price", (1n << 256n) - 1n],
	])("refuses a product with %s", async (_, price) => {
		sources({ calls: { [priceCall(3)]: word(price) } });
		const fixture = await prepare("WETH", "1000000000000000000");
		expect(fixture.getError()?.message).toContain("no price");
		expect(fixture.getResponse()).toBeNull();
	});

	test.each([
		// Native ether is taken only by the direct deposit address.
		"ETH",
		// The vault's share token.
		"NLP",
		// Listed as a perp, not a token.
		"AAPL-PERP",
		"DOGE",
	])("refuses a deposit of %s", async (symbol) => {
		sources();
		const fixture = await prepare(symbol, "1000000000000000000");
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported",
		);
		expect(fixture.getResponse()).toBeNull();
	});

	test("refuses an asset whose deposits Nado has closed", async () => {
		sources({
			assets: recorded.assets.map((asset) => ({
				...asset,
				can_deposit: false,
			})),
		});
		const fixture = await prepare("USDT0", "5000000");
		expect(fixture.getError()?.message).toContain("closed deposits");
		expect(fixture.getResponse()).toBeNull();
	});

	test.each([
		"ETHEREUM",
		"ARBITRUM",
		"INK_TESTNET",
	])("refuses a deposit sent on %s before it reads", async (chain) => {
		const requests = sources();
		const fixture = await prepare("USDT0", "5000000", { chain });
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported",
		);
		expect(requests).toEqual([]);
	});

	test.each([
		{ method: "direct-deposit" },
		{ subaccount: "other" },
		{ isolated: "true" },
	])("offers no other route or subaccount: %o", async (params) => {
		const requests = sources();
		const fixture = await prepare("USDT0", "5000000", {
			params: JSON.stringify(params),
		});
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported",
		);
		expect(requests).toEqual([]);
	});

	test.each([
		["another Endpoint", { contracts: { endpoint_addr: OTHER } }],
		["another chain", { contracts: { chain_id: "1" } }],
		["another subaccount", { subaccount: `${OTHER}${NAME}` }],
		[
			"a Clearinghouse of another Endpoint",
			{ calls: { [`${CLEARINGHOUSE} 0xaed8e967`]: word(OTHER) } },
		],
		["no token", { calls: { [tokenCall(0)]: word(0n) } }],
	] satisfies [
		string,
		Replies,
	][])("gives no plan when a source names %s", async (_, replies) => {
		sources(replies);
		const fixture = await prepare("USDT0", "5000000");
		expect(fixture.getError()).not.toBeNull();
		expect(fixture.getResponse()).toBeNull();
	});

	test("prepares nothing for credentials that came with the request", async () => {
		const metadata = new grpc.Metadata();
		metadata.set("api-key", OTHER);
		metadata.set("api-secret", `0x${"11".repeat(32)}`);
		const broker = createBroker("nado", metadata) as Exchange;
		const requests = sources();
		const fixture = await prepare("USDT0", "5000000", {}, broker);
		expect(fixture.getError()?.message).toContain("configured account");
		expect(requests).toEqual([]);
	});

	test("prepares a testnet deposit on Ink Sepolia", async () => {
		const broker = nado();
		broker.setSandboxMode(true);
		sources();
		const result = (
			await prepare("USDT0", "5000000", { chain: "INK_TESTNET" }, broker)
		).getResult();
		expect(result).toMatchObject({
			sourceChain: "eip155:763373",
			asset: { address: "0x60f50f902b2e91aef7d6c700eb22599e297fa86f" },
			to: "0x698d87105274292b5673367dec81874ce3633ac2",
		});
	});
});

/** A record of a USDT0 deposit at the time, in seconds after the transaction. */
function record(
	submissionIdx: string,
	seconds: number,
	change: bigint,
	overrides: Partial<HistoryEvent> = {},
) {
	const [sample] = DEPOSIT.events.events as [HistoryEvent];
	const balance = (amount: bigint) => ({
		spot: { product_id: 0, balance: { amount: String(amount) } },
	});
	return {
		event: {
			...sample,
			submission_idx: submissionIdx,
			pre_balance: balance(10n ** 18n),
			post_balance: balance(10n ** 18n + change),
			...overrides,
		},
		tx: {
			tx: "execute_slow_mode",
			submission_idx: submissionIdx,
			timestamp: String(Number(BigInt(DEPOSIT.block.timestamp)) + seconds),
		},
	};
}

const history = (...records: ReturnType<typeof record>[]): History => ({
	events: records.map(({ event }) => event),
	txs: records.map(({ tx }) => tx),
});

/** What Nado's balance rose by for the recorded 150.099925 USDT0. */
const CHANGE = 150099924999999999999n;

describe("Deposit for Nado", () => {
	test("reports the recorded deposit of USDT0 as credited", async () => {
		sources();
		const result = (await confirm()).getResult();
		expect(result).toMatchObject({
			status: "credited",
			observedAmount: 150.099925,
			creditedAt: (Number(BigInt(DEPOSIT.block.timestamp)) + 3) * 1000,
		});
	});

	test("reports the recorded deposit of WETH as credited", async () => {
		sources();
		const fixture = await confirm(
			{ amount: "0.216078", transactionHash: WETH_DEPOSIT.transactionHash },
			"WETH",
		);
		expect(fixture.getResult()).toMatchObject({
			status: "credited",
			observedAmount: 0.216078,
		});
	});

	test("reads the history to its end", async () => {
		const requests = sources({
			pageSize: 1,
			history: history(record("30", 20, 10n ** 18n), record("20", 3, CHANGE)),
		});
		expect((await confirm()).getResult().status).toBe("credited");
		expect(requests.filter(({ url }) => url.includes("archive"))).toHaveLength(
			3,
		);
	});

	test("stops reading at a deposit older than the transaction", async () => {
		const requests = sources({
			pageSize: 1,
			history: history(
				record("30", 3, CHANGE),
				record("20", -5_000, CHANGE),
				record("10", -6_000, CHANGE),
			),
		});
		expect((await confirm()).getResult().status).toBe("credited");
		expect(requests.filter(({ url }) => url.includes("archive"))).toHaveLength(
			2,
		);
	});

	test.each([
		["no record", history()],
		["only an older record", history(record("1", -60, CHANGE))],
		[
			"a record of another amount",
			history(record("1", 3, CHANGE - 10n ** 12n)),
		],
		[
			"a record of an isolated subaccount",
			history(record("1", 3, CHANGE, { isolated: true })),
		],
	])("is pending with %s", async (_, records) => {
		sources({ history: records });
		expect((await confirm()).getResult()).toMatchObject({
			status: "pending",
			reason: "The venue has no record of the deposit yet",
		});
	});

	test("is pending when two records match", async () => {
		sources({
			history: history(record("2", 60, CHANGE), record("1", 3, CHANGE)),
		});
		expect((await confirm()).getResult()).toMatchObject({
			status: "pending",
			reason: expect.stringContaining("cannot be told apart"),
		});
	});

	test("is pending when the transaction deposits the amount twice", async () => {
		const { logs } = DEPOSIT.receipt;
		sources({ receipt: { logs: [...logs, ...logs] } });
		expect((await confirm()).getResult().status).toBe("pending");
	});

	test("is pending when the transaction failed", async () => {
		sources({ receipt: { status: "0x0", logs: [] } });
		expect((await confirm()).getResult()).toMatchObject({
			status: "pending",
			reason: "The transaction did not succeed",
		});
	});

	test("finds no transaction that Ink does not have", async () => {
		sources({ transaction: null, receipt: null });
		expect((await confirm()).getResult().status).toBe("not_found");
	});

	test.each([
		["a plain transfer to the Endpoint", DEPOSIT.receipt.logs.slice(0, 1)],
		["a transaction with no transfer", []],
	])("takes %s for no deposit", async (_, logs) => {
		// A record of the same amount must not stand in for it.
		sources({ receipt: { logs }, transaction: { to: USDT0, input: "0x" } });
		const fixture = await confirm();
		expect(fixture.getError()?.message).toStartWith("deposit_address_mismatch");
	});

	test("refuses a deposit paid by another wallet", async () => {
		const logs = DEPOSIT.receipt.logs.map((log, index) =>
			index === 0
				? { ...log, topics: [log.topics[0] ?? "", word(OTHER), word(ENDPOINT)] }
				: log,
		);
		sources({ receipt: { logs } });
		const fixture = await confirm();
		expect(fixture.getError()?.message).toStartWith("deposit_address_mismatch");
	});

	const args = DEPOSIT.transaction.input.slice(74);
	const referral = (subaccount: string) =>
		`0x221f0939${subaccount.replace("0x", "")}${args}`;

	test.each([
		["another name", `0x8e5d588c${"6f74686572".padEnd(64, "0")}${args}`],
		["another wallet", referral(`${OTHER}${NAME}`)],
	])("refuses a call that credits %s", async (_, input) => {
		sources({ transaction: { input } });
		const fixture = await confirm();
		expect(fixture.getError()?.message).toStartWith("deposit_address_mismatch");
		expect(fixture.getError()?.code).toBe(grpc.status.FAILED_PRECONDITION);
	});

	test("refuses another call of the Endpoint that moves the token", async () => {
		sources({ transaction: { input: `0x12345678${args}` } });
		const fixture = await confirm();
		expect(fixture.getError()?.message).toStartWith("deposit_address_mismatch");
	});

	test.each([
		["a call with a referral code", { input: referral(SUBACCOUNT) }],
		["a wallet contract's call", { to: OTHER, input: "0x1234" }],
	])("confirms %s", async (_, transaction) => {
		sources({ transaction });
		expect((await confirm()).getResult().status).toBe("credited");
	});

	test("refuses an amount that the transaction did not deposit", async () => {
		sources();
		const fixture = await confirm({ amount: "150" });
		expect(fixture.getError()?.message).toStartWith("deposit_amount_mismatch");
	});

	test.each([
		["another subaccount", { subaccount: `${OTHER}${NAME}` }],
		["another product", { product_id: 5 }],
		["another event", { event_type: "withdraw_collateral" }],
	])("does not confirm from a record of %s", async (_, overrides) => {
		sources({ history: history(record("1", 3, CHANGE, overrides)) });
		const fixture = await confirm();
		expect(fixture.getError()).not.toBeNull();
		expect(fixture.getResponse()).toBeNull();
	});

	test("does not confirm from more records than it reads", async () => {
		sources({
			pageSize: 1,
			history: history(
				...Array.from({ length: 60 }, (_, index) =>
					record(String(100 - index), 3, CHANGE),
				),
			),
		});
		const fixture = await confirm();
		expect(fixture.getError()).not.toBeNull();
		expect(fixture.getResponse()).toBeNull();
	});

	test("refuses a hash that is not an EVM one before it reads", async () => {
		const requests = sources();
		const fixture = await confirm({ transactionHash: "0x1" });
		expect(fixture.getError()?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(requests).toEqual([]);
	});
});
