import {
	type EvmChain,
	type EvmLog,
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
	| { status: "not_found" }
	| { status: "pending"; reason: string }
	| {
			status: "credited";
			account: string;
			creditedAmount: string;
			creditedAt: number;
			entry: Record<string, unknown>;
	  };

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
 * For a venue whose records name no transaction: the one record of the claimed
 * amount made since the transaction, which must have succeeded and deposited
 * that amount for the account.
 */
export async function matchRecordWithoutHash<T>(
	chain: EvmChain,
	claim: DepositClaim,
	{
		sent,
		records,
		amountOf,
		timeOf,
	}: {
		/** The amounts that the transaction deposits for the account. */
		sent: (logs: EvmLog[]) => string[];
		/** The account's records of the asset. */
		records: () => Promise<T[]>;
		amountOf: (record: T) => string;
		/** In milliseconds. */
		timeOf: (record: T) => number;
	},
): Promise<{ record: T } | { credit: DepositCredit }> {
	const transaction = await readEvmTransaction(chain, claim.transactionHash);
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
		sent(transaction.logs),
		claim,
		"deposit_address_mismatch: the transaction makes no deposit for the account",
	);
	if (typeof amount !== "string") {
		return { credit: amount };
	}
	const [record, ...others] = (await records()).filter(
		(candidate) =>
			Number(amountOf(candidate)) === claim.amount &&
			timeOf(candidate) >= transaction.time,
	);
	if (record === undefined) {
		return pending("The venue has no record of the deposit yet");
	}
	return others.length > 0
		? pending("More than one of the venue's records matches")
		: { record };
}
