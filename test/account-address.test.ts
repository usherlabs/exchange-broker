import { afterEach, describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import CEXBroker from "../src";
import { handleDeposit } from "../src/handlers/execute-action/deposit";
import { handlePrepareDeposit } from "../src/handlers/execute-action/prepare-deposit";
import { configuredAddress } from "../src/helpers/account-address";
import { createBroker, createBrokerPool } from "../src/helpers/broker";
import { Action } from "../src/helpers/constants";
import { createActionContext, testPolicy } from "./order-bounds-fixtures";

const WALLET = "0x00000000000000000000000000000000000000a1";
const OTHER = "0x00000000000000000000000000000000000000b2";
const keys = { apiKey: "key", apiSecret: "secret" };

const added: string[] = [];
afterEach(() => {
	for (const name of added.splice(0)) delete process.env[name];
});

describe("an account's wallet address", () => {
	test("is read for each account, and stays beside CCXT", () => {
		for (const [name, value] of Object.entries({
			CEX_BROKER_PACIFICA_API_KEY: "key",
			CEX_BROKER_PACIFICA_API_SECRET: "secret",
			CEX_BROKER_PACIFICA_WALLET_ADDRESS: WALLET,
			CEX_BROKER_PACIFICA_API_KEY_1: "key1",
			CEX_BROKER_PACIFICA_API_SECRET_1: "secret1",
			CEX_BROKER_PACIFICA_WALLET_ADDRESS_1: OTHER,
		})) {
			process.env[name] = value;
			added.push(name);
		}
		const broker = new CEXBroker({}, testPolicy());
		broker.loadEnvConfig();
		const pool = Reflect.get(broker, "brokers");
		const { primary, secondaryBrokers } = pool.pacifica;
		expect(configuredAddress(primary.exchange, "Pacifica")).toBe(WALLET);
		expect(configuredAddress(secondaryBrokers[0].exchange, "Pacifica")).toBe(
			OTHER,
		);
		expect(primary.exchange.walletAddress).toBeUndefined();
	});

	test("is never the API key", () => {
		const { pacifica } = createBrokerPool({
			pacifica: { apiKey: WALLET, apiSecret: "secret" },
		});
		expect(() =>
			configuredAddress(pacifica!.primary.exchange, "Pacifica"),
		).toThrow("set CEX_BROKER_PACIFICA_WALLET_ADDRESS");
	});

	test.each([
		["another than the API_KEY that is the address", "hyperliquid", OTHER],
		["no address", "binance", "0x12"],
	])("refuses to start with %s", (_name, cex, walletAddress) => {
		expect(() =>
			createBrokerPool({
				[cex]: { apiKey: WALLET, apiSecret: "11".repeat(32), walletAddress },
			}),
		).toThrow("WALLET_ADDRESS");
	});

	test("may repeat the API_KEY that is the address", () => {
		const { hyperliquid } = createBrokerPool({
			hyperliquid: {
				apiKey: WALLET,
				apiSecret: "11".repeat(32),
				walletAddress: WALLET.toUpperCase().replace("0X", "0x"),
			},
		});
		expect(
			configuredAddress(hyperliquid!.primary.exchange, "Hyperliquid"),
		).toBe(WALLET);
	});
});

describe("an account's account id", () => {
	test("is read from the environment for each account", () => {
		for (const [name, value] of Object.entries({
			CEX_BROKER_HIBACHI_API_KEY: "key",
			CEX_BROKER_HIBACHI_API_SECRET: "secret",
			CEX_BROKER_HIBACHI_ACCOUNT_ID: "77",
			CEX_BROKER_HIBACHI_API_KEY_1: "key1",
			CEX_BROKER_HIBACHI_API_SECRET_1: "secret1",
			CEX_BROKER_HIBACHI_ACCOUNT_ID_1: "78",
		})) {
			process.env[name] = value;
			added.push(name);
		}
		const broker = new CEXBroker({}, testPolicy());
		broker.loadEnvConfig();
		const { primary, secondaryBrokers } = Reflect.get(
			broker,
			"brokers",
		).hibachi;
		expect(primary.exchange.accountId).toBe("77");
		expect(secondaryBrokers[0].exchange.accountId).toBe("78");
	});
});

describe("credentials from request metadata", () => {
	test.each([
		["PrepareDeposit", "hyperliquid", "ARBITRUM"],
		["PrepareDeposit", "lighter", "ETHEREUM"],
		["Deposit", "hyperliquid", "ARBITRUM"],
		["Deposit", "lighter", "ETHEREUM"],
	] as const)("cannot name the account of %s on %s", async (name, cex, chain) => {
		const metadata = new grpc.Metadata();
		metadata.set("api-key", WALLET);
		metadata.set("api-secret", "11".repeat(32));
		const exchange = createBroker(cex, metadata);
		const fixture = createActionContext(Action[name], exchange!, {
			symbol: "USDC",
			payload:
				name === "Deposit"
					? {
							recipientAddress: WALLET,
							amount: "1",
							transactionHash: `0x${"1".repeat(64)}`,
							params: JSON.stringify({ network: chain }),
						}
					: { chain, amountAtoms: "1" },
			policy: testPolicy({ deposit: {} }),
		});
		fixture.ctx.cex = cex;
		fixture.ctx.normalizedCex = cex;
		await (name === "Deposit" ? handleDeposit : handlePrepareDeposit)(
			fixture.ctx,
		);
		expect(fixture.getError()?.message).toContain("needs a configured account");
		expect(fixture.getResponse()).toBeNull();
	});
});
