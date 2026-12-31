import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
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
import {
	paradexAccountAddress,
	paradex as venue,
} from "../../src/helpers/deposit-venues/paradex";
import { describeDepositVenue } from "../deposit-conformance";
import mainnet from "../fixtures/paradex-deposit/mainnet.json";
import testnet from "../fixtures/paradex-deposit/testnet.json";
import transfers from "../fixtures/paradex-deposit/transfers.json";
import { json, stubSources } from "../hyperliquid-deposit-fixtures";
import { createActionContext, testPolicy } from "../order-bounds-fixtures";

/**
 * Replies recorded from Paradex's API, its Starknet RPC and an Ethereum RPC,
 * for the EVM account of a public test wallet. Tests answer from these and never open
 * a connection.
 */

/** A public test wallet, which holds nothing, and a made-up read-only token. */
const KEY = `0x${"11".repeat(32)}`;
const TOKEN = "eyJtYWRl.eyJ1cCI6MX0.c2lnbmF0dXJl";
const WALLET = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";
const ACCOUNT = mainnet.onboarding.address;
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const BRIDGE = "0xe3cbe3a636ab6a754e9e41b12b09d09ce9e53db3";
const PARACLEAR = mainnet.config.paraclear_address;
const FEE = "100000000000000";
const HASH = transfers.results[0]?.external_txn_hash as string;

/** starknet_keccak of each view that the venue calls. */
const VIEWS: Record<string, keyof typeof mainnet.views> = {
	"0x2dd3fc201e4da6681550a76dd6493603d5993cb332beba76c0e7ee17c4b4605":
		"get_l1_token",
	"0x473f4181772b6fff257a1e284b643e912d226f527bc022049724012df6f895":
		"get_deposits_paused",
	"0x3a8fd021b249d2f94a40df44ca3ff4dc113856886cb7bedae523721d76db438":
		"getSettlementTokenAsset",
	"0x39087e313f236a6ccf298bbd8c86d76aa7405e7c3e8d30e6d50609f57bb844d":
		"get_authorized_bridges",
};

const IS_OWNER = `0x${"d682fdeedea6d7edc10c60b7f4feb26bba9c226f7f49d20537e0a5c8e4dca4"}`;

type Entry = Record<string, unknown>;
type Replies = {
	fixture?: typeof mainnet | typeof testnet;
	config?: Record<string, unknown>;
	token?: Record<string, unknown>;
	extraToken?: Record<string, unknown>;
	onboarding?: Record<string, unknown>;
	onboardingStatus?: number;
	/** The accounts that GET /account/info answers for the read-only token. */
	tokenAccounts?: string[];
	/** The deployed account's answer to is_owner; absent: not deployed. */
	isOwner?: string;
	transfersStatus?: number;
	views?: Partial<Record<keyof typeof mainnet.views, string[]>>;
	serviced?: string;
	fee?: bigint;
	estimate?: Record<string, unknown> | "error";
	/** One page of transfers each. */
	pages?: Entry[][];
};

const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;

