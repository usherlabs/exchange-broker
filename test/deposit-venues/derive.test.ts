import { afterEach, describe, expect, test } from "bun:test";
import type { Exchange } from "ccxt";
import { markRequestAccount } from "../../src/helpers/account-address";
import type { DepositClaim } from "../../src/helpers/deposit-credit";
import { derive as venue } from "../../src/helpers/deposit-venues/derive";
import { createSessionKeyExchange } from "../../src/helpers/session-key-account";
import { describeDepositVenue } from "../deposit-conformance";
import recorded from "../fixtures/derive-deposit/mainnet.json";
import sepolia from "../fixtures/derive-deposit/testnet.json";
import {
	json,
	type SourceRequest,
	stubSources,
} from "../hyperliquid-deposit-fixtures";
import { SESSION_KEY } from "../session-key-fixtures";

const ENVIRONMENTS = {
	mainnet: {
		recording: recorded,
		api: "https://api.derive.xyz/v3/",
		rpc: "https://ethereum-rpc.publicnode.com",
		slowDeposit: "0xb8b9be9497811b11b7a7b93eb446b5e73f8732ff",
		actionManager: "0xe366cca474968e33b777e13905829a3b800cfad3",
	},
	testnet: {
		recording: sepolia,
		api: "https://testnet.api.derive.xyz/v3/",
		rpc: "https://ethereum-sepolia-rpc.publicnode.com",
		slowDeposit: "0xa4cdbecb37cdd36535b96a7d287f1f3d3704b442",
		actionManager: "0xd3625ecf97e5554c62a48ac1c9284c9dcefceb68",
	},
};

const USDC = recorded.deposits.USDC;
const ETH = recorded.deposits.ETH;
const USDC_LABEL = "0x57b03e14d409adc7fab6cfc44b5886cad2d5f02b";
const DEPOSIT_ADDRESS = recorded.register.deposit_address;

function broker({
	owner = recorded.account,
	subaccount = String(recorded.subaccountId),
	sandbox = false,
} = {}): Exchange {
	const exchange = createSessionKeyExchange("derive", "primary", {
		apiKey: owner,
		apiSecret: SESSION_KEY,
		subAccountId: subaccount,
	});
	if (sandbox) {
		exchange.setSandboxMode(true);
	}
	return exchange;
}

/** A copy of the recorded answers, for one test to change. */
function answers(environment: keyof typeof ENVIRONMENTS = "mainnet") {
	const recording = structuredClone(
		ENVIRONMENTS[environment].recording,
	) as typeof recorded;
	return {
		...recording,
		pending: [USDC.entry] as Array<Record<string, unknown>>,
		pendingWallet: USDC.wallet,
		/** The pages of the factory's action history. */
		actions: [[USDC.action]] as Array<Array<Record<string, unknown>>>,
	};
}

let restore = () => {};
afterEach(() => restore());

function stub(
	data = answers(),
	environment: keyof typeof ENVIRONMENTS = "mainnet",
) {
	const { api, rpc, slowDeposit, actionManager } = ENVIRONMENTS[environment];
	const call = (to: string, input: string) => {
		const selector = input.slice(0, 10);
		if (to === slowDeposit) {
			return {
				"0x25889b22": data.chain.actionManager,
				"0xad5c4648": data.chain.weth,
				"0x63175bbd": data.depositAddressWord,
			}[selector];
		}
		if (to === actionManager && selector === "0x0760d553") {
			return data.chain.outbox;
		}
		if (
			to === `0x${data.chain.outbox.slice(-40)}` &&
			selector === "0xae1c160c"
		) {
			const assets = data.chain.assets as Record<string, string>;
			return assets[`0x${input.slice(-40)}`];
		}
	};
	const respond = ({ url, body }: SourceRequest) => {
		const sent = body as Record<string, unknown>;
		if (url === rpc) {
			const [{ to, data: input }] = sent.params as [
				{ to: string; data: string },
			];
			const result = call(to, input);
			return result === undefined
				? undefined
				: json({ jsonrpc: "2.0", id: 1, result });
		}
		if (!url.startsWith(api)) {
			return;
		}
		const results: Record<string, () => unknown> = {
			"public/get_risk_universes": () => data.riskUniverses,
			"public/get_currency": () =>
				data.currencies[sent.currency as "USDC" | "ETH"],
			"public/get_subaccounts": () => data.subaccounts,
			"public/register_deposit_address": () => data.register,
			"public/get_pending_deposits": () => ({
				wallet: data.pendingWallet,
				pending_deposits: data.pending,
			}),
			"public/get_onchain_action_history": () => ({
				actions: data.actions[(sent.page as number) - 1] ?? [],
				pagination: { num_pages: data.actions.length },
			}),
		};
		const result = results[url.slice(api.length)];
		return result && json({ id: "1", result: result() });
	};
	const stubbed = stubSources(respond);
	restore = stubbed.restore;
	return stubbed.requests;
}

