import type { PreparedDeposit } from "../schemas/prepared-deposit";

/** What every venue's prepared deposit has in common. */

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

type Sent = Pick<DepositSteps, "asset" | "kind" | "to" | "approval" | "call">;

/**
 * A call of the venue's contract with `amountAtoms` of the asset: a token is
 * approved for exactly that amount, and the native coin goes as value, as does
 * the native fee. `credit.nativeFeeAtoms` must state the same fee.
 */
export function contractCall({
	asset,
	to,
	amountAtoms,
	signature,
	args,
	nativeFeeAtoms = null,
}: {
	asset: Sent["asset"];
	to: string;
	amountAtoms: string;
	signature: string;
	args: unknown[];
	nativeFeeAtoms?: string | null;
}): Sent {
	const native = asset.address === "native";
	const value =
		(native ? BigInt(amountAtoms) : 0n) + BigInt(nativeFeeAtoms ?? 0);
	return {
		asset,
		kind: "evm-contract-call",
		to,
		approval: native
			? null
			: { token: asset.address, spender: to, amountAtoms },
		call: { signature, args, valueAtoms: String(value) },
	};
}

/** A transfer of the asset to an address, with no call. */
export function plainTransfer(asset: Sent["asset"], to: string): Sent {
	return {
		asset,
		kind: asset.address === "native" ? "native-transfer" : "erc20-transfer",
		to,
		approval: null,
		call: null,
	};
}

/** Refuses an amount below the venue's minimum or finer than its tick. */
export function assertDepositAmount(
	venueName: string,
	symbol: string,
	amountAtoms: string,
	minimum: bigint,
	tick = 1n,
): void {
	const amount = BigInt(amountAtoms);
	if (amount < minimum) {
		throw new Error(
			`deposit_amount_below_minimum: ${venueName} takes no less than ${minimum} atoms of ${symbol}`,
		);
	}
	if (amount % tick !== 0n) {
		throw new Error(
			`deposit_amount_too_small: ${venueName} takes ${symbol} in multiples of ${tick} atoms; the rest is too small to deposit`,
		);
	}
}
