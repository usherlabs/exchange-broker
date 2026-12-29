import {
	PREPARED_DEPOSIT_SCHEMA_VERSION,
	type PreparedDeposit,
	PreparedDepositSchema,
} from "../schemas/prepared-deposit";

/** What every venue's prepared deposit has in common. */

const VALIDITY_MS = 5 * 60_000;
export const IRREVERSIBLE = "The transfer cannot be undone once sent.";

export type Amounts = { amountAtoms: string; maxFeeAtoms?: string };

export type DepositSteps = Omit<
	PreparedDeposit,
	"schemaVersion" | "venue" | "amountAtoms" | "expiresAt"
>;

/** A decimal number as an integer of the given decimals, rounded up. */
export function ceilAtoms(decimal: string, decimals: number): bigint {
	const [whole = "0", fraction = ""] = decimal.split(".");
	const kept = fraction.slice(0, decimals).padEnd(decimals, "0");
	const rest = /[1-9]/.test(fraction.slice(decimals)) ? 1n : 0n;
	return BigInt(whole + kept) + rest;
}

export function preparedDeposit(
	venue: string,
	amountAtoms: string,
	steps: DepositSteps,
	newAccountWarning: string,
): PreparedDeposit {
	const { accountKnown, warnings } = steps.preconditions;
	return PreparedDepositSchema.parse({
		schemaVersion: PREPARED_DEPOSIT_SCHEMA_VERSION,
		venue,
		amountAtoms,
		...steps,
		preconditions: {
			...steps.preconditions,
			warnings: accountKnown ? warnings : [...warnings, newAccountWarning],
		},
		expiresAt: new Date(
			Date.parse(steps.observedAt) + VALIDITY_MS,
		).toISOString(),
	});
}
