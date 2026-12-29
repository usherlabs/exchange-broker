import { afterEach, describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import type { Exchange } from "ccxt";
import { handleDeposit } from "../src/handlers/execute-action/deposit";
import { handlePrepareDeposit } from "../src/handlers/execute-action/prepare-deposit";
import { createBroker } from "../src/helpers/broker";
import { Action } from "../src/helpers/constants";
import type { PolicyConfig } from "../src/types";
import recorded from "./fixtures/lighter-deposit/mainnet.json";
import { json, stubSources } from "./hyperliquid-deposit-fixtures";
import { createActionContext, testPolicy } from "./order-bounds-fixtures";

/**
 * Replies recorded from Lighter and Ethereum mainnet for one public deposit of
 * 24.535104 USDC, and from two other public accounts: one with ETH enabled as
 * margin, and one whose ETH deposit to perps Lighter did not credit. Tests
 * answer from these and never open a connection.
 */

const ACCOUNT = recorded.account;
const HASH = recorded.transactionHash;
const API = "https://mainnet.zklighter.elliot.ai/api/v1";
const RPC = "https://ethereum-rpc.publicnode.com";
const CONTRACT = "0x3b4d794a66304f130a4db8f2551b0070dfcf5ca7";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ETH_MINIMUM = "1000000000000000";

let restore = () => {};
afterEach(() => restore());

type Replies = {
	account?: "unknown";
	assetConfigs?: Record<string, string>;
	history?: Record<string, unknown>[];
	ethMargin?: boolean;
};

function sources(replies: Replies = {}) {
	const configs: Record<string, string> = {
		...recorded.assetConfigs,
		...replies.assetConfigs,
	};
	const indexes: Record<string, string> = recorded.tokenToAssetIndex;
	const stub = stubSources(({ url, body }) => {
		if (url === `${API}/layer1BasicInfo`) {
			return json(recorded.layer1BasicInfo);
		}
		if (url === `${API}/assetDetails`) return json(recorded.assetDetails);
		if (url === `${API}/accountsByL1Address?l1_address=${ACCOUNT}`) {
			return replies.account === "unknown"
				? json(recorded.accountNotFound, 400)
				: json(recorded.accountsByL1Address);
		}
		if (url.startsWith(`${API}/account?by=index&value=`)) {
			return json(
				replies.ethMargin
					? recorded.accountAssetsWithEthMargin
					: recorded.accountAssets,
			);
		}
		if (url.startsWith(`${API}/deposit/history?`)) {
			if (new URL(url).searchParams.has("cursor")) {
				return json(recorded.depositHistoryNextPage);
			}
			return json({
				...recorded.depositHistory,
				...(replies.history && { deposits: replies.history }),
			});
		}
		if (url === RPC) {
			const [{ data }] = body?.params as [{ data: string }];
			const argument = data.slice(10);
			return json({
				jsonrpc: "2.0",
				id: 1,
				result: data.startsWith("0xcd565e08")
					? configs[String(BigInt(`0x${argument}`))]
					: indexes[`0x${argument.slice(24)}`],
			});
		}
		return undefined;
	});
	restore = stub.restore;
	return stub.requests;
}

function lighter(): Exchange {
	const broker = createBroker("lighter", {
		apiKey: ACCOUNT,
		apiSecret: "unused",
	});
	if (!broker) throw new Error("no lighter broker");
	return broker;
}

async function run(
	action: typeof Action.PrepareDeposit | typeof Action.Deposit,
	symbol: string,
	payload: Record<string, string>,
	{ policy = testPolicy({ deposit: {} }), broker = lighter() } = {},
) {
	const fixture = createActionContext(action, broker, {
		symbol,
		payload,
		policy: policy as PolicyConfig,
	});
	fixture.ctx.cex = "lighter";
	fixture.ctx.normalizedCex = "lighter";
	await (action === Action.Deposit ? handleDeposit : handlePrepareDeposit)(
		fixture.ctx,
	);
	expect(fixture.getCallbackCount()).toBe(1);
	return fixture;
}

const prepare = (
	symbol: string,
	amountAtoms: string,
	extra: Record<string, string> = {},
) =>
	run(Action.PrepareDeposit, symbol, {
		chain: "ETHEREUM",
		amountAtoms,
		...extra,
	});

const confirm = (payload: Record<string, string> = {}) =>
	run(Action.Deposit, "USDC", {
		recipientAddress: ACCOUNT,
		amount: "24.535104",
		transactionHash: HASH,
		params: '{"network":"ETHEREUM"}',
		...payload,
	});

describe("PrepareDeposit for Lighter", () => {
	test("approves the exact amount and deposits it to the configured account", async () => {
		sources();
		const result = (await prepare("USDC", "5000000")).getResult();
		expect(result).toMatchObject({
			venue: "lighter",
			method: "zklighter-deposit",
			sourceChain: "eip155:1",
			asset: { address: USDC, symbol: "USDC", decimals: 6 },
			kind: "evm-contract-call",
			to: CONTRACT,
			approval: { token: USDC, spender: CONTRACT, amountAtoms: "5000000" },
			call: {
				signature: "deposit(address,uint16,uint8,uint256)",
				args: [ACCOUNT, 3, 0, "5000000"],
				valueAtoms: "0",
			},
			credit: {
				account: ACCOUNT,
				balance: "perps",
				minimumAtoms: "1000000",
			},
			preconditions: { accountKnown: true },
		});
	});

	test("sends ETH as value to spot, and opens an unknown account", async () => {
		sources({ account: "unknown" });
		const result = (await prepare("ETH", ETH_MINIMUM)).getResult();
		expect(result).toMatchObject({
			asset: { address: "native", symbol: "ETH", decimals: 18 },
			approval: null,
			call: { args: [ACCOUNT, 1, 1, ETH_MINIMUM], valueAtoms: ETH_MINIMUM },
			preconditions: { accountKnown: false },
		});
		expect(result.preconditions.warnings.at(-1)).toContain("opens it");
	});

	const toPerps = { params: '{"balance":"perps"}' };

	test("sends ETH to perps once the account has enabled it as margin", async () => {
		sources({ ethMargin: true });
		const result = (await prepare("ETH", ETH_MINIMUM, toPerps)).getResult();
		expect(result.call.args).toEqual([ACCOUNT, 1, 0, ETH_MINIMUM]);
		expect(result.credit.balance).toBe("perps");
		expect(result.preconditions.warnings[1]).toContain("enabled as margin");
	});

	test.each<[string, string, string, Replies]>([
		["ETH that the account has not enabled", "ETH", ETH_MINIMUM, {}],
		["ETH for an unknown account", "ETH", ETH_MINIMUM, { account: "unknown" }],
		[
			"an asset that is no margin",
			"LIT",
			"1000000000000000000",
			{ ethMargin: true },
		],
	])("does not send %s to perps", async (_, symbol, amount, replies) => {
		sources(replies);
		const fixture = await prepare(symbol, amount, toPerps);
		expect(fixture.getError()?.code).toBe(grpc.status.UNIMPLEMENTED);
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported",
		);
	});

	test.each<[string, string, Record<string, string>, grpc.status, string]>([
		["DOGE", "1", {}, grpc.status.UNIMPLEMENTED, "deposit_method_unsupported"],
		[
			"USDC",
			"5000000",
			{ chain: "ARBITRUM" },
			grpc.status.UNIMPLEMENTED,
			"deposit_method_unsupported",
		],
		[
			"USDC",
			"999999",
			{},
			grpc.status.FAILED_PRECONDITION,
			"deposit_amount_below_minimum",
		],
		// The contract's minimum of LIT is above the one that the API lists.
		[
			"LIT",
			"999999990000000000",
			{},
			grpc.status.FAILED_PRECONDITION,
			"deposit_amount_below_minimum",
		],
		[
			"ETH",
			"1000000000000001",
			{},
			grpc.status.FAILED_PRECONDITION,
			"deposit_amount_too_small",
		],
	])("refuses %s of %s atoms %o", async (symbol, amount, extra, code, error) => {
		sources();
		const fixture = await prepare(symbol, amount, extra);
		expect(fixture.getError()?.code).toBe(code);
		expect(fixture.getError()?.message).toStartWith(error);
	});

	test("applies the deposit policy before reading anything", async () => {
		const requests = sources();
		const fixture = await run(
			Action.PrepareDeposit,
			"USDC",
			{ chain: "ETHEREUM", amountAtoms: "5000000" },
			{ policy: testPolicy() },
		);
		expect(fixture.getError()?.code).toBe(grpc.status.PERMISSION_DENIED);
		expect(requests).toEqual([]);
	});

	test("refuses a contract that does not have the asset as the API says", async () => {
		sources({ assetConfigs: { "3": recorded.assetConfigs["2"] } });
		const fixture = await prepare("USDC", "5000000");
		expect(fixture.getError()?.message).toContain("registered");
		expect(fixture.getResponse()).toBeNull();
	});

	test("reads the live testnet host in sandbox mode", async () => {
		const requests = sources();
		const broker = lighter();
		broker.setSandboxMode(true);
		await run(
			Action.PrepareDeposit,
			"USDC",
			{ chain: "SEPOLIA", amountAtoms: "5000000" },
			{ broker },
		);
		expect(requests.map(({ url }) => new URL(url).host)).toContain(
			"api.testnet.lighter.xyz",
		);
	});
});

