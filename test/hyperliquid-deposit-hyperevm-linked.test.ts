import { afterEach, describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import wallet from "./fixtures/hyperliquid-deposit/core-deposit-wallet.json";
import linked from "./fixtures/hyperliquid-deposit/hyperevm-linked.json";
import {
	confirmMainnetDeposit,
	fetchMainnetMethod,
	json,
	MAINNET_INFO_URL,
	MAINNET_RPC_URL,
	stubSources,
} from "./hyperliquid-deposit-fixtures";
import { testPolicy } from "./order-bounds-fixtures";

type Recorded = {
	account: string;
	transactionHash: string;
	receipt: {
		blockNumber: string;
		logs: { address: string; topics: string[]; data: string }[];
	} | null;
	block: { timestamp: string };
	ledger: { time: number; hash: string; delta: Record<string, unknown> }[];
};

const { usdt0, usde, hype } = linked.deposits as Record<
	"usdt0" | "usde" | "hype",
	Recorded
>;
const ACCOUNT = usdt0.account;
const USDT0_ID = "0x25faedc3f054130dbb4e4203aca63567";

let restore = () => {};
afterEach(() => restore());

function sources(
	options: {
		tokens?: Record<string, unknown>[];
		recorded?: Recorded;
		rpc?: (method: string) => Response | undefined;
	} = {},
) {
	const { tokens = linked.spotMeta.tokens, recorded = usdt0 } = options;
	const stub = stubSources(({ url, body }) => {
		if (url === MAINNET_INFO_URL) {
			switch (body?.type) {
				case "spotMeta":
					return json({ tokens });
				case "userRole":
					return json({ role: "user" });
				case "userNonFundingLedgerUpdates":
					return json(recorded.ledger);
			}
		}
		if (url === MAINNET_RPC_URL) {
			return (
				options.rpc?.(body?.method as string) ??
				json({
					jsonrpc: "2.0",
					id: 1,
					result:
						body?.method === "eth_getTransactionReceipt"
							? recorded.receipt
							: recorded.block,
				})
			);
		}
		return undefined;
	});
	restore = stub.restore;
	return stub.requests;
}

const confirm = (
	recorded: Recorded,
	symbol: string,
	amount: string,
	account = recorded.account,
) =>
	confirmMainnetDeposit(account, symbol, "HYPEREVM", {
		amount,
		transactionHash: recorded.transactionHash,
	});

/** A second token that Hyperliquid would list under the same name. */
const twin = {
	...linked.spotMeta.tokens.find(({ name }) => name === "USDT0"),
	index: 999,
	tokenId: "0x00000000000000000000000000000001",
};

describe("FetchDepositAddresses for a token on HyperEVM", () => {
	test("returns the system address of a linked token", async () => {
		sources();
		const [method] = (
			await fetchMainnetMethod(ACCOUNT, "USDT0", "HYPEREVM")
		).getResult();
		expect(method).toEqual({
			method: "hyperevm-linked",
			sourceChain: "eip155:999",
			token: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb",
			decimals: 6,
			systemAddress: "0x200000000000000000000000000000000000010c",
			hyperliquidToken: `USDT0:${USDT0_ID}`,
			creditDecimals: 6,
			sender: ACCOUNT,
			account: ACCOUNT,
			balance: "spot",
			accountKnown: true,
			observedAt: method.observedAt,
		});
	});

	test("returns HYPE as the native coin", async () => {
		sources();
		const fixture = await fetchMainnetMethod(ACCOUNT, "HYPE", "HYPEREVM");
		expect(fixture.getResult()).toEqual([
			expect.objectContaining({
				token: null,
				decimals: 18,
				creditDecimals: 8,
				systemAddress: "0x2222222222222222222222222222222222222222",
			}),
		]);
	});

	test.each([
		["perps", undefined, 0],
		["spot", { balance: "spot" }, 4294967295],
	])("returns Circle's wallet for USDC to %s", async (balance, params, dex) => {
		sources();
		const [method] = (
			await fetchMainnetMethod(ACCOUNT, "USDC", "HYPEREVM", { params })
		).getResult();
		expect(method).toEqual({
			method: "core-deposit-wallet",
			sourceChain: "eip155:999",
			token: "0xb88339cb7199b77e23db6e890353e22632ba630f",
			decimals: 6,
			depositWallet: "0x6b9e773128f453f5c2c60935ee2de2cbc5390a24",
			destinationDex: dex,
			account: ACCOUNT,
			balance,
			accountKnown: true,
			observedAt: method.observedAt,
		});
	});

	test("refuses a name that two tokens have, unless the token id is given", async () => {
		sources({ tokens: [...linked.spotMeta.tokens, twin] });
		const ambiguous = await fetchMainnetMethod(ACCOUNT, "USDT0", "HYPEREVM");
		expect(ambiguous.getError()?.code).toBe(grpc.status.UNIMPLEMENTED);
		expect(ambiguous.getError()?.message).toContain(
			`USDT0:${USDT0_ID} or USDT0:${twin.tokenId}`,
		);
		const named = await fetchMainnetMethod(
			ACCOUNT,
			`USDT0:${twin.tokenId}`,
			"HYPEREVM",
		);
		expect(named.getResult()[0].systemAddress).toBe(
			"0x20000000000000000000000000000000000003e7",
		);
	});

	test.each([
		["a token Hyperliquid does not have", "NOSUCH", {}],
		["a token that is not linked", "LICK", {}],
		["a credit to perps", "USDT0", { params: { balance: "perps" } }],
	])("refuses %s", async (_name, symbol, options) => {
		sources();
		const fixture = await fetchMainnetMethod(
			ACCOUNT,
			symbol,
			"HYPEREVM",
			options,
		);
		expect(fixture.getError()?.code).toBe(grpc.status.UNIMPLEMENTED);
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported: ",
		);
	});

	test("applies the deposit policy to the token's name before it reads", async () => {
		const requests = sources();
		const policy = testPolicy({
			deposit: {
				rule: [
					{ exchange: "HYPERLIQUID", network: "HYPEREVM", coins: ["USDE"] },
				],
			},
		});
		const fixture = await fetchMainnetMethod(
			ACCOUNT,
			`USDT0:${USDT0_ID}`,
			"HYPEREVM",
			{ policy },
		);
		expect(fixture.getError()?.code).toBe(grpc.status.PERMISSION_DENIED);
		expect(requests).toEqual([]);
	});
});

