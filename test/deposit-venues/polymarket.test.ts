import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import { Metadata } from "@grpc/grpc-js";
import type { Exchange } from "ccxt";
import { handleDeposit } from "../../src/handlers/execute-action/deposit";
import { handlePrepareDeposit } from "../../src/handlers/execute-action/prepare-deposit";
import { setWalletAddress } from "../../src/helpers/account-address";
import { createBroker } from "../../src/helpers/broker";
import { Action } from "../../src/helpers/constants";
import {
	DEPOSIT_VENUES,
	type DepositVenueEntry,
} from "../../src/helpers/deposit-venues/index";
import { polymarket as venue } from "../../src/helpers/deposit-venues/polymarket";
import { describeDepositVenue } from "../deposit-conformance";
import documented from "../fixtures/polymarket-deposit/documented.json";
import recorded from "../fixtures/polymarket-deposit/mainnet.json";
import { createActionContext, testPolicy } from "../order-bounds-fixtures";

/**
 * mainnet.json holds public answers of Polymarket and Polygon, recorded for one
 * public direct deposit of 16.199942 pUSD. documented.json holds the answers
 * that need an account's credentials, in the API's documented shape. Tests
 * answer from these and never open a connection.
 */

const API = "https://api.perpetuals.polymarket.com/v1";
const RPC = "https://polygon-bor-rpc.publicnode.com";
const ACCOUNT = recorded.account;
const HASH = recorded.deposit.transactionHash;
const OTHER = "0x00000000000000000000000000000000000000a1";
const PROXY = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const EXCHANGE = "0xdca4af75705dbb50f62437045aff9921947917d2";
const PUSD = "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb";
const [PUSD_ASSET] = recorded.assets;
const [RECORD] = documented.deposits.data;

type Replies = {
	exchange?: unknown;
	assets?: unknown;
	/** An HTTP status that the asset request answers with. */
	assetsStatus?: number;
	supportedAssets?: bigint;
	decimals?: bigint;
	registered?: boolean;
	credentials?: string;
	/** The credentials are refused. */
	unauthorized?: boolean;
	deposits?: Record<string, unknown>[];
	more?: boolean;
};

type Sent = { url: string; headers: Record<string, string> };

let restore = () => {};
afterEach(() => restore());

const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;

/** Every source that a Polymarket deposit reads. */
function stubSources(replies: Replies = {}) {
	const requests: Sent[] = [];
	function answer(url: string, body?: string): Response {
		const json = (value: unknown, status = 200) =>
			Response.json(value, { status });
		if (url === `${API}/info/exchange`) {
			return json(replies.exchange ?? recorded.exchange);
		}
		if (url === `${API}/info/assets`) {
			return json(replies.assets ?? recorded.assets, replies.assetsStatus);
		}
		if (url === `${API}/info/registered?address=${ACCOUNT}`) {
			return json(
				replies.registered === false
					? recorded.notRegistered
					: recorded.registered,
			);
		}
		if (url === `${API}/account/credentials`) {
			if (replies.unauthorized) return json(recorded.unauthorized, 401);
			return json({
				...documented.credentials,
				...(replies.credentials && { address: replies.credentials }),
			});
		}
		if (url === `${API}/account/deposits?hash=${HASH}`) {
			return json({
				data: replies.deposits ?? documented.deposits.data,
				more: replies.more ?? false,
			});
		}
		if (url === RPC) {
			const [{ to, data }] = JSON.parse(String(body)).params;
			const result =
				to === EXCHANGE &&
				data === `0xbd81579e${PUSD.slice(2).padStart(64, "0")}`
					? replies.supportedAssets === undefined
						? recorded.supportedAssets
						: word(replies.supportedAssets)
					: to === PUSD && data === "0x313ce567"
						? replies.decimals === undefined
							? recorded.decimals
							: word(replies.decimals)
						: undefined;
			if (result) return json({ jsonrpc: "2.0", id: 1, result });
		}
		throw new Error(`No recorded reply for ${url}`);
	}
	const spy = spyOn(globalThis, "fetch").mockImplementation((async (
		url: string,
		init?: RequestInit,
	) => {
		requests.push({
			url: String(url),
			headers: Object.fromEntries(new Headers(init?.headers)),
		});
		return answer(String(url), init?.body as string | undefined);
	}) as unknown as typeof fetch);
	restore = () => spy.mockRestore();
	return { requests, restore };
}