describe("Deposit on Lighter", () => {
	const entry = recorded.depositHistory.deposits[0] as Record<string, unknown>;

	test("is credited by the one history entry of the transaction", async () => {
		const requests = sources();
		const result = (await confirm()).getResult();
		expect(result).toMatchObject({
			status: "credited",
			observedAmount: 24.535104,
			observedAddress: ACCOUNT,
			raw: entry,
		});
		expect(requests.some(({ url }) => url.includes("cursor="))).toBe(true);
	});

	test.each([
		["no entry", [], "not_found"],
		["another asset", [{ ...entry, asset_id: 1 }], "not_found"],
		["a pending entry", [{ ...entry, status: "pending" }], "pending"],
		["two matching entries", [entry, { ...entry, id: "2" }], "pending"],
	])("is not credited with %s", async (_, history, status) => {
		sources({ history });
		expect((await confirm()).getResult().status).toBe(status);
	});

	test("is not credited when Lighter lists the deposit as claimable", async () => {
		sources({ history: recorded.claimableDeposit });
		const [row] = recorded.claimableDeposit;
		const result = (
			await run(Action.Deposit, "ETH", {
				recipientAddress: ACCOUNT,
				amount: row?.amount ?? "",
				transactionHash: row?.l1_tx_hash ?? "",
				params: '{"network":"ETHEREUM"}',
			})
		).getResult();
		expect(result.status).toBe("pending");
		expect(result.reason).toContain("claimable");
	});

	test("finds nothing for an account that Lighter has not seen", async () => {
		sources({ account: "unknown" });
		expect((await confirm()).getResult().status).toBe("not_found");
	});

	test.each([
		[{ amount: "24.5" }, "deposit_amount_mismatch"],
		[
			{ recipientAddress: "0x00000000000000000000000000000000000000a1" },
			"deposit_address_mismatch",
		],
	])("refuses a claim of %o", async (claim, error) => {
		sources();
		const fixture = await confirm(claim);
		expect(fixture.getError()?.code).toBe(grpc.status.FAILED_PRECONDITION);
		expect(fixture.getError()?.message).toStartWith(error);
	});
});