function stubParadexSources(replies: Replies = {}) {
	const fixture = replies.fixture ?? mainnet;
	const api =
		fixture === mainnet
			? "https://api.prod.paradex.trade/v1"
			: "https://api.testnet.paradex.trade/v1";
	const pages = replies.pages ?? [transfers.results];
	const config = {
		...fixture.config,
		bridged_tokens: [
			...fixture.config.bridged_tokens.map((token) =>
				token.symbol === "USDC" ? { ...token, ...replies.token } : token,
			),
			...(replies.extraToken ? [replies.extraToken] : []),
		],
		...replies.config,
	};
	const answer = (result: unknown) => json({ jsonrpc: "2.0", id: 1, result });
	return stubSources(({ url, body }) => {
		if (url === `${api}/system/config`) return json(config);
		if (url.startsWith(`${api}/onboarding?`)) {
			return json(
				{ ...fixture.onboarding, ...replies.onboarding },
				replies.onboardingStatus ?? 200,
			);
		}
		if (url === `${api}/account/info`) {
			// responses.GetAccountsInfoResponse of the published API description.
			const accounts = replies.tokenAccounts ?? [fixture.onboarding.address];
			return json({ results: accounts.map((account) => ({ account })) });
		}
		if (url.startsWith(`${api}/transfers?`)) {
			const page = Number(new URL(url).searchParams.get("cursor") ?? 0);
			return json(
				{
					results: pages[page],
					next: page + 1 < pages.length ? String(page + 1) : null,
				},
				replies.transfersStatus ?? 200,
			);
		}
		if (url === fixture.config.starknet_fullnode_rpc_url) {
			if (body?.method === "starknet_estimateMessageFee") {
				return replies.estimate === "error"
					? json({
							jsonrpc: "2.0",
							id: 1,
							error: { code: 40, message: "Contract error" },
						})
					: answer({ ...fixture.estimate, ...replies.estimate });
			}
			const [{ entry_point_selector }] = body?.params as [
				{ entry_point_selector: string },
			];
			if (entry_point_selector === IS_OWNER) {
				return replies.isOwner === undefined
					? json({
							jsonrpc: "2.0",
							id: 1,
							error: { code: 20, message: "Contract not found" },
						})
					: answer([replies.isOwner]);
			}
			const view = VIEWS[entry_point_selector];
			return view && answer(replies.views?.[view] ?? fixture.views[view]);
		}
		if (url.endsWith(".publicnode.com")) {
			const [{ data }] = body?.params as [{ data: string }];
			if (data.startsWith("0x0c6f8664")) {
				return answer(replies.serviced ?? fixture.isServicingToken);
			}
			return answer(
				replies.fee === undefined
					? fixture.estimateDepositFeeWei
					: word(replies.fee),
			);
		}
		return undefined;
	});
}

function paradex(
	wallet = WALLET,
	sandbox = false,
	apiSecret = TOKEN,
): Exchange {
	const broker = createBroker("paradex", { apiKey: wallet, apiSecret });
	if (!broker) throw new Error("no paradex broker");
	if (sandbox) broker.setSandboxMode(true);
	return broker;
}

describeDepositVenue("paradex", venue, {
	"starkgate-deposit": {
		broker: paradex,
		account: WALLET,
		symbol: "USDC",
		chain: "ETHEREUM",
		amountAtoms: "25000000",
		sources: (disagrees) =>
			stubParadexSources(
				disagrees ? { token: { l1_bridge_address: PARACLEAR } } : {},
			),
	},
});

let restore = () => {};

function sources(replies: Replies = {}) {
	restore();
	const stub = stubParadexSources(replies);
	restore = stub.restore;
	return stub.requests;
}

/** The handlers find the venue while the tests of a group run. */
function registerVenue(): void {
	let registered: DepositVenueEntry | undefined;
	beforeAll(() => {
		registered = DEPOSIT_VENUES.paradex;
		DEPOSIT_VENUES.paradex = { name: "paradex", ...venue };
	});
	afterAll(() => {
		if (registered) DEPOSIT_VENUES.paradex = registered;
		else delete DEPOSIT_VENUES.paradex;
	});
	afterEach(() => restore());
}

async function run(
	action: typeof Action.PrepareDeposit | typeof Action.Deposit,
	symbol: string,
	payload: Record<string, string>,
	broker = paradex(),
) {
	const fixture = createActionContext(action, broker, {
		symbol,
		payload,
		policy: testPolicy({ deposit: {} }),
	});
	fixture.ctx.cex = "paradex";
	fixture.ctx.normalizedCex = "paradex";
	await (action === Action.Deposit ? handleDeposit : handlePrepareDeposit)(
		fixture.ctx,
	);
	expect(fixture.getCallbackCount()).toBe(1);
	return fixture;
}

const prepare = (
	amountAtoms = "25000000",
	{ symbol = "USDC", chain = "ETHEREUM", broker = paradex() } = {},
) => run(Action.PrepareDeposit, symbol, { chain, amountAtoms }, broker);