const registrations = (requests: SourceRequest[]) =>
	requests.filter(({ url }) => url.endsWith("register_deposit_address"));

describeDepositVenue("derive", venue, {
	"deposit-address": {
		broker: () => broker(),
		account: recorded.account,
		symbol: "USDC",
		chain: "ETHEREUM",
		amountAtoms: "20000000",
		sources: (disagrees) => {
			const data = answers();
			if (disagrees) {
				data.register.deposit_address = `0x${"d".repeat(40)}`;
			}
			return { requests: stub(data), restore };
		},
	},
});

function prepare(
	symbol: string,
	amountAtoms: string,
	client = broker(),
	chain = "ETHEREUM",
) {
	return Promise.resolve().then(() =>
		venue.prepare(venue.parse(client, symbol, chain), { amountAtoms }),
	);
}

/** ceil(11 USD / 0.9997626642676548), the lower of USDC's two prices. */
const USDC_MINIMUM = "11002612";

describe("Derive deposit plan", () => {
	test("is a plain transfer to the registered address", async () => {
		const requests = stub();
		const plan = await prepare("usdc", "20000000");
		expect(plan).toMatchObject({
			method: "deposit-address",
			sourceChain: "eip155:1",
			kind: "erc20-transfer",
			to: DEPOSIT_ADDRESS,
			asset: {
				address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
				symbol: "USDC",
				decimals: 6,
			},
			approval: null,
			call: null,
			credit: {
				account: recorded.account,
				balance: `subaccount-${recorded.subaccountId}`,
				minimumAtoms: USDC_MINIMUM,
				maxFeeAtoms: "0",
			},
			confirmation: { action: "Deposit", params: { network: "ETHEREUM" } },
		});
		expect(registrations(requests).map(({ body }) => body)).toEqual([
			{ wallet: recorded.account, subaccount_id: recorded.subaccountId },
		]);
	});

	test("sends ETH as the chain's coin", async () => {
		stub();
		const plan = await prepare("ETH", "10000000000000000");
		expect(plan).toMatchObject({
			kind: "native-transfer",
			to: DEPOSIT_ADDRESS,
			asset: { address: "native", symbol: "ETH", decimals: 18 },
		});
		// 11 USD at 1543.614574930054, the lower of ETH's two prices.
		expect(plan.credit.minimumAtoms).toBe("7126131210894044");
	});

	test("is made on Sepolia for a sandbox account", async () => {
		const data = answers("testnet");
		const requests = stub(data, "testnet");
		const client = broker({
			subaccount: String(sepolia.subaccountId),
			sandbox: true,
		});
		const plan = await prepare("USDC", "20000000", client, "SEPOLIA");
		expect(plan).toMatchObject({
			sourceChain: "eip155:11155111",
			to: sepolia.register.deposit_address,
			asset: { address: "0x73efab09362052d26fb93a730be4f8a5edc833af" },
		});
		expect(
			requests.some(({ url }) => url.startsWith(ENVIRONMENTS.mainnet.api)),
		).toBe(false);
	});

	test("takes no less than the venue's minimum when that is higher", async () => {
		const data = answers();
		for (const universe of data.riskUniverses) {
			for (const manager of universe.managers) {
				for (const collateral of manager.collaterals) {
					collateral.min_deposit_usd = "25";
				}
			}
		}
		stub(data);
		await expect(prepare("USDC", "20000000")).rejects.toThrow(
			"deposit_amount_below_minimum",
		);
	});
});

