import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Metadata } from "@grpc/grpc-js";
import type { Exchange } from "ccxt";
import { setWalletAddress } from "../../src/helpers/account-address";
import { createBroker } from "../../src/helpers/broker";
import type { DepositClaim } from "../../src/helpers/deposit-credit";
import { aster as venue } from "../../src/helpers/deposit-venues/aster";
import { prepareVenueDeposit } from "../../src/helpers/deposit-venues/index";
import { describeDepositVenue } from "../deposit-conformance";
import recorded from "../fixtures/aster-deposit/mainnet.json";

/**
 * Replies recorded from Aster's asset list and its vaults. Aster's history needs
 * an account's key, so its entry follows the documented example, filled with one
 * public deposit. Tests answer from these and never open a connection.
 */

const ACCOUNT = recorded.account;
/** An API wallet's key and address. The account's own key is never held. */
const SIGNER_KEY = `0x${"11".repeat(32)}`;
const SIGNER = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";

const ASSETS_URL =
	"https://www.asterdex.com/bapi/futures/v1/public/future/aster/deposit/assets";
const HISTORY_URL =
	"https://fapi.asterdex.com/fapi/v3/aster/deposit-withdraw-history";
const RPC_CHAINS: Record<string, "1" | "56" | "42161"> = {
	"https://ethereum-rpc.publicnode.com": "1",
	"https://bsc-dataseed.bnbchain.org": "56",
	"https://arb1.arbitrum.io/rpc": "42161",
};

const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const NATIVE = "0xfdae1ba7c826abdc4c99903c8056f82a1a04a615";
const VAULTS = {
	ETHEREUM: "0x604dd02d620633ae427888d41bfd15e38483736e",
	BNB: "0x128463a60784c4d3f46c23af3f65ed859ba87974",
	ARBITRUM: "0x9e36cb86a159d479ced94fa05036f235ac40e1d5",
};
const word = (value: bigint | number) => value.toString(16).padStart(64, "0");

type Replies = {
	history?: unknown[];
	historyStatus?: number;
	paused?: boolean;
	native?: string;
	/** Replaces the vault's answer to supportToken for every asset. */
	supportToken?: string;
	/** Replaces the receipt of the recorded deposit; null: not mined. */
	receipt?: unknown;
	/** Changes every entry of Aster's asset list. */
	asset?: Record<string, unknown>;
};

type Sent = { url: string; method?: string; body?: string };

function stubAsterSources(replies: Replies = {}) {
	const requests: Sent[] = [];
	const answer = (value: unknown, status = 200) =>
		new Response(JSON.stringify(value), { status });
	const spy = spyOn(globalThis, "fetch").mockImplementation((async (
		input: string,
		init?: RequestInit,
	) => {
		const url = String(input);
		const body = init?.body === undefined ? undefined : String(init.body);
		requests.push({ url, method: init?.method, body });
		if (url.startsWith(`${ASSETS_URL}?`)) {
			const query = new URL(url).searchParams;
			const lists = recorded.assets[
				query.get("accountType") as "perp" | "spot"
			] as Record<string, Record<string, unknown>[]>;
			const data = lists[query.get("chainIds") ?? ""] ?? [];
			return answer({
				code: "000000",
				data: data.map((entry) => ({ ...entry, ...replies.asset })),
			});
		}
		if (url === HISTORY_URL) {
			return replies.historyStatus
				? answer({ code: -1000, msg: "refused" }, replies.historyStatus)
				: answer(replies.history ?? recorded.history);
		}
		const chainId = RPC_CHAINS[url];
		if (chainId) {
			const { method, params } = JSON.parse(body ?? "") as {
				method: string;
				params: [{ data: string }];
			};
			if (method === "eth_getTransactionReceipt") {
				const receipt =
					replies.receipt === undefined ? recorded.receipt : replies.receipt;
				return answer({ jsonrpc: "2.0", id: 1, result: receipt });
			}
			if (method === "eth_getBlockByNumber") {
				const timestamp = `0x${(recorded.deposit.time / 1000).toString(16)}`;
				return answer({ jsonrpc: "2.0", id: 1, result: { timestamp } });
			}
			const [{ data }] = params;
			const chain = recorded.chain[chainId];
			const tokens = chain.supportToken as Record<string, string>;
			const result = {
				"0xa0cf0aea": replies.native
					? `0x${replies.native.slice(2).padStart(64, "0")}`
					: chain.native,
				"0x5c975abb": replies.paused ? `0x${word(1)}` : chain.paused,
				"0x2a4f1621":
					replies.supportToken ??
					tokens[`0x${data.slice(-40)}`] ??
					recorded.unsupportedToken,
			}[data.slice(0, 10)];
			return answer({ jsonrpc: "2.0", id: 1, result });
		}
		throw new Error(`No recorded reply for ${url}`);
	}) as unknown as typeof fetch);
	return { requests, restore: () => spy.mockRestore() };
}