const confirm = (claim: Record<string, string> = {}, broker = paradex()) =>
	run(
		Action.Deposit,
		"USDC",
		{
			recipientAddress: WALLET,
			amount: "25",
			transactionHash: HASH,
			params: '{"network":"ETHEREUM"}',
			...claim,
		},
		broker,
	);

describe("PrepareDeposit on Paradex", () => {
	registerVenue();

	test("deposits to Paraclear for the account's Paradex address", async () => {
		const requests = sources();
		const fixture = await prepare();
		expect(fixture.getError()).toBeNull();
		const plan = fixture.getResult();
		expect(plan).toMatchObject({
			method: "starkgate-deposit",
			sourceChain: "eip155:1",
			asset: { address: USDC, symbol: "USDC", decimals: 6 },
			to: BRIDGE,
			approval: { token: USDC, spender: BRIDGE, amountAtoms: "25000000" },
			call: {
				signature: "depositWithMessage(address,uint256,uint256,uint256[])",
				args: [USDC, "25000000", PARACLEAR, [ACCOUNT]],
				valueAtoms: FEE,
			},
			credit: {
				account: WALLET,
				estimatedAtoms: "25000000",
				nativeFeeAtoms: FEE,
			},
			confirmation: { action: "Deposit", params: { network: "ETHEREUM" } },
		});
		expect(plan.preconditions.warnings[0]).toContain(ACCOUNT);
		expect(plan.preconditions.warnings).toEqual(
			expect.arrayContaining([expect.stringContaining("0.0001 ETH")]),
		);
		// The message that was tried on Paradex's chain is this deposit's.
		const estimate = requests.find(
			({ body }) => body?.method === "starknet_estimateMessageFee",
		)?.body?.params as [{ payload: string[] }];
		expect(estimate[0].payload).toEqual([
			USDC,
			WALLET,
			PARACLEAR,
			"0x17d7840",
			"0x0",
			"0x1",
			ACCOUNT,
		]);
	});

	test.each([
		["ETH", "ETHEREUM"],
		["DIME", "ETHEREUM"],
		["USDC", "ARBITRUM"],
		["USDC", "STARKNET"],
		["USDC", "SEPOLIA"],
	])("refuses %s on %s before it reads", async (symbol, chain) => {
		const requests = sources();
		const fixture = await prepare("25000000", { symbol, chain });
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported",
		);
		expect(requests).toEqual([]);
	});

	test("derives the address that Paradex gives for the wallet", () => {
		expect(paradexAccountAddress(WALLET)).toBe(ACCOUNT);
		expect(paradexAccountAddress(WALLET)).toBe(testnet.onboarding.address);
	});

	test("asks a deployed account whether the wallet still owns it", async () => {
		const requests = sources({ isOwner: "0x1" });
		expect((await prepare()).getError()).toBeNull();
		const asked = requests
			.map(({ body }) => (body?.params as [Record<string, unknown>])?.[0])
			.find((call) => call?.entry_point_selector === IS_OWNER);
		// The signer is Eip191 (3) and the wallet.
		expect(asked).toMatchObject({
			contract_address: ACCOUNT,
			calldata: ["0x3", WALLET],
		});

		sources({ isOwner: "0x0" });
		const fixture = await prepare();
		expect(fixture.getError()?.message).toStartWith("deposit_account_unknown");
		expect(fixture.getResponse()).toBeNull();
	});

	test("takes at most 500000 USDC at once", async () => {
		sources();
		expect((await prepare("500000000000")).getError()).toBeNull();
		const requests = sources();
		const fixture = await prepare("500000000001");
		expect(fixture.getError()?.message).toStartWith(
			"deposit_amount_above_maximum",
		);
		expect(requests).toEqual([]);
	});

	test.each<[string, Replies, string]>([
		[
			"an account that is not onboarded",
			{ onboarding: { exists: false } },
			"deposit_account_unknown",
		],
		[
			"a wallet that has an older Starknet-key account",
			{ onboardingStatus: 400 },
			"deposit_account_unknown",
		],
		[
			"another account than the wallet's",
			{ onboarding: { address: PARACLEAR } },
			"names another account",
		],
		[
			"an EVM address as the Paradex account",
			{ onboarding: { address: WALLET } },
			"names another account",
		],
		["another L1 chain", { config: { l1_chain_id: "5" } }, "l1_chain_id"],
		[
			"another Paraclear",
			{ config: { paraclear_address: ACCOUNT } },
			"paraclear_address",
		],
		[
			"an RPC outside paradex.trade",
			{ config: { starknet_fullnode_rpc_url: "https://paradex.example" } },
			"starknet_fullnode_rpc_url",
		],
		["other decimals", { token: { decimals: 18 } }, "decimals"],
		[
			"another USDC",
			{ token: { l1_token_address: BRIDGE } },
			"l1_token_address",
		],
		[
			"another bridge",
			{ token: { l1_bridge_address: PARACLEAR } },
			"l1_bridge_address",
		],
		[
			"another Paradex USDC",
			{ token: { l2_token_address: ACCOUNT } },
			"l2_token_address",
		],
		[
			"another Paradex bridge",
			{ token: { l2_bridge_address: ACCOUNT } },
			"l2_bridge_address",
		],
		[
			"two USDC entries",
			{ extraToken: { ...mainnet.config.bridged_tokens[0] } },
			"USDC entry",
		],
		[
			"a bridge that does not serve USDC",
			{ serviced: word(0n) },
			"do not link",
		],
		[
			"a Paradex bridge of another token",
			{ views: { get_l1_token: [BRIDGE] } },
			"do not link",
		],
		[
			"another settlement token",
			{ views: { getSettlementTokenAsset: [ACCOUNT] } },
			"do not link",
		],
		[
			"a bridge that Paraclear does not authorize",
			{ views: { get_authorized_bridges: ["0x1", ACCOUNT] } },
			"do not link",
		],
		[
			"paused deposits",
			{ views: { get_deposits_paused: ["0x1"] } },
			"paused deposits",
		],
		["no message fee", { fee: 0n }, "would not take"],
		[
			"a message fee above the bridge's limit",
			{ fee: 10n ** 16n + 1n },
			"would not take",
		],
		["a message that fails", { estimate: "error" }, "observation_unavailable"],
		[
			"a fee that does not cover the message",
			{ estimate: { overall_fee: "0x5af3107a4001" } },
			"does not cover",
		],
		[
			"a fee estimate in another unit",
			{ estimate: { unit: "FRI" } },
			"observation_unavailable",
		],
	])("gives no plan for %s", async (_, replies, error) => {
		sources(replies);
		const fixture = await prepare();
		expect(fixture.getError()?.message).toContain(error);
		expect(fixture.getResponse()).toBeNull();
	});

	test("sends no secret of the account to prepare", async () => {
		const requests = sources();
		const fixture = await prepare("25000000", {
			broker: paradex(WALLET, false, KEY),
		});
		expect(fixture.getError()).toBeNull();
		expect(JSON.stringify(requests)).not.toContain(KEY.slice(2));
	});

	test("uses no credentials from a request", async () => {
		const requests = sources();
		const metadata = new grpc.Metadata();
		metadata.set("api-key", WALLET);
		metadata.set("api-secret", KEY);
		const broker = createBroker("paradex", metadata) as Exchange;
		const fixture = await prepare("25000000", { broker });
		expect(fixture.getError()?.message).toContain("configured account");
		expect(requests).toEqual([]);
	});

	test("pins the Sepolia contracts in sandbox mode", async () => {
		sources({ fixture: testnet, onboarding: { exists: true } });
		const fixture = await prepare("25000000", {
			chain: "SEPOLIA",
			broker: paradex(WALLET, true),
		});
		expect(fixture.getError()).toBeNull();
		expect(fixture.getResult()).toMatchObject({
			sourceChain: "eip155:11155111",
			to: "0x84162062cca7e45466bf07186450f050ae314adc",
			call: {
				args: [
					"0x29a873159d5e14acbd63913d4a7e2df04570c666",
					"25000000",
					testnet.config.paraclear_address,
					[testnet.onboarding.address],
				],
			},
		});
	});
});

