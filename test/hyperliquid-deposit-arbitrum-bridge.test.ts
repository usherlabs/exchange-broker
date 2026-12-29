import { afterEach, describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import recorded from "./fixtures/hyperliquid-deposit/arbitrum-bridge.json";
import {
	confirmDeposit,
	json,
	MAINNET_INFO_URL,
	stubSources,
	TESTNET_INFO_URL,
} from "./hyperliquid-deposit-fixtures";

const { mainnet, testnet, cctp } = recorded;
const MAINNET_ARBITRUM_RPC = "https://arb1.arbitrum.io/rpc";
const TESTNET_ARBITRUM_RPC = "https://sepolia-rollup.arbitrum.io/rpc";
const CCTP_MESSAGES_URL = `https://iris-api.circle.com/v2/messages/3?transactionHash=${cctp.transactionHash}`;

let restore = () => {};
afterEach(() => restore());

type Source = {
	receipt: { blockNumber: string; logs: unknown[] } | null;
	block: { timestamp: string };
	ledger: unknown[];
};

function sources(source: Source) {
	const stub = stubSources(({ url, body }) => {
		if (url === MAINNET_ARBITRUM_RPC || url === TESTNET_ARBITRUM_RPC) {
			return json({
				jsonrpc: "2.0",
				id: 1,
				result:
					body?.method === "eth_getTransactionReceipt"
						? source.receipt
						: source.block,
			});
		}
		if (url === MAINNET_INFO_URL || url === TESTNET_INFO_URL) {
			return json(source.ledger);
		}
		return url === CCTP_MESSAGES_URL ? json(cctp.messages) : undefined;
	});
	restore = stub.restore;
	return stub.requests;
}

const confirm = (amount = "9.99", account = mainnet.account) =>
	confirmDeposit(account, "USDC", "ARBITRUM", {
		amount,
		transactionHash: mainnet.transactionHash,
	});

describe("Deposit of USDC from Arbitrum", () => {
	test("confirms a bridge deposit by its hash, without since", async () => {
		const requests = sources(mainnet);
		expect((await confirm()).getResult()).toMatchObject({
			status: "credited",
			brokerNetworkId: "ARBITRUM",
			observedAmount: 9.99,
			raw: mainnet.ledger[0],
		});
		expect(requests.some(({ url }) => url.includes("circle.com"))).toBe(false);
	});

	test("confirms a testnet bridge deposit", async () => {
		const requests = sources(testnet);
		const fixture = await confirmDeposit(
			testnet.account,
			"USDC",
			"ARBITRUM_SEPOLIA",
			{ amount: "5.000001", transactionHash: testnet.transactionHash },
			true,
		);
		expect(fixture.getResult()).toMatchObject({
			status: "credited",
			observedAmount: 5.000001,
		});
		expect(new Set(requests.map(({ url }) => url))).toEqual(
			new Set([TESTNET_ARBITRUM_RPC, TESTNET_INFO_URL]),
		);
	});

	test("confirms a CCTP burn through Circle", async () => {
		sources(cctp);
		const fixture = await confirmDeposit(cctp.account, "USDC", "ARBITRUM", {
			amount: "5549.77",
			transactionHash: cctp.transactionHash,
			since: String(Number(cctp.block.timestamp) * 1000),
		});
		expect(fixture.getResult()).toMatchObject({
			status: "credited",
			observedAmount: 5549.57,
		});
	});

	test.each([
		["nothing", []],
		["another transaction", [{ ...mainnet.ledger[0], hash: "0x02" }]],
		[
			"another amount",
			[{ ...mainnet.ledger[0], delta: { type: "deposit", usdc: "9.0" } }],
		],
	])("is pending when the ledger has %s", async (_name, ledger) => {
		sources({ ...mainnet, ledger });
		expect((await confirm()).getResult()).toMatchObject({
			status: "pending",
			raw: null,
		});
	});

	test("is not found when Arbitrum does not know the transaction", async () => {
		sources({ ...mainnet, receipt: null });
		expect((await confirm()).getResult()).toMatchObject({
			status: "not_found",
		});
	});

	test("does not choose when the transaction is both a bridge deposit and a burn", async () => {
		sources({
			...mainnet,
			receipt: {
				...mainnet.receipt,
				logs: [...mainnet.receipt.logs, ...cctp.receipt.logs],
			},
		});
		expect((await confirm()).getResult()).toMatchObject({
			status: "pending",
			reason: expect.stringContaining("ambiguous"),
		});
	});

	test.each([
		[
			"amount",
			"10",
			mainnet.account,
			"deposit_amount_mismatch: expected 10, observed 9.99",
		],
		["account", "9.99", testnet.account, "deposit_address_mismatch: "],
	])("refuses another %s", async (_name, amount, account, message) => {
		sources(mainnet);
		const fixture = await confirm(amount, account);
		expect(fixture.getError()?.code).toBe(grpc.status.FAILED_PRECONDITION);
		expect(fixture.getError()?.message).toStartWith(message);
	});
});
