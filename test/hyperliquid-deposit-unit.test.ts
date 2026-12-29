import { afterEach, describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import { handleValidateAction } from "../src/handlers/execute-action/validate";
import { Action } from "../src/helpers/constants";
import unit from "./fixtures/hyperliquid-deposit/unit.json";
import {
	confirmMainnetDeposit,
	fetchMainnetMethod,
	hyperliquid,
	json,
	MAINNET_INFO_URL,
	stubSources,
} from "./hyperliquid-deposit-fixtures";
import { createActionContext, testPolicy } from "./order-bounds-fixtures";

const API = "https://api.hyperunit.xyz";
const { account: ACCOUNT } = unit;
const OPERATION = unit.operations.operations[0] as Record<string, unknown>;
const SOURCE_HASH = String(OPERATION.sourceTxHash);

let restore = () => {};
afterEach(() => restore());

type Generated = {
	address: string;
	signatures: Record<string, string>;
	status: string;
};

function sources(
	options: {
		change?: (answer: Generated) => void;
		operations?: unknown;
		ledger?: unknown;
	} = {},
) {
	const stub = stubSources(({ url, body }) => {
		if (url === MAINNET_INFO_URL) {
			return json(
				body?.type === "userRole"
					? { role: "user" }
					: (options.ledger ?? unit.ledger),
			);
		}
		if (url === `${API}/flows`) return json(unit.flows);
		if (url === `${API}/v2/estimate-fees`) return json(unit.fees);
		if (url === `${API}/operations/${ACCOUNT}`) {
			return json(options.operations ?? unit.operations);
		}
		for (const [chain, asset] of [
			["bitcoin", "btc"],
			["zcash", "zec"],
			["base", "virtual"],
		] as const) {
			if (url === `${API}/gen/${chain}/hyperliquid/${asset}/${ACCOUNT}`) {
				const answer: Generated = structuredClone(unit.addresses[asset]);
				options.change?.(answer);
				return json(answer);
			}
		}
		return undefined;
	});
	restore = stub.restore;
	return stub.requests;
}

const confirm = (payload: Record<string, string> = {}) =>
	confirmMainnetDeposit(ACCOUNT, "BTC", "BITCOIN", {
		amount: "0.49998",
		transactionHash: SOURCE_HASH.split(":")[0] as string,
		...payload,
	});

describe("FetchDepositAddresses through Unit", () => {
	test("returns the signed address, the minimum and the fee", async () => {
		sources();
		const [method] = (
			await fetchMainnetMethod(ACCOUNT, "BTC", "BITCOIN")
		).getResult();
		expect(method).toEqual({
			method: "unit",
			environment: "mainnet",
			sourceChain: "bitcoin",
			asset: "BTC",
			decimals: 8,
			address: unit.addresses.btc.address,
			minimum: "0.00025",
			fee: {
				estimate: String(unit.fees.bitcoin["deposit-fee-in-units"]),
				eta: unit.fees.bitcoin.depositEta,
			},
			hyperliquidToken: "UBTC:0x8f254b963e8468305d409b33aa137c67",
			account: ACCOUNT,
			balance: "spot",
			accountKnown: true,
			observedAt: method.observedAt,
		});
	});

	test.each([
		["ZEC", "ZCASH", unit.addresses.zec.address, "0.05454546"],
		["VIRTUAL", "BASE", unit.addresses.virtual.address, "20"],
	])("verifies the address of %s", async (symbol, chain, address, minimum) => {
		sources();
		const fixture = await fetchMainnetMethod(ACCOUNT, symbol, chain);
		expect(fixture.getResult()).toEqual([
			expect.objectContaining({ address, minimum }),
		]);
	});

	test.each([
		[
			"another address",
			(answer: Generated) => {
				answer.address = answer.address.replace("bc1pyw", "bc1pzw");
			},
		],
		[
			"one valid signature",
			(answer: Generated) => {
				delete answer.signatures["hl-node"];
				answer.signatures["unit-node"] = answer.signatures[
					"field-node"
				] as string;
			},
		],
		[
			"signatures by unknown guardians",
			(answer: Generated) => {
				answer.signatures = {
					a: answer.signatures["hl-node"] as string,
					b: answer.signatures["unit-node"] as string,
				};
			},
		],
	])("fails with %s", async (_name, change) => {
		sources({ change });
		const fixture = await fetchMainnetMethod(ACCOUNT, "BTC", "BITCOIN");
		expect(fixture.getError()?.code).toBe(grpc.status.INTERNAL);
		expect(fixture.getError()?.message).toContain("guardian signatures");
		expect(fixture.getResponse()).toBeNull();
	});

	test.each([
		["an asset Unit does not list", "DOGE", "BITCOIN", {}],
		["an asset on another chain", "BTC", "ETHEREUM", {}],
		["a credit to perps", "BTC", "BITCOIN", { params: { balance: "perps" } }],
	])("refuses %s", async (_name, symbol, chain, options) => {
		sources();
		const fixture = await fetchMainnetMethod(ACCOUNT, symbol, chain, options);
		expect(fixture.getError()?.code).toBe(grpc.status.UNIMPLEMENTED);
	});

	test.each([
		["BTC", true],
		["DOGE", false],
	])("ValidateAction asks Unit whether it accepts %s", async (symbol, valid) => {
		sources();
		const fixture = createActionContext(
			Action.ValidateAction,
			hyperliquid({ sandbox: false, walletAddress: ACCOUNT }),
			{
				payload: {
					request: JSON.stringify({
						action: Action.FetchDepositAddresses,
						symbol,
						payload: { chain: "BITCOIN" },
					}),
				},
				policy: testPolicy({ deposit: {} }),
			},
		);
		await handleValidateAction(fixture.ctx);
		expect(fixture.getResult()).toMatchObject(
			valid
				? { valid, normalized: { method: "unit", balance: "spot" } }
				: { valid, reasons: [{ code: "capability_unsupported" }] },
		);
	});
});

describe("Deposit through Unit", () => {
	test("confirms the recorded deposit by Unit's Hyperliquid transfer", async () => {
		sources();
		expect((await confirm()).getResult()).toMatchObject({
			status: "credited",
			expectedAmount: 0.49998,
			observedAmount: 0.49997098,
			raw: unit.ledger[0],
		});
	});

	test("is not found when Unit has no such operation", async () => {
		sources({ operations: { operations: null } });
		expect((await confirm()).getResult()).toMatchObject({
			status: "not_found",
		});
	});

	test("is pending before Unit sends the transfer", async () => {
		const requests = sources({
			operations: {
				operations: [
					{
						...OPERATION,
						destinationAddress: "",
						destinationTxHash: "",
						state: "sourceTxDiscovered",
					},
				],
			},
		});
		expect((await confirm()).getResult()).toMatchObject({
			status: "pending",
			reason: expect.stringContaining("sourceTxDiscovered"),
		});
		expect(requests.some(({ url }) => url === MAINNET_INFO_URL)).toBe(false);
	});

	test("is pending when Unit is done but the ledger has another transfer", async () => {
		const [entry] = unit.ledger;
		sources({
			ledger: [{ ...entry, delta: { ...entry?.delta, nonce: 1 } }],
		});
		expect((await confirm()).getResult()).toMatchObject({ status: "pending" });
	});

	test("refuses another amount", async () => {
		sources();
		const fixture = await confirm({ amount: "0.5" });
		expect(fixture.getError()?.message).toStartWith(
			"deposit_amount_mismatch: expected 0.5, observed 0.49998",
		);
	});

	test("is an error when Unit answers another shape", async () => {
		sources({ operations: { operations: [{}] } });
		expect((await confirm()).getError()?.code).toBe(grpc.status.INTERNAL);
	});
});
