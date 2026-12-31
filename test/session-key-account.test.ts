import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as grpc from "@grpc/grpc-js";
import {
	createExecuteActionHandler,
	type ExecuteActionDeps,
} from "../src/handlers/execute-action/handler";
import { createSubscribeHandler } from "../src/handlers/subscribe/handler";
import { configuredAddress } from "../src/helpers/account-address";
import {
	createBroker,
	createBrokerPool,
	selectBrokerAccount,
} from "../src/helpers/broker";
import { Action, SubscriptionType } from "../src/helpers/constants";
import { getSessionKeyAccount } from "../src/helpers/session-key-account";
import { testPolicy } from "./order-bounds-fixtures";
import {
	OPTION,
	OWNER,
	privateSent,
	type Reply,
	rawOrder,
	SESSION_ADDRESS,
	SESSION_KEY,
	sessionKeyPool,
} from "./session-key-fixtures";

const POLICY = testPolicy({
	withdraw: { rule: [{ exchange: "*", network: "*", whitelist: ["*"] }] },
	order: { rule: { markets: ["*"], limits: [] } },
} as never);

const subaccount = (): unknown => ({
	result: {
		subaccount_id: 7,
		collaterals: [{ currency: "USDC", amount: "125" }],
		positions_initial_margin: "0",
		open_orders_margin: "0",
	},
});

function run(
	action: number,
	options: {
		payload?: Record<string, string>;
		symbol?: string;
		metadata?: Record<string, string>;
		reply?: Reply;
	} = {},
) {
	const { pool, sent, exchange } = sessionKeyPool(
		options.reply ?? (() => subaccount()),
	);
	const metadata = new grpc.Metadata();
	for (const [key, value] of Object.entries(options.metadata ?? {})) {
		metadata.set(key, value);
	}
	const handler = createExecuteActionHandler({
		policy: POLICY,
		brokers: pool,
		whitelistIps: ["*"],
	} as ExecuteActionDeps);
	return new Promise<{
		error: { code?: number; message?: string } | null;
		result: unknown;
		sent: ReturnType<typeof privateSent>;
		exchange: typeof exchange;
	}>((resolve) => {
		void handler(
			{
				request: {
					action,
					cex: "derive",
					symbol: options.symbol ?? "",
					payload: options.payload ?? {},
				},
				metadata,
				getPeer: () => "127.0.0.1:1",
			} as never,
			((error: never, value: { result?: string } | null) =>
				resolve({
					error,
					result: JSON.parse(value?.result ?? "null"),
					sent: privateSent(sent),
					exchange,
				})) as never,
		);
	});
}

describe("session-key account configuration", () => {
	test("acts for the owner with the session key's own address", () => {
		const { exchange } = sessionKeyPool(() => ({}));
		expect(getSessionKeyAccount(exchange)).toEqual({
			owner: OWNER,
			signer: SESSION_ADDRESS,
			subaccountId: 7,
		});
	});

	test.each([
		["owner key", { apiKey: SESSION_ADDRESS }, "owner's own key"],
		["missing subaccount", { subAccountId: undefined }, "SUBACCOUNTID"],
		["malformed subaccount", { subAccountId: "7x" }, "SUBACCOUNTID"],
		["malformed owner", { apiKey: "0x12" }, "API_KEY"],
		[
			"owner with a wrong checksum",
			{ apiKey: "0x52908400098527886E0F7030069857D2E4169Ee7" },
			"checksum",
		],
		["malformed key", { apiSecret: "0x12" }, "API_SECRET"],
		["key out of range", { apiSecret: "00".repeat(32) }, "API_SECRET"],
		["no key", { apiSecret: "" }, "API_SECRET"],
	])("refuses to start: %s", (_name, creds, message) => {
		let error: Error | undefined;
		try {
			sessionKeyPool(() => ({}), creds);
		} catch (caught) {
			error = caught as Error;
		}
		expect(error?.message).toContain(message);
		expect(error?.message).not.toContain("11".repeat(32));
	});

	test("refuses a bad secondary account", () => {
		expect(() =>
			sessionKeyPool(() => ({}), {
				secondaryKeys: [{ apiKey: OWNER, apiSecret: SESSION_KEY }],
			}),
		).toThrow("SUBACCOUNTID");
	});

	test("other venues still skip an incomplete account", () => {
		expect(createBrokerPool({ binance: { apiKey: "key" } } as never)).toEqual(
			{},
		);
	});
});

