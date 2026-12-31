import { afterEach, describe, expect, test } from "bun:test";
import {
	CREDIT_WINDOW_MS,
	matchRecordWithoutHash,
} from "../src/helpers/deposit-credit";
import { EVM_CHAINS } from "../src/helpers/deposit-source";
import { json, stubSources } from "./hyperliquid-deposit-fixtures";

/** A chain of one block a second, whose block number is its time in seconds. */
const NOW = 2_000_000;
const SEARCH_BLOCKS = 4_000;
const HOUR = 3_600;

type Deposit = { at: number; amount?: string; status?: string };

const hashOf = (at: number) => `0x${at.toString(16).padStart(64, "0")}`;

let restore = () => {};
afterEach(() => restore());

/**
 * Claims the deposit mined at `claimed`, against the deposits on chain and the
 * venue's records, both given as seconds after a common start.
 */
async function match(
	claimed: number,
	deposits: Deposit[],
	records: number[],
	amount = 5,
) {
	const start = 1_000_000;
	const mined = new Map(
		deposits.map((deposit) => [hashOf(start + deposit.at), deposit]),
	);
	restore();
	restore = stubSources(({ body }) => {
		const { method, params } = body as { method: string; params: string[] };
		const results: Record<string, () => unknown> = {
			eth_blockNumber: () => `0x${NOW.toString(16)}`,
			eth_getBlockByNumber: () => ({ timestamp: params[0] }),
			eth_getTransactionReceipt: () => {
				const deposit = mined.get(params[0] as string);
				return deposit
					? {
							status: deposit.status ?? "0x1",
							blockNumber: `0x${(start + deposit.at).toString(16)}`,
							logs: [],
						}
					: null;
			},
		};
		return json({ jsonrpc: "2.0", id: 1, result: results[method]?.() });
	}).restore;
	const result = await matchRecordWithoutHash(
		EVM_CHAINS[1],
		{
			recipientAddress: "",
			amount,
			transactionHash: hashOf(start + claimed),
			params: {},
		},
		{
			searchBlocks: SEARCH_BLOCKS,
			sent: async (hash) => [mined.get(hash)?.amount ?? "5.0"],
			candidates: async (from, to) =>
				[...mined]
					.filter(([, { at }]) => start + at >= from && start + at <= to)
					.map(([hash]) => hash),
			records: async (since) =>
				records
					.map((at) => (start + at) * 1000)
					.filter((time) => time >= since),
			timeOf: (time: number) => time,
		},
	);
	if ("credit" in result) return result.credit.status;
	return result.record / 1000 - start;
}

const window = CREDIT_WINDOW_MS / 1000;

describe("a venue whose records name no transaction", () => {
	test("matches the record made after the transaction", async () => {
		expect(await match(0, [{ at: 0 }], [-1, 9])).toBe(9);
	});

	test("keeps confirming a deposit after an equal one hours later", async () => {
		const deposits = [{ at: 0 }, { at: 2 * HOUR }];
		const records = [9, 2 * HOUR + 9];
		expect(await match(0, deposits, records)).toBe(9);
		expect(await match(2 * HOUR, deposits, records)).toBe(2 * HOUR + 9);
	});

	test("pairs equal deposits made close together in order", async () => {
		const deposits = [{ at: 0 }, { at: 3 }, { at: 30 }];
		const records = [9, 12, 39];
		expect(await match(0, deposits, records)).toBe(9);
		expect(await match(3, deposits, records)).toBe(12);
		expect(await match(30, deposits, records)).toBe(39);
	});

	test("credits the first while the second has no record yet", async () => {
		const deposits = [{ at: 0 }, { at: 30 }];
		expect(await match(0, deposits, [9])).toBe(9);
		expect(await match(30, deposits, [9])).toBe("pending");
	});

	test("credits neither when the one record could be either's", async () => {
		const deposits = [{ at: 0 }, { at: 30 }];
		expect(await match(0, deposits, [39])).toBe("pending");
		expect(await match(30, deposits, [39])).toBe("pending");
	});

	test("does not give a deposit without a record a later one's", async () => {
		const deposits = [{ at: 0 }, { at: 2 * HOUR }];
		expect(await match(0, deposits, [2 * HOUR + 9])).toBe("pending");
		expect(await match(2 * HOUR, deposits, [2 * HOUR + 9])).toBe(2 * HOUR + 9);
	});

	test("leaves a late record to the earlier deposit", async () => {
		// The record of the first comes after the window; the second has none.
		const deposits = [{ at: 0 }, { at: window - 240 }];
		const records = [window + 60];
		expect(await match(0, deposits, records)).toBe("pending");
		expect(await match(window - 240, deposits, records)).toBe("pending");
	});

	test("is pending when the venue has more records than the chain", async () => {
		expect(await match(0, [{ at: 0 }], [9, 20])).toBe("pending");
	});

	test("takes no record made later than the window", async () => {
		expect(await match(0, [{ at: 0 }], [window + 1])).toBe("pending");
	});

	test("is pending when equal deposits run past what was read", async () => {
		const deposits = Array.from({ length: 12 }, (_, i) => ({
			at: i * (window - 100),
		}));
		const claimed = (deposits.at(-1) as Deposit).at;
		const records = deposits.map(({ at }) => at + 9);
		expect(await match(claimed, deposits, records)).toBe("pending");
	});

	test.each([
		["the transaction failed", [{ at: 0, status: "0x0" }], 0, "pending"],
		["the transaction is unknown", [{ at: 0 }], 1, "not_found"],
		["it sent another amount", [{ at: 0, amount: "6" }], 0, "mismatch"],
	])("confirms nothing when %s", async (_, deposits, claimed, status) => {
		expect(await match(claimed, deposits, [9])).toBe(status);
	});
});
