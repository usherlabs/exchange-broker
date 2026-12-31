import { afterEach, describe, expect, test } from "bun:test";
import { matchRecordWithoutHash } from "../src/helpers/deposit-credit";
import { EVM_CHAINS } from "../src/helpers/deposit-source";
import { json, stubSources } from "./hyperliquid-deposit-fixtures";

const HASH = `0x${"1".repeat(64)}`;
const MINED = 1_800_000_000_000;

let restore = () => {};
afterEach(() => restore());

function chain(receipt: { status: string } | null) {
	restore = stubSources(({ body }) =>
		json({
			jsonrpc: "2.0",
			id: 1,
			result:
				body?.method === "eth_getBlockByNumber"
					? { timestamp: `0x${(MINED / 1000).toString(16)}` }
					: receipt && { ...receipt, blockNumber: "0x1", logs: [] },
		}),
	).restore;
}

const match = (records: { amount: string; time: number }[], sent = ["5"]) =>
	matchRecordWithoutHash(
		EVM_CHAINS[1],
		{ recipientAddress: "", amount: 5, transactionHash: HASH, params: {} },
		{
			sent: () => sent,
			records: async () => records,
			amountOf: (record) => record.amount,
			timeOf: (record) => record.time,
		},
	);

const record = { amount: "5.0", time: MINED };
const succeeded = { status: "0x1" };

describe("a venue whose records name no transaction", () => {
	test("matches the one record made since the transaction", async () => {
		chain(succeeded);
		const earlier = { ...record, time: MINED - 1 };
		expect(await match([earlier, record])).toEqual({ record });
	});

	test.each([
		["two records match", succeeded, [record, record], ["5"], "pending"],
		["there is no record", succeeded, [], ["5"], "pending"],
		["the transaction failed", { status: "0x0" }, [record], ["5"], "pending"],
		["the transaction is unknown", null, [record], ["5"], "not_found"],
		[
			"the transaction sent another amount",
			succeeded,
			[record],
			["6"],
			"mismatch",
		],
	])("confirms nothing when %s", async (_, receipt, records, sent, status) => {
		chain(receipt);
		expect(await match(records, sent)).toMatchObject({ credit: { status } });
	});
});
