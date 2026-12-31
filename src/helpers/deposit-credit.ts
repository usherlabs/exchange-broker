import {
	type EvmChain,
	type EvmLog,
	readEvmBlockNumber,
	readEvmBlockTime,
	readEvmTransaction,
} from "./deposit-source";

/** What a client claims to have deposited, and what the venue says of it. */

export type DepositClaim = {
	recipientAddress: string;
	/** The amount sent on the source chain. */
	amount: number;
	transactionHash: string;
	/** The time of the source transaction, in milliseconds. */
	since?: number;
	params: Record<string, string | number>;
};

export type DepositCredit =
	| { status: "invalid_request"; message: string }
	| { status: "mismatch"; message: string }
	| { status: "not_found"; reason?: string }
	| { status: "pending"; reason: string }
	| {
			status: "credited";
			account: string;
			creditedAmount: string;
			creditedAt: number;
			entry: Record<string, unknown>;
	  };

/** For a venue that reports a failure without saying that it is final. */
export const REPORTED_FAILED =
	"The venue reports the deposit as failed; check before sending again";

/** The one source amount that the claim describes, or why there is none. */
export function chooseSourceDeposit(
	amounts: string[],
	claim: DepositClaim,
	noDeposit: string,
): string | DepositCredit {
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

/** Refuses a claim whose hash is not an EVM one or whose account is another. */
export function checkEvmClaim(
	claim: DepositClaim,
	account: string,
	network: string,
): DepositCredit | undefined {
	if (!/^0x[0-9a-fA-F]{64}$/.test(claim.transactionHash)) {
		return {
			status: "invalid_request",
			message: `ValidationError: transactionHash must be a ${network} transaction hash`,
		};
	}
	if (claim.recipientAddress.trim().toLowerCase() !== account) {
		return {
			status: "mismatch",
			message: `deposit_address_mismatch: expected the configured account ${account}, observed ${claim.recipientAddress}`,
		};
	}
}

/**
 * The venue's record of the claimed amount, among its records that name the
 * transaction. The venue still says whether that record is a credit.
 */
export function matchRecord<T>(
	records: T[],
	claim: DepositClaim,
	amountOf: (record: T) => string,
): { record: T } | { credit: DepositCredit } {
	if (records.length === 0) {
		return { credit: { status: "not_found" } };
	}
	const amounts = records.map(amountOf);
	const amount = chooseSourceDeposit(amounts, claim, "");
	return typeof amount === "string"
		? { record: records[amounts.indexOf(amount)] as T }
		: { credit: amount };
}

/**
 * A venue without transaction hashes is expected to record a deposit within
 * this time of its block. The longest delay seen is under a minute.
 */
export const CREDIT_WINDOW_MS = 10 * 60_000;
/** Each is read with its receipt, to see what it deposits. */
const MAXIMUM_CANDIDATES = 100;

export type UnhashedDeposits<T> = {
	/**
	 * How far to read on each side of the transaction. It must span well over
	 * the credit window; a longer run of equal deposits stays pending.
	 */
	searchBlocks: number;
	/** The amounts that one transaction deposits for the account. */
	sent: (transactionHash: string, logs: EvmLog[]) => Promise<string[]>;
	/**
	 * The transactions of the block range, in chain order, that may deposit the
	 * claimed amount for the account.
	 */
	candidates: (fromBlock: number, toBlock: number) => Promise<string[]>;
	/** The account's records of the asset and of this amount since the time. */
	records: (since: number, amount: string) => Promise<T[]>;
	/** In milliseconds. */
	timeOf: (record: T) => number;
};

/**
 * For each record, the deposit that it takes when every record takes the
 * earliest deposit left that was mined no more than the window before it, in
 * order. Undefined when a record finds none. With `latest`, the latest ones.
 */
function assignRecords(
	deposits: number[],
	records: number[],
	latest: boolean,
): number[] | undefined {
	const taken = new Array<number>(records.length);
	const step = latest ? -1 : 1;
	let next = latest ? deposits.length - 1 : 0;
	for (let i = 0; i < records.length; i++) {
		const j = latest ? records.length - 1 - i : i;
		const record = records[j] as number;
		while (next >= 0 && next < deposits.length) {
			const age = record - (deposits[next] as number);
			if (age >= 0 && age <= CREDIT_WINDOW_MS) break;
			next += step;
		}
		if (next < 0 || next >= deposits.length) return undefined;
		taken[j] = next;
		next += step;
	}
	return taken;
}

/**
 * For a venue whose records name no transaction: pairs the account's deposits
 * of one amount on chain with the venue's records of that amount, in order.
 *
 * The transaction is credited only when every way of giving each record its own
 * deposit, in order and within the window, gives it the same record. So one
 * record never confirms two transactions, and while a record could be of an
 * equal deposit instead, the answer stays pending.
 */
export async function matchRecordWithoutHash<T>(
	chain: EvmChain,
	claim: DepositClaim,
	{ searchBlocks, sent, candidates, records, timeOf }: UnhashedDeposits<T>,
): Promise<{ record: T; amount: string } | { credit: DepositCredit }> {
	const hash = claim.transactionHash.toLowerCase();
	const transaction = await readEvmTransaction(chain, hash);
	if (transaction === null) {
		return { credit: { status: "not_found" } };
	}
	const pending = (reason: string) => ({
		credit: { status: "pending" as const, reason },
	});
	if (!transaction.succeeded) {
		return pending("The transaction did not succeed");
	}
	const amount = chooseSourceDeposit(
		await sent(hash, transaction.logs),
		claim,
		"deposit_address_mismatch: the transaction makes no deposit for the account",
	);
	if (typeof amount !== "string") {
		return { credit: amount };
	}

	const fromBlock = Math.max(0, transaction.blockNumber - searchBlocks);
	const from = await readEvmBlockTime(chain, fromBlock);
	// Read before the chain, so that the deposit of each record is on it.
	const found = await records(from, amount);
	const latestBlock = await readEvmBlockNumber(chain);
	const toBlock = Math.min(latestBlock, transaction.blockNumber + searchBlocks);
	const hashes = [
		...new Set(
			(await candidates(fromBlock, toBlock)).map((entry) =>
				entry.toLowerCase(),
			),
		),
	];
	if (hashes.length > MAXIMUM_CANDIDATES) {
		return pending("There are too many equal deposits to tell them apart");
	}
	const deposits: { hash: string; time: number }[] = [];
	for (const candidate of hashes) {
		const read =
			candidate === hash
				? transaction
				: await readEvmTransaction(chain, candidate);
		if (!read?.succeeded) continue;
		for (const value of await sent(candidate, read.logs)) {
			if (Number(value) === claim.amount) {
				deposits.push({ hash: candidate, time: read.time });
			}
		}
	}

	// The run of deposits, each within the window of the one before, that holds
	// the transaction. No record of another run can be one of its records.
	const index = deposits.findIndex((deposit) => deposit.hash === hash);
	if (index < 0) {
		return pending("The chain does not list the deposit yet");
	}
	const near = (a: number, b: number) =>
		(deposits[b]?.time ?? Number.NaN) - (deposits[a]?.time ?? Number.NaN) <=
		CREDIT_WINDOW_MS;
	let first = index;
	while (first > 0 && near(first - 1, first)) first--;
	let last = index;
	while (last + 1 < deposits.length && near(last, last + 1)) last++;
	const run = deposits.slice(first, last + 1).map((deposit) => deposit.time);
	const start = run[0] as number;
	const end = (run.at(-1) as number) + CREDIT_WINDOW_MS;
	const to = await readEvmBlockTime(chain, toBlock);
	// An unread deposit could belong to the run.
	if (
		start - from <= CREDIT_WINDOW_MS ||
		(toBlock < latestBlock && to <= end)
	) {
		return pending("There are too many equal deposits to tell them apart");
	}

	const made = found
		.filter((record) => timeOf(record) >= start && timeOf(record) <= end)
		.sort((a, b) => timeOf(a) - timeOf(b));
	const times = made.map(timeOf);
	const earliest = assignRecords(run, times, false);
	const latest = assignRecords(run, times, true);
	if (earliest === undefined || latest === undefined) {
		return pending(
			"The venue has more records of this amount than the chain has deposits, so they cannot be told apart",
		);
	}
	const own = index - first;
	const taken = earliest.findIndex((deposit, i) => {
		return deposit === own && latest[i] === own;
	});
	const record = made[taken];
	// A record can come later than the window. So every equal deposit up to this
	// one must have a record of its own, however late.
	const all = found.map(timeOf).sort((a, b) => a - b);
	let next = 0;
	const covered = deposits.slice(0, index + 1).every((deposit) => {
		while (next < all.length && (all[next] as number) < deposit.time) next++;
		return next++ < all.length;
	});
	if (record !== undefined && covered) {
		return { record, amount };
	}
	return pending(
		made.length === 0
			? "The venue has no record of the deposit yet"
			: "The venue's records of this amount could be of another equal deposit",
	);
}
