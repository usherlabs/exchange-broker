import {
	PREPARED_DEPOSIT_SCHEMA_VERSION,
	type PreparedDeposit,
	PreparedDepositSchema,
} from "../../schemas/prepared-deposit";
import type { Amounts } from "../deposit-prepare";
import * as registered from "./registered";
import type { DepositRequest, VenueDeposit } from "./venue";

/**
 * Every deposit venue, by CCXT id, with its status. The README's status table
 * is held to this list.
 */

const VALIDITY_MS = 5 * 60_000;
const UNTESTED =
	"No deposit prepared for this venue has been confirmed yet; send a small amount first.";

/** Every venue's name, in the order of the README. */
const NAMES = {
	hyperliquid: "Hyperliquid",
	lighter: "Lighter",
	variational: "Variational",
	nado: "Nado",
	polymarket: "Polymarket",
	pacifica: "Pacifica",
	aster: "Aster",
	derive: "Derive",
	modetrade: "ModeTrade",
	woofipro: "WOOFi Pro",
	paradex: "Paradex",
	hibachi: "Hibachi",
	extended: "Extended",
	grvt: "GRVT",
	apex: "ApeX",
	dydx: "dYdX",
};

/** Why a venue cannot be implemented now. */
const BLOCKED: Record<string, string> = {
	variational: "The venue offers third parties no way to deposit",
};

export type DepositVenueEntry = { name: string } & (
	| VenueDeposit
	| { status: "planned" | "blocked"; note: string }
);

const implemented: Record<string, VenueDeposit> = registered;

function entry(cex: string, name: string): DepositVenueEntry {
	const venue = implemented[cex];
	if (venue) {
		return { name, ...venue };
	}
	const note = BLOCKED[cex];
	return note === undefined
		? { name, status: "planned", note: "" }
		: { name, status: "blocked", note };
}

export const DEPOSIT_VENUES: Record<string, DepositVenueEntry> =
	Object.fromEntries(
		Object.entries(NAMES).map(([cex, name]) => [cex, entry(cex, name)]),
	);

/** The venue's entry, when its deposits are implemented. */
export function findDepositVenue(cex: string): VenueDeposit | undefined {
	const venue = Object.hasOwn(DEPOSIT_VENUES, cex)
		? DEPOSIT_VENUES[cex]
		: undefined;
	return venue && "methods" in venue ? venue : undefined;
}

export async function prepareVenueDeposit(
	cex: string,
	{ methods, newAccountWarning, prepare }: VenueDeposit,
	request: DepositRequest,
	amounts: Amounts,
): Promise<PreparedDeposit> {
	const steps = await prepare(request, amounts);
	const { accountKnown, warnings } = steps.preconditions;
	return PreparedDepositSchema.parse({
		schemaVersion: PREPARED_DEPOSIT_SCHEMA_VERSION,
		venue: cex,
		amountAtoms: amounts.amountAtoms,
		...steps,
		preconditions: {
			...steps.preconditions,
			warnings: [
				...warnings,
				...(methods[steps.method]?.status === "tested" ? [] : [UNTESTED]),
				...(accountKnown ? [] : [newAccountWarning]),
			],
		},
		expiresAt: new Date(
			Date.parse(steps.observedAt) + VALIDITY_MS,
		).toISOString(),
	});
}