function polymarket(walletAddress: string | null = ACCOUNT): Exchange {
	const broker = createBroker("polymarket", {
		apiKey: PROXY,
		apiSecret: "proxy-secret",
	});
	if (!broker) throw new Error("no polymarket broker");
	if (walletAddress) {
		setWalletAddress(broker, "polymarket account 'primary'", walletAddress);
	}
	return broker;
}

describeDepositVenue("polymarket", venue, {
	"exchange-v1-deposit": {
		broker: () => polymarket(),
		account: ACCOUNT,
		symbol: "pUSD",
		chain: "POLYGON",
		amountAtoms: "16199942",
		sources: (disagrees) =>
			stubSources(
				disagrees
					? { exchange: { ...recorded.exchange, contract: OTHER } }
					: {},
			),
	},
});

async function run(
	action: typeof Action.PrepareDeposit | typeof Action.Deposit,
	symbol: string,
	payload: Record<string, string>,
	broker: Exchange = polymarket(),
) {
	const registered: DepositVenueEntry | undefined = DEPOSIT_VENUES.polymarket;
	DEPOSIT_VENUES.polymarket = { name: "Polymarket", ...venue };
	try {
		const fixture = createActionContext(action, broker, {
			symbol,
			payload,
			policy: testPolicy({ deposit: {} }),
		});
		await (action === Action.Deposit ? handleDeposit : handlePrepareDeposit)(
			fixture.ctx,
		);
		expect(fixture.getCallbackCount()).toBe(1);
		return fixture;
	} finally {
		if (registered) DEPOSIT_VENUES.polymarket = registered;
		else delete DEPOSIT_VENUES.polymarket;
	}
}

const prepare = (
	amountAtoms = "16199942",
	{ symbol = "pUSD", chain = "POLYGON", broker = polymarket() } = {},
) => run(Action.PrepareDeposit, symbol, { chain, amountAtoms }, broker);

const confirm = (payload: Record<string, string> = {}) =>
	run(Action.Deposit, "pUSD", {
		recipientAddress: ACCOUNT,
		amount: "16.199942",
		transactionHash: HASH,
		params: JSON.stringify({ network: "POLYGON" }),
		...payload,
	});

/** Refused with that message, and with no plan. */
function expectRefused(
	fixture: Awaited<ReturnType<typeof run>>,
	message: string,
) {
	expect(fixture.getError()?.message).toContain(message);
	expect(fixture.getResponse()).toBeNull();
}

