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
