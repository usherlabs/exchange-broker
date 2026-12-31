import { describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import type { Exchange } from "ccxt";
import { handleDeposit } from "../../src/handlers/execute-action/deposit";
import { handlePrepareDeposit } from "../../src/handlers/execute-action/prepare-deposit";
import { createBroker } from "../../src/helpers/broker";
import { Action } from "../../src/helpers/constants";
import { DEPOSIT_VENUES } from "../../src/helpers/deposit-venues/index";
import { modetrade } from "../../src/helpers/deposit-venues/modetrade";
import { orderlyAccountId } from "../../src/helpers/deposit-venues/orderly";
import { PreparedDepositSchema } from "../../src/schemas/prepared-deposit";
import { describeDepositVenue } from "../deposit-conformance";
import mainnet from "../fixtures/orderly-deposit/mainnet.json";
import {
	ACCOUNT,
	BROKER_HASH,
	ORDERLY_KEY,
	orderlyBroker,
	type Replies,
	record,
	stubOrderlySources,
	TOKEN_HASH,
	USDC,
	VAULT,
	word,
} from "../fixtures/orderly-deposit/stubs";
import { createActionContext, testPolicy } from "../order-bounds-fixtures";

const broker = () => orderlyBroker("modetrade").broker;

describeDepositVenue("modetrade", modetrade, {
	"orderly-vault": {
		broker,
		account: ACCOUNT,
		symbol: "USDC",
		chain: "ETHEREUM",
		amountAtoms: "5000000",
		sources: (disagrees) =>
			stubOrderlySources(
				disagrees ? { vault: { allowedUsdc: word("0xbad") } } : {},
			),
	},
});

const FEE = String(BigInt(mainnet.vault["1"].fee["mode:USDC"]));
const HASH = record().tx_id;

/** Runs one action against the module, registered only for the call. */
async function run(
	action: typeof Action.PrepareDeposit | typeof Action.Deposit,
	exchange: Exchange,
	symbol: string,
	payload: Record<string, string>,
) {
	const registered = DEPOSIT_VENUES.modetrade;
	DEPOSIT_VENUES.modetrade = { name: "ModeTrade", ...modetrade };
	try {
		const fixture = createActionContext(action, exchange, {
			symbol,
			payload,
			policy: testPolicy({ deposit: {} }),
		});
		await (action === Action.Deposit ? handleDeposit : handlePrepareDeposit)(
			fixture.ctx,
		);
		return fixture;
	} finally {
		if (registered) DEPOSIT_VENUES.modetrade = registered;
		else delete DEPOSIT_VENUES.modetrade;
	}
}

async function prepare(
	{
		symbol = "USDC",
		chain = "ETHEREUM",
		amountAtoms = "5000000",
		exchange = broker(),
		params,
	}: {
		symbol?: string;
		chain?: string;
		amountAtoms?: string;
		exchange?: Exchange;
		params?: Record<string, string>;
	} = {},
	replies: Replies = {},
) {
	const sources = stubOrderlySources(replies);
	try {
		const fixture = await run(Action.PrepareDeposit, exchange, symbol, {
			chain,
			amountAtoms,
			...(params && { params: JSON.stringify(params) }),
		});
		return { fixture, requests: sources.requests };
	} finally {
		sources.restore();
	}
}

async function plan(...args: Parameters<typeof prepare>) {
	const { fixture } = await prepare(...args);
	expect(fixture.getError()).toBeNull();
	return PreparedDepositSchema.parse(fixture.getResult());
}

async function refusal(...args: Parameters<typeof prepare>) {
	const { fixture } = await prepare(...args);
	expect(fixture.getResponse()).toBeNull();
	return fixture.getError()?.message;
}

describe("ModeTrade Vault deposit", () => {
	test("calls depositTo() for the wallet's ModeTrade account", async () => {
		const accountId = orderlyAccountId(ACCOUNT, "mode");
		expect(await plan()).toMatchObject({
			method: "orderly-vault",
			sourceChain: "eip155:1",
			asset: { address: USDC, symbol: "USDC", decimals: 6 },
			kind: "evm-contract-call",
			to: VAULT,
			approval: { token: USDC, spender: VAULT, amountAtoms: "5000000" },
			call: {
				signature: "depositTo(address,(bytes32,bytes32,bytes32,uint128))",
				args: [
					ACCOUNT,
					[accountId, BROKER_HASH.mode, TOKEN_HASH.USDC, "5000000"],
				],
				valueAtoms: FEE,
			},
			credit: {
				account: ACCOUNT,
				balance: null,
				estimatedAtoms: "5000000",
				minimumAtoms: "1",
				estimatedFeeAtoms: "0",
				maxFeeAtoms: "0",
				nativeFeeAtoms: FEE,
			},
			preconditions: {
				accountKnown: true,
				senderMustMatchAccount: false,
				requiresBrokerTransfer: false,
				warnings: expect.arrayContaining([
					expect.stringContaining("plain transfer is not credited"),
				]),
			},
			confirmation: { action: "Deposit", params: { network: "ETHEREUM" } },
		});
	});

	// Orderly's full lists also name Solana, whose addresses are not EVM ones.
	test("reads lists that name Solana", async () => {
		expect(JSON.stringify(mainnet.token)).toContain("900900900");
		expect(JSON.stringify(mainnet.chainInfo.mode)).toContain("900900900");
		expect(await refusal({ chain: "SOLANA" })).toStartWith(
			"deposit_method_unsupported",
		);
		expect((await plan()).asset.address).toBe(USDC);
	});

	test("sends a native amount together with the fee", async () => {
		const amountAtoms = "10000000000000000";
		const prepared = await plan({ symbol: "ETH", amountAtoms });
		expect(prepared).toMatchObject({
			asset: { address: "native", symbol: "ETH", decimals: 18 },
			approval: null,
			credit: { nativeFeeAtoms: FEE, minimumAtoms: "10000000000" },
		});
		expect(prepared.call?.valueAtoms).toBe(
			String(BigInt(amountAtoms) + BigInt(FEE)),
		);
	});

	test("states no native fee when the Vault takes none", async () => {
		const prepared = await plan({}, { vault: { depositFeeEnabled: word(0n) } });
		expect(prepared.credit.nativeFeeAtoms).toBeNull();
		expect(prepared.call?.valueAtoms).toBe("0");
	});

	test("uses the testnet Vault and API for a sandbox account", async () => {
		const { fixture, requests } = await prepare({
			chain: "ARBITRUM_SEPOLIA",
			exchange: orderlyBroker("modetrade", { sandbox: true }).broker,
		});
		expect(fixture.getError()).toBeNull();
		expect(fixture.getResult()).toMatchObject({
			sourceChain: "eip155:421614",
			to: "0x0eac556c0c2321ba25b9dc01e4e3c95ad5cdcd2f",
		});
		expect(JSON.stringify(requests)).not.toContain("https://api.orderly.org");
	});

	// A wrong account, broker, token or chain would put the funds where the
	// account cannot reach them.
	test.each([
		["an unregistered key", { key: "unknown" }, "not a current Orderly key"],
		["an expired key", { key: "expired" }, "not a current Orderly key"],
		["another key", { key: "other" }, "not a current Orderly key"],
		["another Vault", { vaultAddress: USDC }, "names another vault"],
		["a paused Vault", { vault: { paused: word(1n) } }, "is paused"],
		[
			"another token",
			{ vault: { allowedUsdc: word("0xbad") } },
			"registered as Orderly's API says",
		],
		[
			"other decimals",
			{ vault: { usdcDecimals: word(18n) } },
			"registered as Orderly's API says",
		],
		[
			"a token taken as the chain's coin",
			{ vault: { nativeTokenHash: TOKEN_HASH.USDC } },
			"registered as Orderly's API says",
		],
		[
			"a Vault that reverts",
			{ vault: { fee: null } },
			"observation_unavailable",
		],
		["no fee quote", { vault: { fee: word(0n) } }, "quotes no deposit fee"],
	] as [
		string,
		Replies,
		string,
	][])("gives no plan for %s", async (_name, replies, message) => {
		expect(await refusal({}, replies)).toContain(message);
	});

	test.each([
		["a chain that ModeTrade does not list", { chain: "POLYGON" }],
		["a chain that Orderly does not list", { chain: "ZKSYNC" }],
		["a testnet for a mainnet account", { chain: "SEPOLIA" }],
		["a token that Orderly does not take there", { symbol: "DAI" }],
		["a transfer to a receiver address", { params: { method: "receiver" } }],
	])("refuses %s", async (_name, deposit) => {
		expect(await refusal(deposit)).toStartWith("deposit_method_unsupported");
	});

	test("refuses an amount that the ledger would cut short", async () => {
		expect(
			await refusal({ symbol: "ETH", amountAtoms: "10000000000000001" }),
		).toStartWith("deposit_amount_too_small");
		expect(
			await refusal({ symbol: "ETH", amountAtoms: "9999999999" }),
		).toStartWith("deposit_amount_below_minimum");
	});

	test("needs a wallet address", async () => {
		const exchange = createBroker("modetrade", {
			apiKey: ORDERLY_KEY,
			apiSecret: "unused",
		});
		if (!exchange) throw new Error("no modetrade broker");
		expect(await refusal({ exchange })).toContain("WALLET_ADDRESS");
	});
});

async function confirm(
	history: Parameters<typeof orderlyBroker>[1],
	payload: Record<string, string> = {},
) {
	const { broker: exchange, requests } = orderlyBroker("modetrade", history);
	const sources = stubOrderlySources();
	try {
		const fixture = await run(Action.Deposit, exchange, "USDC", {
			recipientAddress: ACCOUNT,
			amount: "5",
			transactionHash: HASH,
			params: JSON.stringify({ network: "ETHEREUM" }),
			...payload,
		});
		expect(sources.requests).toEqual([]);
		return { fixture, requests };
	} finally {
		sources.restore();
	}
}

describe("ModeTrade deposit confirmation", () => {
	test("credits the one record of the transaction", async () => {
		const { fixture, requests } = await confirm(
			{ pages: [[record({ tx_id: `0x${"cd".repeat(32)}` }), record()]] },
			{ since: "1798600000000" },
		);
		expect(fixture.getResult()).toMatchObject({
			status: "credited",
			observedAmount: 5,
			observedAddress: ACCOUNT,
			creditedAt: record().updated_time,
		});
		const [request] = requests;
		expect(request?.url.pathname).toBe("/v1/asset/history");
		expect(Object.fromEntries(request?.url.searchParams ?? [])).toEqual({
			side: "DEPOSIT",
			token: "USDC",
			page: "1",
			size: "100",
			start_t: String(1_798_600_000_000 - 3_600_000),
		});
		expect(request?.headers).toMatchObject({
			"orderly-account-id": orderlyAccountId(ACCOUNT, "mode"),
			"orderly-key": ORDERLY_KEY,
		});
	});

	test.each([
		"NEW",
		"CONFIRM",
		"PROCESSING",
		"PENDING_REBALANCE",
	])("reports a %s record as pending", async (trans_status) => {
		const { fixture } = await confirm({
			pages: [[record({ trans_status })]],
		});
		expect(fixture.getResult()).toMatchObject({
			status: "pending",
			reason: "Orderly has not completed the deposit yet",
		});
	});

	test("does not call a FAILED record final", async () => {
		const { fixture } = await confirm({
			pages: [[record({ trans_status: "FAILED" })]],
		});
		expect(fixture.getResult()).toMatchObject({
			status: "pending",
			reason:
				"The venue reports the deposit as failed; check before sending again",
		});
	});

	test.each([
		["no record", {}],
		["another transaction", { tx_id: `0x${"cd".repeat(32)}` }],
		["a withdrawal", { side: "WITHDRAW" }],
		["another token", { token: "USDT" }],
		["another chain", { chain_id: "42161" }],
	])("finds nothing in %s", async (name, changes) => {
		const { fixture } = await confirm({
			pages: [name === "no record" ? [] : [record(changes)]],
		});
		expect(fixture.getResult()).toMatchObject({ status: "not_found" });
	});

	test("does not choose between two matching records", async () => {
		const { fixture } = await confirm({
			pages: [[record()], [record({ id: "2" })]],
		});
		expect(fixture.getResult()).toMatchObject({
			status: "pending",
			reason: expect.stringContaining("More than one"),
		});
	});

	test("reports another amount as a mismatch", async () => {
		const { fixture } = await confirm({
			pages: [[record({ amount: 4 })]],
		});
		expect(fixture.getError()?.message).toStartWith("deposit_amount_mismatch");
	});

	test("gives no answer from a history it cannot read to its end", async () => {
		const { fixture, requests } = await confirm({
			pages: Array.from({ length: 10 }, () => [record()]),
			total: 1000,
		});
		expect(requests).toHaveLength(10);
		expect(fixture.getError()?.code).not.toBe(grpc.status.OK);
		expect(fixture.getError()?.message).toContain("could not be read");
	});

	test("refuses another recipient before it reads", async () => {
		const { fixture, requests } = await confirm(
			{},
			{ recipientAddress: VAULT },
		);
		expect(fixture.getError()?.message).toStartWith("deposit_address_mismatch");
		expect(requests).toEqual([]);
	});
});
