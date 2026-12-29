import { afterEach, describe, expect, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import { handlePassThrough } from "../src/handlers/execute-action/pass-through";
import { handleValidateAction } from "../src/handlers/execute-action/validate";
import { Action } from "../src/helpers/constants";
import { ActionValidationEnvelopeSchema } from "../src/schemas/action-evidence";
import type { PolicyConfig } from "../src/types";
import {
	ACCOUNT,
	FEES_URL,
	hyperliquid,
	json,
	MAINNET_INFO_URL,
	recordedFees,
	type SourceRequest,
	stubSources,
} from "./hyperliquid-deposit-fixtures";
import { createActionContext, testPolicy } from "./order-bounds-fixtures";

type Request = {
	symbol?: string;
	chain?: string;
	params?: Record<string, string>;
	policy?: PolicyConfig;
	broker?: ReturnType<typeof hyperliquid>;
};

const ALLOW_ALL = testPolicy({ deposit: {} });
let restore = () => {};
afterEach(() => restore());

function sources(
	overrides: { fees?: () => Response; role?: () => Response } = {},
) {
	const stub = stubSources(({ url }: SourceRequest) => {
		if (url === FEES_URL) {
			return overrides.fees?.() ?? json(recordedFees());
		}
		if (url === MAINNET_INFO_URL) {
			return overrides.role?.() ?? json({ role: "user" });
		}
		return undefined;
	});
	restore = stub.restore;
	return stub.requests;
}

function payload(request: Request): Record<string, string> {
	return {
		chain: request.chain ?? "SEPOLIA",
		...(request.params && { params: JSON.stringify(request.params) }),
	};
}

async function fetchMethod(request: Request = {}) {
	const fixture = createActionContext(
		Action.FetchDepositAddresses,
		request.broker ?? hyperliquid(),
		{
			symbol: request.symbol ?? "USDC",
			payload: payload(request),
			policy: request.policy ?? ALLOW_ALL,
		},
	);
	await handlePassThrough(fixture.ctx);
	expect(fixture.getCallbackCount()).toBe(1);
	return fixture;
}

async function validate(request: Request = {}) {
	const fixture = createActionContext(
		Action.ValidateAction,
		request.broker ?? hyperliquid(),
		{
			payload: {
				request: JSON.stringify({
					action: Action.FetchDepositAddresses,
					symbol: request.symbol ?? "USDC",
					payload: payload(request),
				}),
			},
			policy: request.policy ?? ALLOW_ALL,
		},
	);
	await handleValidateAction(fixture.ctx);
	expect(fixture.getError()).toBeNull();
	return ActionValidationEnvelopeSchema.parse(fixture.getResult());
}

const UNSUPPORTED: [string, () => Request][] = [
	[
		"a testnet network on mainnet",
		() => ({ broker: hyperliquid({ sandbox: false }) }),
	],
	["a mainnet network on testnet", () => ({ chain: "ARBITRUM" })],
	["a network without USDC in CCTP", () => ({ chain: "BSC" })],
	["a token id", () => ({ symbol: "USDC:0x6d1e7cde53ba9467b783cb7c530ce054" })],
	["another balance", () => ({ params: { balance: "margin" } })],
	["another parameter", () => ({ params: { network: "ARBITRUM" } })],
];

describe("FetchDepositAddresses for USDC through CCTP", () => {
	test("returns the perps method for the configured account, and no address", async () => {
		const requests = sources();
		const fixture = await fetchMethod();
		expect(fixture.getError()).toBeNull();
		const result = fixture.getResult();
		// The exact shape and field order clients parse.
		expect(fixture.getResponse()?.result).toBe(
			JSON.stringify([
				{
					method: "cctp-hypercore",
					sourceChain: "eip155:11155111",
					destinationDomain: 19,
					token: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",
					tokenMessenger: "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa",
					forwarder: "0x02e39ecb8368b41bf68ff99ff351ac9864e5e2a2",
					account: ACCOUNT,
					balance: "perps",
					minFinalityThreshold: 1000,
					fee: { minimumBps: "1", forwardAtoms: "254112" },
					accountKnown: true,
					observedAt: result[0].observedAt,
				},
			]),
		);
		expect(new Date(result[0].observedAt).toISOString()).toBe(
			result[0].observedAt,
		);
		expect(requests).toEqual([
			{ url: FEES_URL },
			{ url: MAINNET_INFO_URL, body: { type: "userRole", user: ACCOUNT } },
		]);
	});

	test.each([
		[
			"ARB",
			3,
			"eip155:42161",
			"0xaf88d065e77c8cc2239327c5edb3a432268e5831",
			"0x28b5a0e9c621a5badaa536219b3a228c8168cf5d",
		],
		[
			"SOLANA",
			5,
			"solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
			"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
			"CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
		],
	])("returns the mainnet method from %s", async (chain, domain, ...source) => {
		const [sourceChain, token, tokenMessenger] = source;
		const stub = stubSources(({ url }) => {
			if (url === MAINNET_INFO_URL) {
				return json({ role: "user" });
			}
			return url ===
				`https://iris-api.circle.com/v2/burn/USDC/fees/${domain}/19?forward=true&hyperCoreDeposit=true`
				? json(recordedFees())
				: undefined;
		});
		restore = stub.restore;
		const fixture = await fetchMethod({
			chain,
			broker: hyperliquid({ sandbox: false }),
		});
		expect(fixture.getResult()).toEqual([
			expect.objectContaining({
				sourceChain,
				token,
				tokenMessenger,
				forwarder: "0xb21d281dedb17ae5b501f6aa8256fe38c4e45757",
			}),
		]);
	});

	test("names the configured account in lowercase, never the signer", async () => {
		sources();
		const broker = hyperliquid({
			walletAddress: `0x${ACCOUNT.slice(2).toUpperCase()}`,
		});
		const signer = broker
			.ethGetAddressFromPrivateKey(broker.privateKey as string)
			.toLowerCase();
		const [method] = (await fetchMethod({ broker })).getResult();
		expect(signer).not.toBe(ACCOUNT);
		expect(method.account).toBe(ACCOUNT);
	});

	test("returns the spot method and reports an account Hyperliquid does not know", async () => {
		sources({ role: () => json({ role: "missing" }) });
		const fixture = await fetchMethod({
			params: { balance: "spot" },
			policy: testPolicy({
				deposit: {
					rule: [
						{ exchange: "HYPERLIQUID", network: "SEPOLIA", coins: ["USDC"] },
					],
				},
			}),
		});
		expect(fixture.getResult()).toEqual([
			expect.objectContaining({ balance: "spot", accountKnown: false }),
		]);
	});

	test.each(UNSUPPORTED)("refuses %s", async (_name, request) => {
		const requests = sources();
		const fixture = await fetchMethod(request());
		expect(fixture.getError()?.code).toBe(grpc.status.UNIMPLEMENTED);
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported: ",
		);
		expect(fixture.getResponse()).toBeNull();
		expect(requests).toEqual([]);
	});

	test("applies the deposit policy", async () => {
		const requests = sources();
		const fixture = await fetchMethod({ policy: testPolicy() });
		expect(fixture.getError()?.code).toBe(grpc.status.PERMISSION_DENIED);
		expect(fixture.getError()?.message).toStartWith("policy_deposit_denied: ");
		expect(requests).toEqual([]);
	});

	test.each([
		["the fee request fails", { fees: () => json({}, 500) }],
		["the fee answer is not JSON", { fees: () => new Response("<html>") }],
		["the fee answer has no tiers", { fees: () => json([]) }],
		[
			"the fee answer lacks a forwarding fee",
			{ fees: () => json([{ finalityThreshold: 1000, minimumFee: 1 }]) },
		],
		[
			"the fee answer lacks the fast threshold",
			{ fees: () => json(recordedFees().slice(1)) },
		],
		["the account request fails", { role: () => json({}, 503) }],
		["the account role is unknown", { role: () => json({ role: "other" }) }],
	])("fails without a default when %s", async (_name, overrides) => {
		sources(overrides);
		const fixture = await fetchMethod();
		expect(fixture.getError()?.code).toBe(grpc.status.INTERNAL);
		expect(fixture.getResponse()).toBeNull();
	});

	test("fails when the configured API key is not a wallet address", async () => {
		const requests = sources();
		const fixture = await fetchMethod({
			broker: hyperliquid({ walletAddress: "not-an-address" }),
		});
		expect(fixture.getError()?.code).toBe(grpc.status.INTERNAL);
		expect(requests).toEqual([]);
	});
});

describe("ValidateAction for a Hyperliquid deposit method", () => {
	test.each(["perps", "spot"])("accepts the %s method", async (balance) => {
		const requests = sources();
		expect(await validate({ params: { balance } })).toMatchObject({
			valid: true,
			checks: ["target_action", "payload", "deposit_method", "deposit_policy"],
			normalized: {
				asset: "USDC",
				method: "cctp-hypercore",
				balance,
				network: { brokerNetworkId: "SEPOLIA" },
			},
		});
		expect(requests).toEqual([]);
	});

	test.each(UNSUPPORTED)("refuses %s", async (_name, request) => {
		sources();
		expect(await validate(request())).toMatchObject({
			valid: false,
			reasons: [
				{
					code: "capability_unsupported",
					message: expect.stringMatching(/^deposit_method_unsupported: /),
				},
			],
		});
	});

	test("applies the deposit policy", async () => {
		sources();
		expect(await validate({ policy: testPolicy() })).toMatchObject({
			valid: false,
			reasons: [{ code: "policy_denied" }],
		});
	});
});