describe("Polymarket PrepareDeposit", () => {
	test("prepares ExchangeV1.deposit of pUSD to the account", async () => {
		const { requests } = stubSources();
		const fixture = await prepare();
		expect(fixture.getError()).toBeNull();
		expect(fixture.getResult()).toMatchObject({
			method: "exchange-v1-deposit",
			sourceChain: "eip155:137",
			asset: { address: PUSD, symbol: "pUSD", decimals: 6 },
			kind: "evm-contract-call",
			to: EXCHANGE,
			approval: { token: PUSD, spender: EXCHANGE, amountAtoms: "16199942" },
			call: {
				signature: "deposit(address,uint256,address)",
				args: [PUSD, "16199942", ACCOUNT],
				valueAtoms: "0",
			},
			credit: {
				account: ACCOUNT,
				balance: "perps",
				estimatedAtoms: "16199942",
				minimumAtoms: "10000000",
				estimatedFeeAtoms: "0",
				maxFeeAtoms: "0",
				nativeFeeAtoms: null,
			},
			preconditions: {
				accountKnown: true,
				senderMustMatchAccount: false,
				requiresBrokerTransfer: false,
			},
			confirmation: { action: "Deposit", params: { network: "POLYGON" } },
		});
		expect(JSON.stringify(fixture.getResult())).toContain(
			"a plain transfer is not credited",
		);
		// The recorded deposit's event names the same token, amount and account.
		const { topics, data } = recorded.deposit;
		expect(topics[2]).toEndWith(PUSD.slice(2));
		expect(data).toBe(`${word(16199942n)}${word(BigInt(ACCOUNT)).slice(2)}`);
		// The proxy credentials go only to the account's own reads.
		for (const { url, headers } of requests) {
			expect(headers["polymarket-secret"]).toBe(
				url === `${API}/account/credentials` ? "proxy-secret" : undefined,
			);
		}
	});

	// The contract takes 5 pUSD; the documented minimum is 10.
	test.each([
		"1",
		"5000000",
		"9999999",
	])("refuses %s atoms, below the documented minimum", async (amountAtoms) => {
		stubSources();
		expectRefused(
			await prepare(amountAtoms),
			"deposit_amount_below_minimum: Polymarket takes no less than 10000000 atoms of pUSD",
		);
	});

	test("takes exactly the minimum", async () => {
		stubSources();
		expect((await prepare("10000000")).getError()).toBeNull();
	});

	test("holds a larger on-chain minimum", async () => {
		stubSources({ supportedAssets: 20_000_000n });
		expectRefused(
			await prepare("19999999"),
			"takes no less than 20000000 atoms",
		);
		expect((await prepare("20000000")).getError()).toBeNull();
	});

	test.each([
		"USDC",
		"USDC.e",
		"POL",
		"USDT",
	])("refuses %s before it reads", async (symbol) => {
		const { requests } = stubSources();
		expectRefused(
			await prepare("16199942", { symbol }),
			"deposit_method_unsupported: A Polymarket deposit takes only pUSD",
		);
		expect(requests).toEqual([]);
	});

	test.each([
		"ETHEREUM",
		"ARBITRUM",
		"BASE",
	])("refuses a deposit from %s before it reads", async (chain) => {
		const { requests } = stubSources();
		expectRefused(
			await prepare("16199942", { chain }),
			"deposit_method_unsupported: A Polymarket deposit is sent on POLYGON",
		);
		expect(requests).toEqual([]);
	});

	test("refuses a sandbox account", async () => {
		const { requests } = stubSources();
		const broker = polymarket();
		broker.isSandboxModeEnabled = true;
		expectRefused(
			await prepare("16199942", { broker }),
			"Polymarket Perps has no testnet",
		);
		expect(requests).toEqual([]);
	});

	test("refuses an account with no wallet address", async () => {
		const { requests } = stubSources();
		expectRefused(
			await prepare("16199942", { broker: polymarket(null) }),
			"set CEX_BROKER_POLYMARKET_WALLET_ADDRESS",
		);
		expect(requests).toEqual([]);
	});

	test("refuses credentials from request metadata", async () => {
		const { requests } = stubSources();
		const metadata = new Metadata();
		metadata.set("api-key", PROXY);
		metadata.set("api-secret", "proxy-secret");
		const broker = createBroker("polymarket", metadata);
		if (!broker) throw new Error("no polymarket broker");
		expectRefused(
			await prepare("16199942", { broker }),
			"needs a configured account",
		);
		expect(requests).toEqual([]);
	});

	test("refuses an address with no Perps account", async () => {
		stubSources({ registered: false });
		const fixture = await prepare();
		expectRefused(
			fixture,
			`deposit_account_unknown: Polymarket has no Perps account for ${ACCOUNT}`,
		);
		expect(fixture.getError()?.code).toBe(grpc.status.FAILED_PRECONDITION);
	});

	// A Safe or deposit wallet that was set as the wallet address.
	test("refuses an address that the credentials do not read", async () => {
		stubSources({ credentials: OTHER });
		expectRefused(
			await prepare(),
			`is not the Perps account ${OTHER} of the configured credentials`,
		);
	});

	test("refuses when the credentials are not accepted", async () => {
		stubSources({ unauthorized: true });
		const fixture = await prepare();
		expect(fixture.getError()?.code).toBe(grpc.status.UNAUTHENTICATED);
		expect(fixture.getResponse()).toBeNull();
	});

	test.each<[string, Replies, string]>([
		[
			"another contract",
			{ exchange: { ...recorded.exchange, contract: OTHER } },
			"names the deposit contract",
		],
		[
			"another chain",
			{ exchange: { ...recorded.exchange, chain_id: 1 } },
			"names the deposit contract",
		],
		[
			"another pUSD",
			{ assets: [{ ...PUSD_ASSET, address: OTHER }] },
			"does not name",
		],
		["no pUSD", { assets: [] }, "does not name"],
		["pUSD twice", { assets: [PUSD_ASSET, PUSD_ASSET] }, "does not name"],
		["other decimals on chain", { decimals: 18n }, "does not have the 6"],
		[
			"a contract that takes no pUSD",
			{ supportedAssets: 0n },
			"does not take pUSD now",
		],
		[
			"an unreadable asset list",
			{ assetsStatus: 500 },
			"observation_unavailable",
		],
		["an unexpected answer", { exchange: {} }, "observation_unavailable"],
	])("gives no plan with %s", async (_, replies, message) => {
		stubSources(replies);
		expectRefused(await prepare(), message);
	});
});

