import { afterEach, describe, expect, type Mock, test } from "bun:test";
import * as grpc from "@grpc/grpc-js";
import { handleDeposit } from "../src/handlers/execute-action/deposit";
import { Action } from "../src/helpers/constants";
import mainnet from "./fixtures/hyperliquid-deposit/cctp-mainnet.json";
import {
	ACCOUNT,
	confirmDeposit,
	hyperliquid,
	json,
	MAINNET_INFO_URL,
	MESSAGES_URL,
	recordedLedger,
	recordedMessages,
	SOURCE_TIME,
	stubSources,
	TESTNET_INFO_URL,
	TRANSACTION_HASH,
} from "./hyperliquid-deposit-fixtures";
import { createActionContext } from "./order-bounds-fixtures";

const OTHER = "0x00000000000000000000000000000000000000b2";
/** The recorded ledger's entry for the recorded deposit. */
const CREDIT = recordedLedger().at(-1) as ReturnType<
	typeof recordedLedger
>[number];

type Messages = ReturnType<typeof recordedMessages>;
type Message = Messages["messages"][number];
type Body = Message["decodedMessage"]["decodedMessageBody"];

let restore = () => {};
afterEach(() => restore());

function sources(
	overrides: {
		messages?: () => Response;
		ledger?: (startTime: number) => Response;
	} = {},
) {
	const stub = stubSources(({ url, body }) => {
		if (url === MESSAGES_URL) {
			return overrides.messages?.() ?? json(recordedMessages());
		}
		if (url === TESTNET_INFO_URL) {
			return (
				overrides.ledger?.(body?.startTime as number) ?? json(recordedLedger())
			);
		}
		return undefined;
	});
	restore = stub.restore;
	return stub.requests;
}

function recordedAnswer() {
	const answer = recordedMessages();
	return { answer, message: answer.messages[0] as Message };
}

/** The recorded Circle answer with its burn changed. */
function burn(change: (body: Body) => void) {
	const { answer, message } = recordedAnswer();
	change(message.decodedMessage.decodedMessageBody);
	return () => json(answer);
}

async function deposit(
	/** An undefined field is left out of the request. */
	payload: Record<string, string | undefined> = {},
) {
	const fixture = createActionContext(Action.Deposit, hyperliquid(), {
		symbol: "USDC",
		payload: JSON.parse(
			JSON.stringify({
				recipientAddress: ACCOUNT,
				amount: "5",
				transactionHash: TRANSACTION_HASH,
				since: String(SOURCE_TIME),
				params: '{"network":"SEPOLIA"}',
				...payload,
			}),
		),
	});
	const archived: Record<string, unknown>[] = [];
	Object.assign(fixture.ctx, {
		selectedBrokerAccount: { label: "primary" },
		brokerArchiver: {
			isEnabled: () => true,
			getDeploymentId: () => "test",
			enqueue: (row: Record<string, unknown>) => archived.push(row),
		},
	});
	await handleDeposit(fixture.ctx);
	await Bun.sleep(0);
	expect(fixture.getCallbackCount()).toBe(1);
	return { ...fixture, archived };
}