describe("requests cannot redirect a session-key account", () => {
	test("caller credentials are not used", async () => {
		expect(
			createBroker("derive", { apiKey: OWNER, apiSecret: SESSION_KEY }),
		).toBeNull();
		const other = "0x00000000000000000000000000000000000000ff";
		const { error, sent } = await run(Action.FetchBalances, {
			metadata: { "api-key": other, "api-secret": "22".repeat(32) },
		});
		expect(error).toBeNull();
		expect(sent[0]?.headers["X-DeriveWallet"]).toBe(OWNER);
	});

	test("balances cover the configured subaccount only", async () => {
		const { result, sent } = await run(Action.FetchBalances);
		expect(result).toMatchObject({ balances: { USDC: 125 } });
		expect(sent.map((request) => request.path)).toEqual([
			"private/get_subaccount",
		]);
		expect(sent[0]?.body).toEqual({ subaccount_id: 7 });
	});

	test.each([
		["subaccount_id", { subaccount_id: "8" }],
		["wallet", { wallet: SESSION_ADDRESS }],
		["params", { params: JSON.stringify({ deriveWalletAddress: OWNER }) }],
		["signer", { params: JSON.stringify({ nested: [{ signer: OWNER }] }) }],
	])("refuses an override of %s before a private call", async (_name, payload) => {
		for (const action of [Action.FetchBalances, Action.GetPerpConfigState]) {
			const { error, sent } = await run(action, {
				payload: payload as Record<string, string>,
			});
			expect(error?.code).toBe(grpc.status.INVALID_ARGUMENT);
			expect(sent).toHaveLength(0);
		}
	});

	test("an order that names a wallet is an invalid request", async () => {
		const { error, sent } = await run(Action.CreateOrder, {
			symbol: OPTION,
			payload: { wallet: OWNER },
		});
		expect(error?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(sent).toHaveLength(0);
	});

	test("the client itself refuses a redirect and keeps its configuration", async () => {
		const { exchange, sent } = sessionKeyPool(() => ({
			result: { positions: [] },
		}));
		await expect(
			exchange.fetchPositions(undefined, { subaccount_id: 8 }),
		).rejects.toThrow("session_key_account_redirect");
		await expect(
			exchange.fetchBalance({ deriveWalletAddress: SESSION_ADDRESS }),
		).rejects.toThrow("session_key_account_redirect");
		expect(sent).toHaveLength(0);
		await exchange.fetchPositions();
		expect(sent[0]?.body).toEqual({ subaccount_id: 7 });
		expect(sent[0]?.headers["X-DeriveWallet"]).toBe(OWNER);
	});

	test.each([
		"5",
		"abc",
		"0",
		"1abc",
		"",
	])("an unknown account %p is not replaced by another", async (selector) => {
		const { pool } = sessionKeyPool(() => ({}));
		const metadata = new grpc.Metadata();
		metadata.set("use-secondary-key", selector);
		expect(selectBrokerAccount(pool.derive, metadata)).toBeNull();
		const { error, sent } = await run(Action.FetchBalances, {
			metadata: { "use-secondary-key": selector },
		});
		expect(error?.code).toBe(grpc.status.UNAUTHENTICATED);
		expect(sent).toHaveLength(0);
	});
});

describe("deposits on a session-key account", () => {
	test.each([
		[
			"PrepareDeposit",
			Action.PrepareDeposit,
			{ chain: "BASE", amountAtoms: "1" },
		],
		[
			"Deposit",
			Action.Deposit,
			{
				recipientAddress: OWNER,
				amount: "1",
				transactionHash: `0x${"1".repeat(64)}`,
				params: '{"network":"BASE"}',
			},
		],
	])("%s reaches the Derive venue", async (_name, action, payload) => {
		const { error, sent } = await run(action, {
			symbol: "USDC",
			payload: payload as Record<string, string>,
		});
		expect(error?.code).toBe(grpc.status.UNIMPLEMENTED);
		expect(error?.message).toStartWith("deposit_method_unsupported");
		expect(error?.message).toContain("A Derive deposit is sent on ETHEREUM");
		expect(sent).toHaveLength(0);
	});

	test("the credited account is the owner's, not the session key's", () => {
		const { exchange } = sessionKeyPool(() => ({}));
		expect(configuredAddress(exchange, "Derive")).toBe(OWNER.toLowerCase());
	});
});

describe("session-key accounts refuse actions that are not trading", () => {
	test.each([
		["Call", Action.Call, { functionName: "signMessage", args: "[]" }],
		["order-book Call", Action.Call, { method: "fetch_order_book_snapshot" }],
		["Withdraw", Action.Withdraw, {}],
		["InternalTransfer", Action.InternalTransfer, {}],
		["SetPerpConfigState", Action.SetPerpConfigState, {}],
		["FetchDepositAddresses", Action.FetchDepositAddresses, {}],
	])("%s", async (_name, action, payload) => {
		const { error, sent } = await run(action, {
			symbol: "USDC",
			payload: payload as Record<string, string>,
		});
		expect(error?.code).toBe(grpc.status.PERMISSION_DENIED);
		expect(error?.message).toStartWith("session_key_account_refused");
		expect(sent).toHaveLength(0);
	});

	test("the client itself refuses other private endpoints", async () => {
		const { exchange, sent } = sessionKeyPool(() => ({ result: {} }));
		const client = exchange as unknown as Record<
			string,
			(params: unknown) => Promise<unknown>
		>;
		for (const method of [
			"privatePostWithdraw",
			"privatePostTransferSpot",
			"privatePostSetSessionKey",
			"privatePostCancelAll",
			"privatePostOrderDebug",
		]) {
			await expect(client[method]?.({ subaccount_id: 7 })).rejects.toThrow(
				"session_key_account_refused",
			);
		}
		expect(sent).toHaveLength(0);
	});

	test("ValidateAction lists the same refusal", async () => {
		const { result } = await run(Action.ValidateAction, {
			payload: {
				request: JSON.stringify({
					action: Action.Withdraw,
					symbol: "USDC",
					payload: {},
				}),
			},
		});
		expect(result).toMatchObject({
			valid: false,
			reasons: [{ code: "capability_unsupported" }],
		});
	});
});

describe("session key material is not disclosed", () => {
	test("a venue error that repeats the request", async () => {
		let login = "";
		const { exchange } = sessionKeyPool((request) => {
			login = request.headers["X-DeriveSignature"] ?? "";
			return {
				error: {
					code: 14014,
					message: `bad ${login} ${SESSION_KEY} ${SESSION_KEY.slice(2).toUpperCase()}`,
				},
			};
		});
		let error: Error | undefined;
		try {
			await exchange.fetchPositions();
		} catch (caught) {
			error = caught as Error;
		}
		expect(login).toMatch(/^0x[0-9a-f]{130}$/);
		for (const text of [error?.message ?? "", error?.stack ?? ""]) {
			expect(text).toContain("[redacted]");
			expect(text.toLowerCase()).not.toContain("11".repeat(32));
			expect(text).not.toContain(login.slice(2));
		}
	});

	test("an order result carries no signature", async () => {
		const { error, result } = await run(Action.GetOrderDetails, {
			symbol: OPTION,
			payload: { orderId: "order-1" },
			reply: () => ({ result: rawOrder() }),
		});
		expect(error).toBeNull();
		expect(result).toMatchObject({ orderId: "order-1" });
		expect(JSON.stringify(result)).not.toContain("ab".repeat(65));
	});
});

describe("account streams", () => {
	test.each([
		["configured", SubscriptionType.BALANCE, true],
		["configured", SubscriptionType.ORDERS, true],
		["caller credentials only", SubscriptionType.ORDERS, false],
	])("are refused: %s %p", async (_name, type, configured) => {
		const { pool, sent } = sessionKeyPool(() => ({ result: {} }));
		const metadata = new grpc.Metadata();
		metadata.set("api-key", OWNER);
		metadata.set("api-secret", SESSION_KEY);
		const frames: { data: string }[] = [];
		const call = Object.assign(new EventEmitter(), {
			request: { cex: "derive", symbol: OPTION, type, options: {} },
			metadata,
			getPeer: () => "127.0.0.1:1",
			cancelled: false,
			destroyed: false,
			writableEnded: false,
			write: (frame: { data: string }) => {
				frames.push(frame);
				return true;
			},
			end: () => undefined,
			destroy: () => undefined,
		});
		await createSubscribeHandler({
			brokers: configured ? pool : {},
			whitelistIps: ["*"],
		} as never)(call as never);
		expect(frames).toHaveLength(1);
		expect(frames[0]?.data).toContain("not available");
		expect(sent).toHaveLength(0);
	});
});