describe("Deposit on Paradex", () => {
	registerVenue();
	const entry = transfers.results[0] as Entry;

	test("is credited by the one transfer of the transaction", async () => {
		sources();
		const fixture = await confirm();
		expect(fixture.getResult()).toMatchObject({
			status: "credited",
			observedAmount: 25,
			observedAddress: WALLET,
			creditedAt: entry.last_updated_at,
			raw: entry,
		});
	});

	test("accepts a token that answers for several accounts", async () => {
		sources({ tokenAccounts: [PARACLEAR, ACCOUNT] });
		expect((await confirm()).getResult().status).toBe("credited");
	});

	test("does not call a failed transfer final", async () => {
		sources({ pages: [[{ ...entry, status: "FAILED" }]] });
		expect((await confirm()).getResult()).toMatchObject({
			status: "pending",
			reason:
				"The venue reports the deposit as failed; check before sending again",
		});
	});

	test("reads every page before it credits", async () => {
		const requests = sources({ pages: [[entry], [{ ...entry, id: "2" }]] });
		expect((await confirm()).getResult()).toMatchObject({ status: "pending" });
		expect(requests.some(({ url }) => url.includes("cursor=1"))).toBe(true);
	});

	test.each<[string, Entry[], string]>([
		["no transfer", [], "not_found"],
		[
			"another transaction",
			[{ ...entry, external_txn_hash: `0x${"12".repeat(32)}` }],
			"not_found",
		],
		["a withdrawal", [{ ...entry, kind: "WITHDRAWAL" }], "not_found"],
		["another token", [{ ...entry, token: "DIME" }], "not_found"],
		["another account", [{ ...entry, account: PARACLEAR }], "not_found"],
		["a pending transfer", [{ ...entry, status: "PENDING" }], "pending"],
		["an available transfer", [{ ...entry, status: "AVAILABLE" }], "pending"],
		["a failed transfer", [{ ...entry, status: "FAILED" }], "pending"],
		["two matching transfers", [entry, { ...entry, id: "2" }], "pending"],
	])("is not credited with %s", async (_, page, status) => {
		sources({ pages: [page] });
		expect((await confirm()).getResult().status).toBe(status);
	});

	test("refuses another amount", async () => {
		sources();
		const fixture = await confirm({ amount: "24.5" });
		expect(fixture.getError()?.message).toStartWith("deposit_amount_mismatch");
	});

	test("reports nothing when the history gives no amount", async () => {
		const { amount: _, ...partial } = entry;
		sources({ pages: [[partial]] });
		const fixture = await confirm();
		expect(fixture.getError()?.message).toStartWith(
			"deposit_observation_unavailable",
		);
	});

	test("never sends a private key as the token", async () => {
		const requests = sources();
		const fixture = await confirm({}, paradex(WALLET, false, KEY));
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported",
		);
		expect(requests.some(({ url }) => url.includes("transfers"))).toBe(false);
		expect(JSON.stringify(requests)).not.toContain(KEY.slice(2));
	});

	test.each<[string, Replies, string]>([
		[
			"a token of another account",
			{ tokenAccounts: [PARACLEAR] },
			"deposit_address_mismatch",
		],
		["a refused token", { transfersStatus: 401 }, "AuthenticationError"],
	])("reports nothing with %s", async (_, replies, error) => {
		sources(replies);
		const fixture = await confirm();
		expect(fixture.getError()?.message).toStartWith(error);
		expect(fixture.getResponse()).toBeNull();
	});

	test("refuses a claim that is not an Ethereum transaction", async () => {
		const requests = sources();
		const fixture = await confirm({ transactionHash: "0x12" });
		expect(fixture.getError()?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(requests).toEqual([]);
	});
});