describe("Deposit of a token on HyperEVM", () => {
	test.each([
		["USDT0", "9.982425", usdt0, 9.982425],
		["USDE", "17.60747925", usde, 17.60747925],
		["HYPE", "104.4", hype, 104.4],
		["USDC", "11.11", wallet.spot as Recorded, 11.11],
		["USDC", "2000", wallet.perps as Recorded, 2000],
	])("confirms the recorded deposit of %s %s", async (symbol, amount, recorded, credited) => {
		sources({ recorded });
		const fixture = await confirm(recorded, symbol, amount);
		expect(fixture.getError()).toBeNull();
		expect(fixture.getResult()).toMatchObject({
			status: "credited",
			brokerNetworkId: "HYPEREVM",
			observedAmount: credited,
			observedAddress: recorded.account,
			raw: recorded.ledger[0],
		});
	});

	test("expects only the decimals that Hyperliquid keeps", async () => {
		const recorded = structuredClone(usde);
		const log = recorded.receipt?.logs.at(-1);
		if (!log) throw new Error("The recorded transfer is missing");
		log.data = `0x${(BigInt(log.data) + 1n).toString(16).padStart(64, "0")}`;
		sources({ recorded });
		const fixture = await confirm(recorded, "USDE", "17.607479250000000001");
		expect(fixture.getResult()).toMatchObject({
			status: "credited",
			observedAmount: 17.60747925,
		});
	});

	test.each([
		["no entry", []],
		["two entries", [usdt0.ledger[0], { ...usdt0.ledger[0], hash: "0x02" }]],
		[
			"an entry from before the block",
			[{ ...usdt0.ledger[0], time: 1798516212999 }],
		],
		[
			"an entry from another sender",
			[
				{
					...usdt0.ledger[0],
					delta: { ...usdt0.ledger[0]?.delta, user: ACCOUNT },
				},
			],
		],
	])("is pending when the ledger has %s", async (_name, ledger) => {
		sources({
			recorded: { ...usdt0, ledger: ledger as Recorded["ledger"] },
		});
		const fixture = await confirm(usdt0, "USDT0", "9.982425");
		expect(fixture.getResult()).toMatchObject({ status: "pending", raw: null });
	});

	test("is not found when HyperEVM does not know the transaction", async () => {
		sources({ recorded: { ...usdt0, receipt: null } });
		const fixture = await confirm(usdt0, "USDT0", "9.982425");
		expect(fixture.getResult()).toMatchObject({ status: "not_found" });
	});

	test.each([
		["amount", "USDT0", "9", ACCOUNT, "deposit_amount_mismatch: "],
		["sender", "USDT0", "9.982425", hype.account, "deposit_address_mismatch: "],
		["token", "USDE", "9.982425", ACCOUNT, "deposit_address_mismatch: "],
	])("refuses another %s", async (_name, symbol, amount, account, message) => {
		sources();
		const fixture = await confirm(usdt0, symbol, amount, account);
		expect(fixture.getError()?.code).toBe(grpc.status.FAILED_PRECONDITION);
		expect(fixture.getError()?.message).toStartWith(message);
	});

	test("refuses USDC sent to Circle's wallet without a deposit", async () => {
		const recorded = structuredClone(wallet.spot) as Recorded;
		recorded.receipt?.logs.pop();
		sources({ recorded });
		const fixture = await confirm(recorded, "USDC", "11.11");
		expect(fixture.getError()?.message).toStartWith(
			"deposit_address_mismatch: ",
		);
	});

	test("tries a rate-limited read again", async () => {
		let refused = 0;
		sources({
			rpc: () =>
				refused++ === 0
					? json({
							jsonrpc: "2.0",
							id: null,
							error: { code: -32005, message: "rate limited" },
						})
					: undefined,
		});
		const fixture = await confirm(usdt0, "USDT0", "9.982425");
		expect(fixture.getResult()).toMatchObject({ status: "credited" });
	});

	test.each([
		["fails", () => json({ error: { code: -32000, message: "no" } })],
		["answers another shape", () => json({ result: { logs: [] } })],
	])("is an error when HyperEVM %s", async (_name, rpc) => {
		sources({ rpc });
		const fixture = await confirm(usdt0, "USDT0", "9.982425");
		expect(fixture.getError()?.code).toBe(grpc.status.INTERNAL);
		expect(fixture.getResponse()).toBeNull();
	});
});
