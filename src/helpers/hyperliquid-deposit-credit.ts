import { type Exchange, Precise } from "ccxt";
import { z } from "zod";
import {
	assertHyperliquidDepositScope,
	CCTP_HYPERCORE_ROUTE,
	CCTP_SOURCE_DOMAIN,
	CIRCLE_API_ORIGIN,
	HYPERLIQUID_TESTNET_ORIGIN,
	hyperliquidDepositAccount,
	readSourceAnswer,
	requestSource,
} from "./hyperliquid-deposit-instruction";

/**
 * Confirms a deposit made by the CCTP HyperCore method. Circle says what was
 * burned, for whom and at what fee; only Hyperliquid's ledger says that the
 * account was credited.
 */

/** Hyperliquid's sender of the USDC that the forwarder deposits. */
const DEPOSIT_SENDER = "0x0b80659a4076e9e93c7dbe0f10675a16a3e5c206";
const USDC_UNIT = "1000000";
/** "cctp-forward", padded to 24 bytes, then hook data version 0. */
const HOOK_HEADER = `0x${Buffer.from("cctp-forward").toString("hex").padEnd(48, "0")}00000000`;
/** A time-range answer is capped, so a large one is read on from its last time. */
const LEDGER_PAGE_SIZE = 500;
const LEDGER_MAX_PAGES = 20;
const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/;

export type HyperliquidDepositClaim = {
	recipientAddress: string;
	/** The amount burned on Sepolia, in USDC. */
	amount: number;
	transactionHash: string;
	/** The time of the Sepolia transaction, in milliseconds. */
	since?: number;
	params: Record<string, string | number>;
};

export type HyperliquidCredit =
	| { status: "invalid_request"; message: string }
	| { status: "mismatch"; message: string }
	| { status: "not_found" }
	| { status: "pending"; reason: string }
	| {
			status: "credited";
			account: string;
			creditedAmount: string;
			creditedAt: number;
			entry: Record<string, unknown>;
	  };

const atomsSchema = z.string().regex(/^[0-9]+$/);

const CircleMessagesSchema = z.object({
	messages: z
		.array(
			z.object({
				status: z.enum(["pending_confirmations", "complete"]),
				decodedMessage: z
					.object({
						destinationDomain: z.string(),
						decodedMessageBody: z
							.object({
								burnToken: z.string(),
								mintRecipient: z.string(),
								amount: atomsSchema,
								feeExecuted: atomsSchema.nullish(),
								hookData: z.string().nullish(),
							})
							.nullish(),
					})
					.nullish(),
			}),
		)
		.min(1),
});

type CircleMessage = z.infer<typeof CircleMessagesSchema>["messages"][number];

const LedgerSchema = z.array(
	z.looseObject({
		time: z.number().int(),
		hash: z.string(),
		delta: z.looseObject({ type: z.string() }),
	}),
);

type LedgerEntry = z.infer<typeof LedgerSchema>[number];

const SendSchema = z.object({
	user: z.string(),
	destination: z.string(),
	token: z.string(),
	amount: z.string().regex(/^[0-9]+(?:\.[0-9]+)?$/),
});

/** The messages of a Sepolia transaction, or null when Circle does not know it. */
async function readCircleMessages(
	transactionHash: string,
): Promise<CircleMessage[] | null> {
	const response = await requestSource(
		`${CIRCLE_API_ORIGIN}/v2/messages/${CCTP_SOURCE_DOMAIN}?transactionHash=${transactionHash}`,
	);
	if (response.status === 404) {
		return null;
	}
	const { messages } = await readSourceAnswer(
		"Circle message request",
		response,
		CircleMessagesSchema,
	);
	if (
		messages.some(
			(message) => message.status === "complete" && !message.decodedMessage,
		)
	) {
		throw new Error("Circle message request gave an unexpected answer");
	}
	return messages;
}

/** The account the forwarder's hook data names, if it is hook data of its. */
function hookAccount(hookData: string | null | undefined): string | undefined {
	const data = hookData?.toLowerCase();
	if (!data?.startsWith(HOOK_HEADER)) {
		return undefined;
	}
	// A length, then that many bytes: the account and, optionally, the balance.
	const body = data.slice(HOOK_HEADER.length);
	const length = body.slice(0, 8);
	const payload = body.slice(8);
	const expected =
		length === "00000014" ? 40 : length === "00000018" ? 48 : undefined;
	return payload.length === expected && /^[0-9a-f]+$/.test(payload)
		? `0x${payload.slice(0, 40)}`
		: undefined;
}

function usdc(atoms: string): string {
	return Precise.stringDiv(atoms, USDC_UNIT) as string;
}

type Burn =
	| { complete: boolean; amount: string; fee: string | null | undefined }
	| { complete: false; reason: string }
	| { mismatch: string };