function aster(
	options: { secret?: string; wallet?: string | null } = {},
): Exchange {
	const broker = createBroker("aster", {
		apiKey: SIGNER,
		apiSecret: options.secret ?? SIGNER_KEY,
	});
	if (!broker) throw new Error("no aster broker");
	if (options.wallet !== null) {
		setWalletAddress(broker, "aster", options.wallet ?? ACCOUNT);
	}
	return broker;
}

describeDepositVenue("aster", venue, {
	"astherus-vault-deposit": {
		broker: aster,
		account: ACCOUNT,
		symbol: "USDT",
		chain: "ETHEREUM",
		amountAtoms: recorded.deposit.amountAtoms,
		sources: (disagrees) =>
			stubAsterSources(
				disagrees ? { supportToken: recorded.unsupportedToken } : {},
			),
	},
});

let restore = () => {};
afterEach(() => restore());

function sources(replies: Replies = {}) {
	restore();
	const stub = stubAsterSources(replies);
	restore = stub.restore;
	return stub.requests;
}

type Deposit = {
	broker?: Exchange;
	symbol?: string;
	chain?: string;
	amountAtoms?: string;
	params?: Record<string, string>;
};

async function prepare({
	broker = aster(),
	symbol = "USDT",
	chain = "ETHEREUM",
	amountAtoms = recorded.deposit.amountAtoms,
	params,
}: Deposit = {}) {
	const request = venue.parse(broker, symbol, chain, params);
	return prepareVenueDeposit("aster", venue, request, { amountAtoms });
}

describe("Aster deposit plan", () => {
	test("approves a token and calls depositFor for the perps balance", async () => {
		sources();
		const plan = await prepare();
		expect(plan).toMatchObject({
			sourceChain: "eip155:1",
			asset: { address: USDT, symbol: "USDT", decimals: 6 },
			kind: "evm-contract-call",
			to: VAULTS.ETHEREUM,
			approval: {
				token: USDT,
				spender: VAULTS.ETHEREUM,
				amountAtoms: "2030000000",
			},
			call: {
				signature: "depositFor(address,address,uint256,uint256)",
				args: [USDT, ACCOUNT, "2030000000", "1"],
				valueAtoms: "0",
			},
			credit: {
				account: ACCOUNT,
				balance: "perps",
				minimumAtoms: "1",
				nativeFeeAtoms: null,
			},
			preconditions: { accountKnown: true, senderMustMatchAccount: false },
			confirmation: {
				action: "Deposit",
				params: { network: "ETHEREUM", balance: "perps" },
			},
		});
	});

	test("chooses the spot balance with broker 1000", async () => {
		sources();
		const plan = await prepare({ params: { balance: "spot" } });
		expect(plan.call?.args[3]).toBe("1000");
		expect(plan.credit.balance).toBe("spot");
	});

	test.each([
		["ETH", "ARBITRUM", "eip155:42161", VAULTS.ARBITRUM],
		["BNB", "BEP20", "eip155:56", VAULTS.BNB],
		["ETH", "ERC20", "eip155:1", VAULTS.ETHEREUM],
	])("sends %s on %s as the call's value", async (symbol, chain, id, to) => {
		sources();
		const plan = await prepare({ symbol, chain, amountAtoms: "1000" });
		expect(plan).toMatchObject({
			sourceChain: id,
			asset: { address: "native", symbol, decimals: 18 },
			to,
			approval: null,
			call: { args: [NATIVE, ACCOUNT, "1000", "1"], valueAtoms: "1000" },
		});
	});

	test("signs the account check with the API wallet key", async () => {
		const requests = sources();
		await prepare();
		const sent = requests.find(({ url }) => url === HISTORY_URL);
		expect(sent?.method).toBe("POST");
		const body = new URLSearchParams(sent?.body);
		expect(body.get("user")).toBe(ACCOUNT);
		expect(body.get("signer")).toBe(SIGNER);
		expect(body.get("signature")).toMatch(/^0x[0-9a-f]{130}$/);
		expect(sent?.body).not.toContain(SIGNER_KEY.slice(2));
	});
});