describe("Derive deposit refusals", () => {
	/** Refused with no plan, and nothing registered at the venue. */
	async function refused(
		reason: string,
		{
			data = answers(),
			symbol = "USDC",
			amountAtoms = "20000000",
			client = broker(),
		} = {},
	) {
		const requests = stub(data);
		await expect(prepare(symbol, amountAtoms, client)).rejects.toThrow(reason);
		expect(registrations(requests)).toEqual([]);
	}

	test("an amount below the minimum", async () => {
		// Exactly the documented 10 USDC, which Derive may value below 10 USD.
		await refused("deposit_amount_below_minimum", { amountAtoms: "10000000" });
		restore();
		await refused("deposit_amount_below_minimum", {
			amountAtoms: String(BigInt(USDC_MINIMUM) - 1n),
		});
	});

	test("an asset that Derive does not list", async () => {
		await refused("Derive does not list DOGE", { symbol: "DOGE" });
	});

	test("an asset that not every risk manager takes", async () => {
		await refused("Not every Derive risk manager takes XAUT", {
			symbol: "XAUT",
		});
	});

	test("an asset with no token on the chain", async () => {
		await refused("FXUSDC has no token on ETHEREUM", { symbol: "FXUSDC" });
	});

	test("a token that the contract has not registered", async () => {
		const data = answers();
		const assets = data.chain.assets as Record<string, string>;
		assets[USDC_LABEL] = assets[USDC_LABEL]?.replace(
			"a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
			"b".repeat(40),
		) as string;
		await refused("does not have USDC registered", { data });
	});

	test("an API that names another token for the label", async () => {
		const data = answers();
		for (const universe of data.riskUniverses) {
			for (const manager of universe.managers) {
				for (const collateral of manager.collaterals) {
					if (collateral.name === "USDC" && collateral.erc20) {
						collateral.erc20.underlying_erc20 = `0x${"b".repeat(40)}`;
					}
				}
			}
		}
		await refused("does not have USDC registered", { data });
	});

	test("a factory that deposits through another contract", async () => {
		const data = answers();
		data.chain.actionManager = `0x${"b".repeat(40).padStart(64, "0")}`;
		await refused("does not deposit through", { data });
	});

	test("a subaccount that Derive does not list for the wallet", async () => {
		await refused("does not list subaccount 5", {
			client: broker({ subaccount: "5" }),
		});
	});

	test("subaccount 0, before anything is read", async () => {
		const requests = stub();
		await expect(
			prepare("USDC", "20000000", broker({ subaccount: "0" })),
		).rejects.toThrow("SUBACCOUNTID names an existing subaccount");
		expect(requests).toEqual([]);
	});

	test("another chain, before anything is read", async () => {
		const requests = stub();
		await expect(
			prepare("USDC", "20000000", broker(), "ARBITRUM"),
		).rejects.toThrow("is sent on ETHEREUM, not ARBITRUM");
		await expect(
			prepare("USDC", "20000000", broker({ sandbox: true })),
		).rejects.toThrow("is sent on SEPOLIA, not ETHEREUM");
		expect(requests).toEqual([]);
	});

	test("credentials from request metadata", async () => {
		const client = broker();
		markRequestAccount(client);
		const requests = stub();
		await expect(prepare("USDC", "20000000", client)).rejects.toThrow(
			"needs a configured account",
		);
		expect(requests).toEqual([]);
	});

	test.each([
		["another address", { deposit_address: `0x${"d".repeat(40)}` }],
		["another wallet", { wallet: `0x${"d".repeat(40)}` }],
		["another subaccount", { subaccount_id: 0 }],
		// A plain transfer to this contract is not credited.
		[
			"the action manager",
			{ deposit_address: ENVIRONMENTS.mainnet.actionManager },
		],
	])("an answer for %s", async (_name, change) => {
		const data = answers();
		Object.assign(data.register, change);
		stub(data);
		await expect(prepare("USDC", "20000000")).rejects.toThrow(/Derive/);
	});
});

describe("Derive's optional registration fields", () => {
	test("need not be in the answer", async () => {
		const data = answers();
		data.register = {
			wallet: data.register.wallet,
			deposit_address: DEPOSIT_ADDRESS,
		} as typeof data.register;
		stub(data);
		expect(await prepare("USDC", "20000000")).toMatchObject({
			to: DEPOSIT_ADDRESS,
		});
	});
});