describe("Deposit of USDC through CCTP", () => {
	test("confirms the recorded deposit from the ledger", async () => {
		const requests = sources();
		const fixture = await deposit({ recipientAddress: ACCOUNT });
		expect(fixture.getError()).toBeNull();
		expect(fixture.getResult()).toEqual({
			status: "credited",
			exchange: "hyperliquid",
			accountSelector: "primary",
			asset: "USDC",
			operatorAlias: "SEPOLIA",
			brokerNetworkId: "SEPOLIA",
			exchangeNetworkId: "SEPOLIA",
			txid: TRANSACTION_HASH,
			transactionId: TRANSACTION_HASH,
			address: ACCOUNT,
			expectedAmount: 5,
			amount: 4.759463,
			observedAmount: 4.759463,
			observedAddress: ACCOUNT,
			creditedAt: CREDIT.time,
			raw: CREDIT,
		});
		expect(requests).toEqual([
			{ url: MESSAGES_URL },
			{
				url: TESTNET_INFO_URL,
				body: {
					type: "userNonFundingLedgerUpdates",
					user: ACCOUNT,
					startTime: SOURCE_TIME,
				},
			},
		]);
		expect(fixture.archived).toHaveLength(1);
		expect(JSON.stringify(fixture.archived[0])).toContain("4.759463");
	});

	test("sends no credentials and no signed action", async () => {
		const requests = sources();
		const broker = hyperliquid();
		await deposit();
		const sent = JSON.stringify([
			requests,
			(globalThis.fetch as unknown as Mock<typeof fetch>).mock.calls,
		]);
		expect(sent).not.toContain((broker.privateKey as string).slice(2));
		expect(sent).not.toContain("signature");
		expect(requests.map(({ url }) => url)).toEqual([
			MESSAGES_URL,
			TESTNET_INFO_URL,
		]);
	});

	test.each([
		["no ledger entry, though Circle is complete", []],
		[
			"an entry from before the source transaction",
			[{ ...CREDIT, time: SOURCE_TIME - 1 }],
		],
		[
			"an entry from another sender",
			[{ ...CREDIT, delta: { ...CREDIT.delta, user: OTHER } }],
		],
		[
			"an entry to another account",
			[{ ...CREDIT, delta: { ...CREDIT.delta, destination: OTHER } }],
		],
		[
			"an entry in another token",
			[{ ...CREDIT, delta: { ...CREDIT.delta, token: "USDE" } }],
		],
		[
			"an entry that is not a send",
			[{ ...CREDIT, delta: { type: "deposit", usdc: "4.759463" } }],
		],
		[
			"an entry of the burned amount",
			[{ ...CREDIT, delta: { ...CREDIT.delta, amount: "5.0" } }],
		],
	])("is pending with %s", async (_name, entries) => {
		sources({ ledger: () => json(entries) });
		const fixture = await deposit();
		expect(fixture.getResult()).toMatchObject({
			status: "pending",
			expectedAmount: 5,
			raw: null,
		});
		expect(fixture.getResult().observedAmount).toBeUndefined();
		expect(fixture.archived).toEqual([]);
	});

	test("is pending before Circle attests, without reading the ledger", async () => {
		const requests = sources({
			messages: () =>
				json({
					messages: [
						{
							status: "pending_confirmations",
							message: "0x",
							attestation: "PENDING",
							decodedMessage: null,
						},
					],
				}),
		});
		expect((await deposit()).getResult()).toMatchObject({ status: "pending" });
		expect(requests).toHaveLength(1);
	});

	test("is pending while Circle has decoded but not attested the burn", async () => {
		const { answer, message } = recordedAnswer();
		message.status = "pending_confirmations";
		message.decodedMessage.decodedMessageBody.feeExecuted = "0";
		const requests = sources({ messages: () => json(answer) });
		expect((await deposit()).getResult()).toMatchObject({ status: "pending" });
		expect(requests).toHaveLength(1);
	});

	test("is not found when Circle does not know the transaction", async () => {
		const requests = sources({
			messages: () =>
				json({ error: "Message not found for provided parameters" }, 404),
		});
		expect((await deposit()).getResult()).toMatchObject({
			status: "not_found",
			expectedAmount: 5,
			raw: null,
		});
		expect(requests).toHaveLength(1);
	});

	test("is pending with a reason when two ledger entries could match", async () => {
		sources({
			ledger: () =>
				json([
					...recordedLedger(),
					{ ...CREDIT, hash: "0x02", time: 1798011300000 },
				]),
		});
		const fixture = await deposit();
		expect(fixture.getResult()).toMatchObject({
			status: "pending",
			reason: "2 ledger entries could be this deposit",
		});
		expect(fixture.archived).toEqual([]);
	});

	test("is pending with a reason when two burns in the transaction match", async () => {
		const { answer, message } = recordedAnswer();
		answer.messages.push(message);
		const requests = sources({ messages: () => json(answer) });
		expect((await deposit()).getResult()).toMatchObject({
			status: "pending",
			reason: "More than one burn in the transaction matches",
		});
		expect(requests).toHaveLength(1);
	});

	test("reads a full ledger answer to its end before it decides", async () => {
		const filler = Array.from({ length: 499 }, (_, index) => ({
			time: CREDIT.time,
			hash: `0x${index}`,
			delta: { type: "withdraw", usdc: "1.0" },
		}));
		const second = { ...CREDIT, hash: "0x02", time: CREDIT.time + 1 };
		const requests = sources({
			ledger: (startTime) =>
				json(
					startTime === SOURCE_TIME ? [...filler, CREDIT] : [CREDIT, second],
				),
		});
		expect((await deposit()).getResult()).toMatchObject({
			status: "pending",
			reason: "2 ledger entries could be this deposit",
		});
		expect(requests.at(-1)?.body?.startTime).toBe(CREDIT.time);
	});

	test.each([
		[
			"amount",
			{ amount: "6" },
			undefined,
			"deposit_amount_mismatch: expected 6, observed 5",
		],
		[
			"account",
			{},
			burn((body) => {
				body.hookData = body.hookData.replace(ACCOUNT.slice(2), OTHER.slice(2));
			}),
			`deposit_address_mismatch: expected address ${ACCOUNT}, observed ${OTHER}`,
		],
		[
			"hook data",
			{},
			burn((body) => {
				body.hookData = "0x";
			}),
			"observed no account in the hook data",
		],
		[
			"forwarder",
			{},
			burn((body) => {
				body.mintRecipient = OTHER;
			}),
			"does not send USDC to the HyperCore forwarder",
		],
		[
			"token",
			{},
			burn((body) => {
				body.burnToken = OTHER;
			}),
			"does not send USDC to the HyperCore forwarder",
		],
		[
			"configured account",
			{ recipientAddress: OTHER },
			undefined,
			`deposit_address_mismatch: expected the configured account ${ACCOUNT}`,
		],
	])("refuses a mismatch of %s", async (_name, payload, messages, message) => {
		sources({ messages });
		const fixture = await deposit(payload);
		expect(fixture.getError()?.code).toBe(grpc.status.FAILED_PRECONDITION);
		expect(fixture.getError()?.message).toContain(message);
		expect(fixture.archived).toEqual([]);
	});

	test.each([
		["another network", { params: '{"network":"ARBITRUM"}' }],
		["another chain", { params: '{"chain":"ARBITRUM"}' }],
	])("refuses %s", async (_name, payload) => {
		const requests = sources();
		const fixture = await deposit(payload);
		expect(fixture.getError()?.code).toBe(grpc.status.UNIMPLEMENTED);
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported: ",
		);
		expect(requests).toEqual([]);
	});

	test.each([
		["no network", { params: undefined }],
		[
			"two networks",
			{ params: '{"network":"SEPOLIA","chain":"BASE_SEPOLIA"}' },
		],
		["no source time", { since: undefined }],
		["a source time in seconds", { since: "1798011252" }],
		["a malformed transaction hash", { transactionHash: "0x12" }],
	])("rejects %s before reading a source", async (_name, payload) => {
		const requests = sources();
		const fixture = await deposit(payload);
		expect(fixture.getError()?.code).toBe(grpc.status.INVALID_ARGUMENT);
		expect(requests).toEqual([]);
	});

	test.each([
		["Circle fails", { messages: () => json({}, 500) }],
		["Circle answers without messages", { messages: () => json({}) }],
		["Circle reports no messages", { messages: () => json({ messages: [] }) }],
		[
			"Circle omits the executed fee",
			{ messages: burn((body) => Reflect.deleteProperty(body, "feeExecuted")) },
		],
		["Hyperliquid fails", { ledger: () => json({}, 429) }],
		["Hyperliquid answers no list", { ledger: () => json(null) }],
		["Hyperliquid answers an object", { ledger: () => json({}) }],
		[
			"Hyperliquid answers without JSON",
			{ ledger: () => new Response("<html>") },
		],
		[
			"a ledger entry has no time",
			{ ledger: () => json([{ ...CREDIT, time: undefined }]) },
		],
		[
			"a send entry has no amount",
			{
				ledger: () =>
					json([{ ...CREDIT, delta: { ...CREDIT.delta, amount: undefined } }]),
			},
		],
	])("is an error when %s", async (_name, overrides) => {
		sources(overrides);
		const fixture = await deposit();
		expect(fixture.getError()?.code).toBe(grpc.status.INTERNAL);
		expect(fixture.getError()?.message).toStartWith(
			"deposit_observation_unavailable: ",
		);
		expect(fixture.getResponse()).toBeNull();
	});

	test.each([
		["perps", "SOLANA", 5, mainnet.solana, "14.14409", 13.88],
		["spot", "AVALANCHE", 1, mainnet.avalanche, "20861", 20860.694952],
	] as const)("confirms a recorded mainnet deposit to %s", async (_balance, network, domain, recorded, amount, credited) => {
		const { account, transactionHash, messages, ledger } = recorded;
		const { restore: undo } = stubSources(({ url }) => {
			if (url === MAINNET_INFO_URL) {
				return json(ledger);
			}
			return url ===
				`https://iris-api.circle.com/v2/messages/${domain}?transactionHash=${transactionHash}`
				? json(messages)
				: undefined;
		});
		restore = undo;
		const fixture = await confirmDeposit(account, "USDC", network, {
			amount,
			transactionHash,
			since: String((ledger[0]?.time as number) - 60_000),
		});
		expect(fixture.getResult()).toMatchObject({
			status: "credited",
			brokerNetworkId: network,
			observedAmount: credited,
			raw: ledger[0],
		});
	});
});