/** The one burn in the transaction that the claim describes. */
function findBurn(
	messages: CircleMessage[],
	account: string,
	claimedAmount: number,
): Burn {
	const bodies = messages.flatMap((message) => {
		const body = message.decodedMessage?.decodedMessageBody;
		return body
			? [{ message, body, domain: message.decodedMessage?.destinationDomain }]
			: [];
	});
	const forwarded = bodies.filter(
		({ body, domain }) =>
			domain === String(CCTP_HYPERCORE_ROUTE.destinationDomain) &&
			body.mintRecipient.toLowerCase() === CCTP_HYPERCORE_ROUTE.forwarder &&
			body.burnToken.toLowerCase() === CCTP_HYPERCORE_ROUTE.token,
	);
	const forAccount = forwarded.filter(
		({ body }) => hookAccount(body.hookData) === account,
	);
	const matches = forAccount.filter(
		({ body }) => Number(body.amount) / Number(USDC_UNIT) === claimedAmount,
	);
	const [match, ...others] = matches;
	if (others.length > 0) {
		return {
			complete: false,
			reason: "More than one burn in the transaction matches",
		};
	}
	if (match) {
		return {
			complete: match.message.status === "complete",
			amount: match.body.amount,
			fee: match.body.feeExecuted,
		};
	}
	if (messages.some((message) => !message.decodedMessage)) {
		return {
			complete: false,
			reason: "Circle has not attested the transfer yet",
		};
	}
	const [other] = forAccount;
	if (other) {
		return {
			mismatch: `deposit_amount_mismatch: expected ${claimedAmount}, observed ${usdc(other.body.amount)}`,
		};
	}
	const [wrongAccount] = forwarded;
	return {
		mismatch: wrongAccount
			? `deposit_address_mismatch: expected address ${account}, observed ${hookAccount(wrongAccount.body.hookData) ?? "no account in the hook data"}`
			: `deposit_address_mismatch: expected address ${account}, but the transaction does not send USDC to the HyperCore forwarder`,
	};
}

/** The testnet ledger entries of the account from a time on. */
async function readLedger(
	account: string,
	since: number,
): Promise<LedgerEntry[]> {
	const entries: LedgerEntry[] = [];
	const seen = new Set<string>();
	let startTime = since;
	for (let page = 0; page < LEDGER_MAX_PAGES; page++) {
		const batch = await readSourceAnswer(
			"Hyperliquid ledger request",
			await requestSource(`${HYPERLIQUID_TESTNET_ORIGIN}/info`, {
				type: "userNonFundingLedgerUpdates",
				user: account,
				startTime,
			}),
			LedgerSchema,
		);
		const fresh = batch.filter((entry) => !seen.has(JSON.stringify(entry)));
		entries.push(...fresh);
		if (batch.length < LEDGER_PAGE_SIZE) {
			return entries;
		}
		if (fresh.length === 0) {
			break;
		}
		for (const entry of fresh) {
			seen.add(JSON.stringify(entry));
		}
		startTime = Math.max(...batch.map((entry) => entry.time));
	}
	// An unread entry could be a second match.
	throw new Error("Hyperliquid ledger request could not be read to its end");
}

function isDepositCredit(
	entry: LedgerEntry,
	account: string,
	amount: string,
): boolean {
	if (entry.delta.type !== "send") {
		return false;
	}
	const send = SendSchema.safeParse(entry.delta);
	if (!send.success) {
		throw new Error("Hyperliquid ledger request gave an unexpected answer");
	}
	return (
		send.data.user.toLowerCase() === DEPOSIT_SENDER &&
		send.data.destination.toLowerCase() === account &&
		send.data.token === "USDC" &&
		Precise.stringEq(send.data.amount, amount)
	);
}

export async function confirmHyperliquidDeposit(
	broker: Exchange,
	asset: string,
	claim: HyperliquidDepositClaim,
): Promise<HyperliquidCredit> {
	const { network, chain } = claim.params;
	assertHyperliquidDepositScope(
		broker,
		asset,
		[network, chain].filter((value) => value !== undefined),
	);
	const account = hyperliquidDepositAccount(broker);
	if (!TRANSACTION_HASH.test(claim.transactionHash)) {
		return {
			status: "invalid_request",
			message:
				"ValidationError: transactionHash must be a Sepolia transaction hash",
		};
	}
	// Without it, an earlier deposit of the same amount would confirm this one.
	const { since } = claim;
	if (since === undefined || !Number.isInteger(since) || since < 1e12) {
		return {
			status: "invalid_request",
			message:
				"ValidationError: since must be the time of the Sepolia transaction in milliseconds",
		};
	}
	if (claim.recipientAddress.trim().toLowerCase() !== account) {
		return {
			status: "mismatch",
			message: `deposit_address_mismatch: expected the configured account ${account}, observed ${claim.recipientAddress}`,
		};
	}

	const messages = await readCircleMessages(claim.transactionHash);
	if (messages === null) {
		return { status: "not_found" };
	}
	const burn = findBurn(messages, account, claim.amount);
	if ("mismatch" in burn) {
		return { status: "mismatch", message: burn.mismatch };
	}
	if ("reason" in burn) {
		return { status: "pending", reason: burn.reason };
	}
	if (!burn.complete) {
		return {
			status: "pending",
			reason: "Circle has not attested the transfer yet",
		};
	}
	if (!burn.fee || !Precise.stringGt(burn.amount, burn.fee)) {
		throw new Error("Circle message request gave an unexpected answer");
	}
	const creditedAmount = usdc(
		Precise.stringSub(burn.amount, burn.fee) as string,
	);
	const matches = (await readLedger(account, since)).filter(
		(entry) =>
			entry.time >= since && isDepositCredit(entry, account, creditedAmount),
	);
	const [entry, ...others] = matches;
	if (!entry) {
		return {
			status: "pending",
			reason: "Hyperliquid's ledger does not show the credit yet",
		};
	}
	if (others.length > 0) {
		return {
			status: "pending",
			reason: `${matches.length} ledger entries could be this deposit`,
		};
	}
	return {
		status: "credited",
		account,
		creditedAmount,
		creditedAt: entry.time,
		entry,
	};
}