describe("Derive deposit confirmation", () => {
	function confirm(
		data = answers(),
		claim: Partial<DepositClaim> = {},
		record = USDC,
	) {
		stub(data);
		const owner = record.wallet.toLowerCase();
		const client = broker({
			owner,
			subaccount: String(record.subaccountId),
		});
		return venue.confirm(venue.parse(client, "USDC", "ETHEREUM"), {
			recipientAddress: owner,
			amount: 416.765064,
			transactionHash: record.entry.tx_hash,
			params: {},
			...claim,
		});
	}

	/** The recorded answers with the deposit's record or action changed. */
	function changed(
		entry: Record<string, unknown> = {},
		action: Record<string, unknown> = {},
	) {
		const data = answers();
		data.pending = [{ ...USDC.entry, ...entry }];
		data.actions = [[{ ...USDC.action, ...action }]];
		return data;
	}

	test("credits the one record of the transfer", async () => {
		expect(await confirm()).toMatchObject({
			status: "credited",
			account: USDC.wallet.toLowerCase(),
			creditedAmount: "416.765064",
			creditedAt: USDC.action.updated_at,
		});
	});

	test("credits a recorded ETH transfer", async () => {
		const data = answers();
		data.pendingWallet = ETH.wallet;
		data.pending = [ETH.entry];
		data.actions = [[ETH.action]];
		stub(data);
		const owner = ETH.wallet.toLowerCase();
		const client = broker({ owner, subaccount: String(ETH.subaccountId) });
		expect(
			await venue.confirm(venue.parse(client, "ETH", "ETHEREUM"), {
				recipientAddress: owner,
				amount: 1.572298875123738,
				transactionHash: ETH.entry.tx_hash,
				params: {},
			}),
		).toMatchObject({
			status: "credited",
			creditedAmount: "1.572298875123737817",
		});
	});

	test("credits a transfer that one sweep took with others", async () => {
		const amount = BigInt(USDC.entry.amount) + 1n;
		const data = changed(
			{},
			{
				data: `${USDC.action.data.slice(0, 42)}${amount.toString(16).padStart(64, "0")}${USDC.action.data.slice(106)}`,
			},
		);
		expect(await confirm(data)).toMatchObject({
			status: "credited",
			creditedAmount: "416.765064",
		});
	});

	test("reads the older pages of the action history", async () => {
		const data = answers();
		data.actions = [[{ ...USDC.action, action_id: 1 }], [USDC.action]];
		expect(await confirm(data)).toMatchObject({ status: "credited" });
	});

	test("finds nothing for another transaction", async () => {
		expect(
			await confirm(answers(), { transactionHash: `0x${"1".repeat(64)}` }),
		).toEqual({
			status: "not_found",
			reason: expect.stringContaining("limited time"),
		});
	});

	test.each([
		["not swept yet", changed({ status: "detected", action_id: null })],
		["below the minimum", changed({ below_min_deposit: true })],
		["reverted", changed({ status: "reverted" })],
		["not applied yet", changed({}, { action_id: 1 })],
		["being retried", changed({}, { status: "never_escalate" })],
		["skipped", changed({}, { skip_reason_code: "rejected" })],
	])("waits while the deposit is %s", async (_name, data) => {
		expect(await confirm(data)).toMatchObject({ status: "pending" });
	});

	test("credits neither of two records that match", async () => {
		const data = answers();
		data.pending = [USDC.entry, { ...USDC.entry, log_index: 1 }];
		expect(await confirm(data)).toEqual({
			status: "pending",
			reason: "More than one deposit in the transaction matches",
		});
	});

	test.each([
		["another amount", answers(), { amount: 1 }, "deposit_amount_mismatch"],
		[
			"another subaccount",
			changed({ subaccount_id: 1 }),
			{},
			"deposit_subaccount_mismatch",
		],
		[
			"the fallback subaccount",
			changed({}, { status: "applied_with_fallback" }),
			{},
			"deposit_subaccount_mismatch",
		],
	])("refuses %s", async (_name, data, claim, message) => {
		expect(await confirm(data, claim)).toMatchObject({
			status: "mismatch",
			message: expect.stringContaining(message),
		});
	});

	test.each([
		["another sender", { l1_sender: `0x${"b".repeat(40)}` }],
		["a new subaccount", { action_type: 2 }],
		[
			"another owner",
			{ data: `${USDC.action.data.slice(0, -40)}${"b".repeat(40)}` },
		],
	])("fails when the action is of %s", async (_name, action) => {
		await expect(confirm(changed({}, action))).rejects.toThrow(
			"gave an unexpected answer",
		);
	});
});
