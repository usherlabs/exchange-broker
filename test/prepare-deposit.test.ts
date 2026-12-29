import { afterEach, describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import { handlePrepareDeposit } from "../src/handlers/execute-action/prepare-deposit";
import { Action } from "../src/helpers/constants";
import { PreparedDepositSchema } from "../src/schemas/prepared-deposit";
import type { PolicyConfig } from "../src/types";
import linked from "./fixtures/hyperliquid-deposit/hyperevm-linked.json";
import unit from "./fixtures/hyperliquid-deposit/unit.json";
import {
	FEES_URL,
	hyperliquid,
	json,
	MAINNET_INFO_URL,
	recordedFees,
	stubSources,
	TESTNET_INFO_URL,
} from "./hyperliquid-deposit-fixtures";
import {
	createActionContext,
	createOfflineExchange,
	testPolicy,
} from "./order-bounds-fixtures";

const ACCOUNT = "0xc6d330e5b7deb31824b837aa77771178bd8e6713";
const MAINNET_FEES_URL =
	"https://iris-api.circle.com/v2/burn/USDC/fees/3/19?forward=true&hyperCoreDeposit=true";
const UNIT_API = "https://api.hyperunit.xyz";
const UNIT_ERC20 = "0x0B3e328455c4059EEb9e3f84b5543F74E24e7E1b";
/** Unit gives an account one address for every EVM chain. */
const UNIT_ADDRESS = unit.addresses.virtual;
const FORWARDER_WORD =
	"0x00000000000000000000000002e39ecb8368b41bf68ff99ff351ac9864e5e2a2";

let restore = () => {};
afterEach(() => restore());

const unitAssets = [
	...unit.flows.assets,
	{
		...unit.flows.assets.find(({ symbol }) => symbol === "VIRTUAL"),
		symbol: "TKN",
		nativeChain: "ethereum",
		erc20TokenInfo: { contractAddress: UNIT_ERC20 },
	},
];

function sources(options: { fees?: unknown; role?: string } = {}) {
	const stub = stubSources(({ url, body }) => {
		if (url === MAINNET_INFO_URL || url === TESTNET_INFO_URL) {
			return json(
				body?.type === "spotMeta"
					? linked.spotMeta
					: { role: options.role ?? "user" },
			);
		}
		if (url === FEES_URL || url === MAINNET_FEES_URL)
			return json(options.fees ?? recordedFees());
		if (url === `${UNIT_API}/flows`) return json({ assets: unitAssets });
		if (url === `${UNIT_API}/v2/estimate-fees`) {
			return json({
				...unit.fees,
				"ethereum-erc20": unit.fees["base-erc20"],
			});
		}
		if (url.startsWith(`${UNIT_API}/gen/ethereum/hyperliquid/`)) {
			return json(UNIT_ADDRESS);
		}
		return undefined;
	});
	restore = stub.restore;
	return stub.requests;
}

type Request = {
	symbol?: string;
	payload?: Record<string, string>;
	policy?: PolicyConfig;
	broker?: ReturnType<typeof hyperliquid>;
};

async function prepare(request: Request = {}) {
	const fixture = createActionContext(
		Action.PrepareDeposit,
		request.broker ?? hyperliquid({ walletAddress: ACCOUNT }),
		{
			symbol: request.symbol ?? "USDC",
			payload: {
				chain: "SEPOLIA",
				amountAtoms: "10000000",
				...request.payload,
			},
			policy: request.policy ?? testPolicy({ deposit: {} }),
		},
	);
	await handlePrepareDeposit(fixture.ctx);
	expect(fixture.getCallbackCount()).toBe(1);
	return fixture;
}

const mainnet = (
	symbol: string,
	chain: string,
	amountAtoms: string,
	extra: Record<string, string> = {},
	walletAddress = ACCOUNT,
) =>
	prepare({
		symbol,
		payload: { chain, amountAtoms, ...extra },
		broker: hyperliquid({ sandbox: false, walletAddress }),
	});

const unitDeposit = (
	symbol: string,
	amountAtoms: string,
	extra: Record<string, string> = {},
) => mainnet(symbol, "ETHEREUM", amountAtoms, extra, unit.account);

function expectError(
	fixture: Awaited<ReturnType<typeof prepare>>,
	code: grpc.status,
	prefix: string,
) {
	expect(fixture.getError()?.code).toBe(code);
	expect(fixture.getError()?.message).toStartWith(prefix);
	expect(fixture.getResponse()).toBeNull();
}

describe("PrepareDeposit through CCTP", () => {
	test("prepares the exact burn for the perps balance", async () => {
		const [fast, ...others] = recordedFees();
		sources({ fees: [{ ...fast, forwardFee: { high: 253800 } }, ...others] });
		const fixture = await prepare({ payload: { maxFeeAtoms: "255000" } });
		expect(fixture.getError()).toBeNull();
		const result = fixture.getResult();
		const usdc = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
		const messenger = "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa";
		expect(result).toEqual({
			schemaVersion: "venue-deposit/v1",
			venue: "hyperliquid",
			method: "cctp-hypercore",
			sourceChain: "eip155:11155111",
			asset: { address: usdc, symbol: "USDC", decimals: 6 },
			amountAtoms: "10000000",
			kind: "evm-contract-call",
			to: messenger,
			approval: { token: usdc, spender: messenger, amountAtoms: "10000000" },
			call: {
				signature:
					"depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
				args: [
					"10000000",
					19,
					FORWARDER_WORD,
					usdc,
					FORWARDER_WORD,
					"255000",
					1000,
					"0x636374702d666f72776172640000000000000000000000000000000000000018c6d330e5b7deb31824b837aa77771178bd8e671300000000",
				],
				valueAtoms: "0",
			},
			credit: {
				account: ACCOUNT,
				balance: "perps",
				estimatedAtoms: "9745000",
				minimumAtoms: null,
				// 1 basis point of 10 USDC, and the forwarding fee of 253800.
				estimatedFeeAtoms: "254800",
				maxFeeAtoms: "255000",
			},
			preconditions: {
				accountKnown: true,
				senderMustMatchAccount: false,
				requiresBrokerTransfer: false,
				warnings: [
					"A first deposit can be charged 1 USDC to activate the account.",
					"The transfer cannot be undone once sent.",
				],
			},
			observedAt: result.observedAt,
			expiresAt: new Date(
				Date.parse(result.observedAt) + 300_000,
			).toISOString(),
			confirmation: {
				action: "Deposit",
				params: { network: "SEPOLIA", balance: "perps" },
			},
		});
	});

	test("names the spot balance in the hook", async () => {
		sources();
		const result = (
			await prepare({ payload: { params: '{"balance":"spot"}' } })
		).getResult();
		expect(result.call.args[7]).toEndWith(`${ACCOUNT.slice(2)}ffffffff`);
		expect(result.credit.balance).toBe("spot");
	});

	test("refuses a testnet deposit for an account that mainnet does not know", async () => {
		sources({ role: "missing" });
		expectError(
			await prepare(),
			grpc.status.FAILED_PRECONDITION,
			"deposit_account_unknown: ",
		);
	});

	test.each([
		[1, "10000001", "255113"],
		[1.3, "10000000", "255412"],
		[0, "10000000", "254112"],
	])("rounds a fee of %d basis points up", async (minimumFee, amountAtoms, fee) => {
		const [fast, ...others] = recordedFees();
		sources({ fees: [{ ...fast, minimumFee }, ...others] });
		const { credit, call } = (
			await prepare({ payload: { amountAtoms } })
		).getResult();
		expect(credit).toMatchObject({
			estimatedFeeAtoms: fee,
			maxFeeAtoms: fee,
			estimatedAtoms: String(BigInt(amountAtoms) - BigInt(fee)),
		});
		expect(call.args[5]).toBe(fee);
	});

	test.each([
		[
			"a fee above the maximum",
			{ maxFeeAtoms: "255111" },
			"deposit_fee_exceeds_max: ",
		],
		[
			"an amount the fee consumes",
			{ amountAtoms: "254138" },
			"deposit_amount_too_small: ",
		],
		[
			"a maximum fee of the whole amount",
			{ maxFeeAtoms: "10000000" },
			"deposit_amount_too_small: ",
		],
	])("refuses %s", async (_name, payload, prefix) => {
		sources();
		expectError(
			await prepare({ payload: payload as Record<string, string> }),
			grpc.status.FAILED_PRECONDITION,
			prefix,
		);
	});

	test("refuses a source chain that is not EVM", async () => {
		const requests = sources();
		expectError(
			await prepare({ payload: { chain: "SOLANA_DEVNET" } }),
			grpc.status.UNIMPLEMENTED,
			"deposit_method_unsupported: ",
		);
		expect(requests).toEqual([]);
	});
});

describe("PrepareDeposit on HyperEVM", () => {
	test.each([
		["perps", 0],
		["spot", 4294967295],
	])("prepares Circle's wallet call for USDC to %s", async (balance, dex) => {
		sources();
		const usdc = "0xb88339cb7199b77e23db6e890353e22632ba630f";
		const wallet = "0x6b9e773128f453f5c2c60935ee2de2cbc5390a24";
		const fixture = await mainnet("USDC", "HYPEREVM", "5000000", {
			params: JSON.stringify({ balance }),
		});
		expect(fixture.getResult()).toMatchObject({
			method: "core-deposit-wallet",
			sourceChain: "eip155:999",
			asset: { address: usdc, symbol: "USDC", decimals: 6 },
			kind: "evm-contract-call",
			to: wallet,
			approval: { token: usdc, spender: wallet, amountAtoms: "5000000" },
			call: {
				signature: "deposit(uint256,uint32)",
				args: ["5000000", dex],
				valueAtoms: "0",
			},
			credit: { balance, estimatedAtoms: "5000000", maxFeeAtoms: "0" },
			preconditions: { senderMustMatchAccount: false },
			confirmation: { params: { network: "HYPEREVM", balance } },
		});
	});

	test("prepares HYPE as a native transfer, and leaves out what is burned", async () => {
		sources();
		const fixture = await mainnet("HYPE", "HYPEREVM", "1000000019999999999");
		expect(fixture.getResult()).toMatchObject({
			method: "hyperevm-linked",
			asset: { address: "native", symbol: "HYPE", decimals: 18 },
			amountAtoms: "1000000019999999999",
			kind: "native-transfer",
			to: "0x2222222222222222222222222222222222222222",
			approval: null,
			call: null,
			credit: { balance: "spot", estimatedAtoms: "1000000010000000000" },
			preconditions: { senderMustMatchAccount: true },
			confirmation: { params: { network: "HYPEREVM", balance: "spot" } },
		});
	});

	test("prepares a linked token as an ERC-20 transfer", async () => {
		sources();
		const fixture = await mainnet("USDT0", "HYPEREVM", "1");
		expect(fixture.getResult()).toMatchObject({
			asset: {
				address: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb",
				symbol: "USDT0",
				decimals: 6,
			},
			kind: "erc20-transfer",
			to: "0x200000000000000000000000000000000000010c",
			approval: null,
			call: null,
			credit: { estimatedAtoms: "1" },
		});
	});

	test("refuses an amount that Hyperliquid would burn completely", async () => {
		sources();
		expectError(
			await mainnet("HYPE", "HYPEREVM", "9999999999"),
			grpc.status.FAILED_PRECONDITION,
			"deposit_amount_too_small: ",
		);
	});
});

describe("PrepareDeposit through Unit", () => {
	test("prepares ETH as a native transfer with the estimated fee", async () => {
		sources();
		const fixture = await unitDeposit("ETH", "10000000000000000");
		expect(fixture.getResult()).toMatchObject({
			method: "unit",
			sourceChain: "eip155:1",
			asset: { address: "native", symbol: "ETH", decimals: 18 },
			kind: "native-transfer",
			to: UNIT_ADDRESS.address.toLowerCase(),
			approval: null,
			call: null,
			credit: {
				account: unit.account,
				balance: "spot",
				estimatedAtoms: "9213711830580100",
				minimumAtoms: "5000000000000000",
				estimatedFeeAtoms: "786288169419900",
				maxFeeAtoms: null,
			},
			confirmation: { params: { network: "ETHEREUM", balance: "spot" } },
		});
	});

	test("prepares an ERC-20 transfer without a fee in its own atoms", async () => {
		sources();
		const fixture = await unitDeposit("TKN", "20000000000000000000");
		const result = fixture.getResult();
		expect(result).toMatchObject({
			asset: { address: UNIT_ERC20.toLowerCase(), symbol: "TKN" },
			kind: "erc20-transfer",
			credit: {
				estimatedAtoms: "20000000000000000000",
				estimatedFeeAtoms: null,
			},
		});
		expect(result.preconditions.warnings).toHaveLength(3);
		expect(result.preconditions.warnings[2]).toContain("native coin");
	});

	test.each([
		[
			"below the minimum",
			"4999999999999999",
			{},
			"deposit_amount_below_minimum: ",
		],
		[
			"with a fee above the maximum",
			"10000000000000000",
			{ maxFeeAtoms: "1" },
			"deposit_fee_exceeds_max: ",
		],
	])("refuses ETH %s", async (_name, amount, extra, prefix) => {
		sources();
		expectError(
			await unitDeposit("ETH", amount, extra as Record<string, string>),
			grpc.status.FAILED_PRECONDITION,
			prefix,
		);
	});

	test("refuses a chain that is not EVM before asking for an address", async () => {
		const requests = sources();
		expectError(
			await mainnet("BTC", "BITCOIN", "100000", {}, unit.account),
			grpc.status.UNIMPLEMENTED,
			"deposit_method_unsupported: ",
		);
		expect(requests.map(({ url }) => url)).toEqual([`${UNIT_API}/flows`]);
	});
});

describe("PrepareDeposit for an account Hyperliquid has not seen", () => {
	test.each([
		["cctp-hypercore", "USDC", "ARBITRUM", "10000000", ACCOUNT],
		["core-deposit-wallet", "USDC", "HYPEREVM", "10000000", ACCOUNT],
		["hyperevm-linked", "USDT0", "HYPEREVM", "10000000", ACCOUNT],
		["unit", "ETH", "ETHEREUM", "10000000000000000", unit.account],
	])("prepares %s on mainnet with a warning", async (method, symbol, chain, amount, account) => {
		const prepared = async (role: string) => {
			sources({ role });
			const fixture = await mainnet(symbol, chain, amount, {}, account);
			expect(fixture.getError()).toBeNull();
			restore();
			return fixture.getResult();
		};
		const known = await prepared("user");
		const unseen = await prepared("missing");
		expect(unseen).toMatchObject({
			method,
			preconditions: { accountKnown: false },
		});
		expect(unseen.preconditions.warnings).toEqual([
			...known.preconditions.warnings,
			expect.stringContaining("the deposit opens it"),
		]);
	});
});

describe("PrepareDeposit requests", () => {
	test("applies the deposit policy before it reads", async () => {
		const requests = sources();
		expectError(
			await prepare({ policy: testPolicy() }),
			grpc.status.PERMISSION_DENIED,
			"policy_deposit_denied: ",
		);
		expect(requests).toEqual([]);
	});

	test("refuses another exchange", async () => {
		expectError(
			await prepare({ broker: createOfflineExchange("binance").broker }),
			grpc.status.UNIMPLEMENTED,
			"deposit_method_unsupported: ",
		);
	});

	test.each([
		["no symbol", { symbol: "" }],
		["a decimal amount", { payload: { amountAtoms: "1.5" } }],
		["a zero amount", { payload: { amountAtoms: "0" } }],
		["a negative maximum fee", { payload: { maxFeeAtoms: "-1" } }],
		["an unknown field", { payload: { amount: "10" } }],
	])("refuses %s", async (_name, request) => {
		const requests = sources();
		const fixture = await prepare(request as Request);
		expect(fixture.getError()?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(requests).toEqual([]);
	});

	test("fails without a default when a source gives another shape", async () => {
		sources({ fees: [] });
		expectError(
			await prepare(),
			grpc.status.INTERNAL,
			"Prepare Deposit failed: ",
		);
	});
});

describe("PreparedDepositSchema", () => {
	const address = (digit: string) => `0x${digit.repeat(40)}`;
	const call = {
		schemaVersion: "venue-deposit/v1",
		venue: "example",
		method: "vault",
		sourceChain: "eip155:1",
		asset: { address: address("a"), symbol: "USDC", decimals: 6 },
		amountAtoms: "10",
		kind: "evm-contract-call",
		to: address("b"),
		approval: {
			token: address("a"),
			spender: address("b"),
			amountAtoms: "10",
		},
		call: { signature: "deposit(uint256)", args: ["10"], valueAtoms: "0" },
		credit: {
			account: address("c"),
			balance: null,
			estimatedAtoms: null,
			minimumAtoms: null,
			estimatedFeeAtoms: null,
			maxFeeAtoms: null,
		},
		preconditions: {
			accountKnown: true,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [],
		},
		observedAt: "2026-12-29T00:00:00.000Z",
		expiresAt: "2026-12-29T00:05:00.000Z",
		confirmation: { action: "Deposit", params: {} },
	};
	const native = {
		...call,
		asset: { ...call.asset, address: "native" },
		kind: "native-transfer",
		approval: null,
		call: null,
	};
	const erc20 = {
		...call,
		kind: "erc20-transfer",
		approval: null,
		call: null,
	};

	test.each([
		["a call", call],
		["a call without an approval", { ...call, approval: null }],
		["a native transfer", native],
		["an ERC-20 transfer", erc20],
	])("accepts %s", (_name, value) => {
		expect(PreparedDepositSchema.safeParse(value).success).toBe(true);
	});

	test.each([
		["an unknown field", { ...call, extra: 1 }],
		[
			"an unknown nested field",
			{ ...call, credit: { ...call.credit, extra: 1 } },
		],
		["another version", { ...call, schemaVersion: "venue-deposit/v2" }],
		["a mixed-case address", { ...call, to: address("B") }],
		["a call without a call", { ...call, call: null }],
		["a native transfer of a token", { ...native, asset: call.asset }],
		[
			"a native transfer with an approval",
			{ ...native, approval: call.approval },
		],
		["a token transfer of the native coin", { ...erc20, asset: native.asset }],
		["a token transfer with a call", { ...erc20, call: call.call }],
		["an approval of the native coin", { ...call, asset: native.asset }],
		[
			"an approval of another token",
			{ ...call, approval: { ...call.approval, token: address("d") } },
		],
		[
			"an approval to another spender",
			{ ...call, approval: { ...call.approval, spender: address("d") } },
		],
		[
			"an approval of more than the amount",
			{ ...call, approval: { ...call.approval, amountAtoms: "11" } },
		],
		["an expiry that is not later", { ...call, expiresAt: call.observedAt }],
	])("refuses %s", (_name, value) => {
		expect(PreparedDepositSchema.safeParse(value).success).toBe(false);
	});
});