describe("Aster deposits that would lose funds", () => {
	/** Refused from the request alone, before any source is read. */
	test.each<[string, Deposit, string]>([
		["a testnet chain", { chain: "SEPOLIA" }, "not SEPOLIA"],
		["Solana", { chain: "SOLANA" }, "not SOLANA"],
		["Sui", { chain: "SUI" }, "not SUI"],
		["a chain with no vault", { chain: "BASE" }, "not BASE"],
		["an inherited name", { chain: "constructor" }, "not CONSTRUCTOR"],
		["another broker value", { params: { broker: "2" } }, "only parameter"],
		["another balance", { params: { balance: "1000" } }, "perps or spot"],
		[
			"a testnet account",
			{ broker: Object.assign(aster(), { isSandboxModeEnabled: true }) },
			"testnet",
		],
		["no wallet address", { broker: aster({ wallet: null }) }, "WALLET"],
		[
			"no API wallet key",
			{ broker: aster({ secret: "unused" }) },
			"API wallet",
		],
		[
			"the wallet's own key",
			{ broker: aster({ wallet: SIGNER }) },
			"wallet's own key",
		],
	])("refuses %s", async (_, deposit, message) => {
		const requests = sources();
		await expect(prepare(deposit)).rejects.toThrow(message);
		expect(requests).toEqual([]);
	});

	test("refuses credentials from request metadata", async () => {
		const requests = sources();
		const metadata = new Metadata();
		metadata.set("api-key", SIGNER);
		metadata.set("api-secret", SIGNER_KEY);
		const broker = createBroker("aster", metadata) as Exchange;
		await expect(prepare({ broker })).rejects.toThrow("configured account");
		expect(requests).toEqual([]);
	});

	test.each<[string, Replies, Deposit, string]>([
		["an asset Aster does not list", {}, { symbol: "PEPE" }, "does not take"],
		[
			"a spot asset sent to perps",
			{},
			{ symbol: "BIO" },
			"does not take BIO into its perps balance",
		],
		[
			"an asset taken another way",
			{ asset: { depositType: "other" } },
			{},
			"another way",
		],
		[
			"an asset list that names no token as native",
			{ asset: { isNative: true } },
			{},
			"unexpected answer",
		],
		[
			"a token that the vault does not list",
			{ supportToken: recorded.unsupportedToken },
			{},
			"does not list USDT",
		],
		[
			"decimals that the vault does not have",
			{ asset: { decimals: 18 } },
			{},
			"does not list USDT",
		],
		["a paused vault", { paused: true }, {}, "paused"],
		[
			"a contract that is not the vault",
			{ native: VAULTS.BNB },
			{},
			"not Aster's vault",
		],
		[
			"a wallet that Aster does not know",
			{ historyStatus: 400 },
			{},
			"deposit_account_unknown",
		],
		[
			"an account check that fails",
			{ historyStatus: 500 },
			{},
			"deposit_observation_unavailable",
		],
	])("refuses %s", async (_, replies, deposit, message) => {
		sources(replies);
		await expect(prepare(deposit)).rejects.toThrow(message);
	});

	test("refuses an amount below Aster's listed minimum", async () => {
		sources();
		const deposit = {
			symbol: "US",
			chain: "BNB",
			params: { balance: "spot" },
		};
		await expect(prepare({ ...deposit, amountAtoms: "9" })).rejects.toThrow(
			"deposit_amount_below_minimum",
		);
		const plan = await prepare({ ...deposit, amountAtoms: "10" });
		expect(plan.credit.minimumAtoms).toBe("10");
	});

	test("never prepares a plain transfer", async () => {
		sources();
		for (const deposit of [{}, { symbol: "ETH", amountAtoms: "1" }]) {
			const plan = await prepare(deposit);
			expect(plan.kind).toBe("evm-contract-call");
			expect(plan.call?.signature).toStartWith("depositFor(");
			expect(plan.preconditions.warnings.join(" ")).toContain(
				"Do not send the asset to the Aster vault",
			);
		}
	});
});

const ENTRY = recorded.history[0] as Record<string, unknown>;