describe("Polymarket Deposit", () => {
	test("credits the one confirmed record of the transaction", async () => {
		const { requests } = stubSources();
		const fixture = await confirm();
		expect(fixture.getError()).toBeNull();
		expect(fixture.getResult()).toMatchObject({
			status: "credited",
			observedAddress: ACCOUNT,
			observedAmount: 16.199942,
			creditedAt: RECORD?.confirmed_timestamp,
			brokerNetworkId: "POLYGON",
			raw: { hash: HASH },
		});
		expect(requests.map(({ url }) => url)).toEqual([
			`${API}/account/credentials`,
			`${API}/account/deposits?hash=${HASH}`,
		]);
		expect(requests[1]?.headers).toMatchObject({
			"polymarket-proxy": PROXY,
			"polymarket-secret": "proxy-secret",
		});
	});

	test.each<[string, Replies["deposits"], string]>([
		["a pending record", [{ ...RECORD, status: "pending" }], "pending"],
		["a removed record", [{ ...RECORD, status: "removed" }], "pending"],
		["two matching records", [{ ...RECORD }, { ...RECORD }], "pending"],
		["no record", [], "not_found"],
		["another account's record", [{ ...RECORD, to: OTHER }], "not_found"],
		["another asset's record", [{ ...RECORD, asset: "USDC" }], "not_found"],
		[
			"another transaction's record",
			[{ ...RECORD, hash: `0x${"2".repeat(64)}` }],
			"not_found",
		],
	])("does not credit %s", async (_, deposits, status) => {
		stubSources({ deposits });
		const fixture = await confirm();
		expect(fixture.getError()).toBeNull();
		expect(fixture.getResult()).toMatchObject({ status, raw: null });
	});

	test("credits the confirmed record beside a removed one", async () => {
		stubSources({
			deposits: [{ ...RECORD, status: "removed" }, { ...RECORD }],
		});
		expect((await confirm()).getResult()).toMatchObject({
			status: "credited",
		});
	});

	test("refuses another amount", async () => {
		stubSources();
		const fixture = await confirm({ amount: "16" });
		expectRefused(fixture, "deposit_amount_mismatch");
		expect(fixture.getError()?.code).toBe(grpc.status.FAILED_PRECONDITION);
	});

	test.each<[string, Replies, string]>([
		["more records than it read", { more: true }, "observation_unavailable"],
		[
			"an unknown record status",
			{ deposits: [{ ...RECORD, status: "failed" }] },
			"deposit_observation_unavailable",
		],
		[
			"credentials of another account",
			{ credentials: OTHER },
			"deposit_account_unknown",
		],
		["refused credentials", { unauthorized: true }, "AuthenticationError"],
	])("reports nothing with %s", async (_, replies, message) => {
		stubSources(replies);
		expectRefused(await confirm(), message);
	});

	test("refuses what is not a transaction hash", async () => {
		const { requests } = stubSources();
		const fixture = await confirm({ transactionHash: "0x1" });
		expect(fixture.getError()?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(requests).toEqual([]);
	});
});
