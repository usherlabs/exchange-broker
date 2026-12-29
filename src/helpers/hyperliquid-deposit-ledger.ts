import { Precise } from "ccxt";
import { z } from "zod";
import {
	type HyperliquidEnvironment,
	readHyperliquidInfo,
} from "./hyperliquid-deposit-source";

/** Only Hyperliquid's ledger says that an account was credited. */

/** A time-range answer is capped, so a large one is read on from its last time. */
const LEDGER_PAGE_SIZE = 500;
const LEDGER_MAX_PAGES = 20;

export type HyperliquidDepositClaim = {
	recipientAddress: string;
	/** The amount sent on the source chain. */
	amount: number;
	transactionHash: string;
	/** The time of the source transaction, in milliseconds. */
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

const LedgerSchema = z.array(
	z.looseObject({
		time: z.number().int(),
		hash: z.string(),
		delta: z.looseObject({ type: z.string() }),
	}),
);

type LedgerEntry = z.infer<typeof LedgerSchema>[number];

const amountSchema = z.string().regex(/^[0-9]+(?:\.[0-9]+)?$/);

const BridgeDepositSchema = z.object({ usdc: amountSchema });

const TransferSchema = z.object({
	user: z.string().toLowerCase(),
	destination: z.string().toLowerCase(),
	token: z.string(),
	amount: amountSchema,
	nonce: z.number().int().nullish(),
});

export type LedgerTransfer = z.infer<typeof TransferSchema> & { type: string };

/** The account's ledger entries from a time on. */
async function readLedger(
	environment: HyperliquidEnvironment,
	account: string,
	since: number,
): Promise<LedgerEntry[]> {
	const entries: LedgerEntry[] = [];
	const seen = new Set<string>();
	let startTime = since;
	for (let page = 0; page < LEDGER_MAX_PAGES; page++) {
		const batch = await readHyperliquidInfo(
			environment.hyperliquidApi,
			{ type: "userNonFundingLedgerUpdates", user: account, startTime },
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
	throw new Error("Hyperliquid ledger could not be read to its end");
}

/** Reads an entry in the shape that its type has. */
function readDelta<T>(entry: LedgerEntry, schema: z.ZodType<T>): T {
	const delta = schema.safeParse(entry.delta);
	if (!delta.success) {
		throw new Error("Hyperliquid ledger gave an unexpected answer");
	}
	return delta.data;
}

/** The credit of one transfer to the account. */
export function findTransferCredit(
	environment: HyperliquidEnvironment,
	account: string,
	since: number,
	matches: (transfer: LedgerTransfer) => boolean,
): Promise<HyperliquidCredit> {
	return findLedgerCredit(environment, account, since, (entry) => {
		const { type } = entry.delta;
		if (type !== "send" && type !== "spotTransfer") {
			return undefined;
		}
		const transfer = readDelta(entry, TransferSchema);
		return transfer.destination === account && matches({ type, ...transfer })
			? transfer.amount
			: undefined;
	});
}

/** The credit of one transaction on Hyperliquid's Arbitrum bridge. */
export function findBridgeCredit(
	environment: HyperliquidEnvironment,
	account: string,
	since: number,
	transactionHash: string,
	amount: string,
): Promise<HyperliquidCredit> {
	return findLedgerCredit(environment, account, since, (entry) => {
		if (entry.delta.type !== "deposit") {
			return undefined;
		}
		const { usdc } = readDelta(entry, BridgeDepositSchema);
		return entry.hash.toLowerCase() === transactionHash.toLowerCase() &&
			Precise.stringEq(usdc, amount)
			? usdc
			: undefined;
	});
}

/** Credited only when exactly one entry matches, by the amount it credits. */
async function findLedgerCredit(
	environment: HyperliquidEnvironment,
	account: string,
	since: number,
	creditOf: (entry: LedgerEntry) => string | undefined,
): Promise<HyperliquidCredit> {
	const credits = (await readLedger(environment, account, since)).flatMap(
		(entry) => {
			const amount = entry.time < since ? undefined : creditOf(entry);
			return amount === undefined ? [] : [{ entry, amount }];
		},
	);
	const [credit, ...others] = credits;
	if (!credit) {
		return {
			status: "pending",
			reason: "Hyperliquid's ledger does not show the credit yet",
		};
	}
	if (others.length > 0) {
		return {
			status: "pending",
			reason: `${credits.length} ledger entries could be this deposit`,
		};
	}
	return {
		status: "credited",
		account,
		creditedAmount: new Precise(credit.amount).toString(),
		creditedAt: credit.entry.time,
		entry: credit.entry,
	};
}

/** The one source amount that the claim describes, or why there is none. */
export function chooseSourceDeposit(
	amounts: string[],
	claim: HyperliquidDepositClaim,
	noDeposit: string,
): string | HyperliquidCredit {
	const [amount, ...others] = amounts.filter(
		(candidate) => Number(candidate) === claim.amount,
	);
	if (others.length > 0) {
		return {
			status: "pending",
			reason: "More than one deposit in the transaction matches",
		};
	}
	return (
		amount ?? {
			status: "mismatch",
			message:
				amounts[0] === undefined
					? noDeposit
					: `deposit_amount_mismatch: expected ${claim.amount}, observed ${amounts[0]}`,
		}
	);
}