async function confirm(
	replies: Replies = {},
	claim: Partial<DepositClaim> = {},
	symbol = "USDT",
) {
	sources(replies);
	const request = venue.parse(aster(), symbol, "ETHEREUM");
	return venue.confirm(request, {
		recipientAddress: ACCOUNT,
		amount: recorded.deposit.amount,
		transactionHash: recorded.deposit.transactionHash,
		params: { network: "ETHEREUM", balance: "perps" },
		...claim,
	});
}

describe("Aster deposit confirmation", () => {
	test("credits the one matching record", async () => {
		expect(await confirm()).toEqual({
			status: "credited",
			account: ACCOUNT,
			creditedAmount: "2030",
			creditedAt: recorded.deposit.time,
			entry: ENTRY,
		});
	});

	test("reads the balance from the claim only when it names one", async () => {
		expect(
			await confirm({}, { params: { network: "ETHEREUM" } }),
		).toMatchObject({ status: "credited" });
		expect(
			await confirm({}, { params: { network: "ETHEREUM", balance: "spot" } }),
		).toMatchObject({ status: "mismatch" });
		const history = [{ ...ENTRY, accountType: "spot" }];
		expect(await confirm({ history })).toEqual({ status: "not_found" });
	});

	test("takes the amount from the vault's event, not the record", async () => {
		// 2030.000001 USDT, which a history that rounds would show as 2030.
		const logs = recorded.receipt.logs.map((log) => ({
			...log,
			data: log.data.replace("0000000078ff5780", "0000000078ff5781"),
		}));
		expect(
			await confirm(
				{ receipt: { ...recorded.receipt, logs } },
				{ amount: 2030.000001 },
			),
		).toMatchObject({ status: "credited", creditedAmount: "2030.000001" });
	});

	test("cannot tell two deposits of one transaction apart", async () => {
		const logs = [...recorded.receipt.logs, ...recorded.receipt.logs];
		expect(
			await confirm({ receipt: { ...recorded.receipt, logs } }),
		).toMatchObject({ status: "pending" });
	});

	test.each([
		"PROCESSING",
		"SOMETHING",
	])("is pending while the record is %s", async (state) => {
		expect(await confirm({ history: [{ ...ENTRY, state }] })).toEqual({
			status: "pending",
			reason: "Aster has not reported the deposit as successful yet",
		});
	});

	test("does not call a FAILED record final", async () => {
		const history = [{ ...ENTRY, state: "FAILED" }];
		expect(await confirm({ history })).toEqual({
			status: "pending",
			reason:
				"The venue reports the deposit as failed; check before sending again",
		});
	});

	test.each<[string, unknown[]]>([
		["no record", []],
		["another transaction", [{ ...ENTRY, txHash: `0x${"2".repeat(64)}` }]],
		["another chain", [{ ...ENTRY, chainId: 56 }]],
		["another asset", [{ ...ENTRY, asset: "USDC" }]],
		["a withdrawal", [{ ...ENTRY, type: "WITHDRAW" }]],
	])("does not find %s", async (_, history) => {
		expect(await confirm({ history })).toEqual({ status: "not_found" });
	});

	test("is pending when two records match", async () => {
		const history = [ENTRY, { ...ENTRY, id: "2" }];
		expect(await confirm({ history })).toEqual({
			status: "pending",
			reason: "More than one deposit in the transaction matches",
		});
	});

	test("reports another amount as a mismatch", async () => {
		expect(await confirm({}, { amount: 1 })).toEqual({
			status: "mismatch",
			message: "deposit_amount_mismatch: expected 1, observed 2030",
		});
	});

	test("refuses a claim it cannot check", async () => {
		expect(await confirm({}, { transactionHash: "abc" })).toMatchObject({
			status: "invalid_request",
		});
		expect(await confirm({}, { params: { balance: "margin" } })).toMatchObject({
			status: "invalid_request",
		});
		expect(await confirm({}, { recipientAddress: SIGNER })).toMatchObject({
			status: "mismatch",
		});
	});

	test("fails rather than guesses when Aster cannot be read", async () => {
		for (const replies of [
			{ historyStatus: 400 },
			{ history: [{ type: "DEPOSIT" }] },
		]) {
			await expect(confirm(replies)).rejects.toThrow(
				"deposit_observation_unavailable",
			);
		}
	});
});
