import type { Exchange } from "ccxt";
import type { DepositClaim, DepositCredit } from "../deposit-credit";
import type { Amounts, DepositSteps } from "../deposit-prepare";

/**
 * What one venue's module in this directory provides. A new venue is that
 * module, `test/deposit-venues/<cex>.test.ts` with its fixtures, one line in
 * `registered.ts` and its row in the README's status table.
 */

/**
 * `tested` only when a deposit prepared by the broker was signed, credited and
 * confirmed by `Deposit`.
 */
export type MethodStatus =
	| { status: "built" }
	| { status: "tested"; date: string; network: string };

export type DepositRequest = { asset: string; network: string };

export type VenueDeposit<Request extends DepositRequest = DepositRequest> = {
	/** What the README says of the venue's status. */
	note: string;
	methods: Record<string, MethodStatus>;
	/** Added when the venue has not seen the account. */
	newAccountWarning: string;
	/** The checks a deposit request must pass before anything is read. */
	parse(
		broker: Exchange,
		symbol: string,
		chain: string,
		params?: Record<string, string>,
	): Request;
	prepare(request: Request, amounts: Amounts): Promise<DepositSteps>;
	confirm(request: Request, claim: DepositClaim): Promise<DepositCredit>;
};

/** Checks that a venue's functions agree on their request. */
export function defineDepositVenue<Request extends DepositRequest>(
	venue: VenueDeposit<Request>,
): VenueDeposit {
	return venue;
}

/**
 * The configured account's wallet address: CCXT's `walletAddress`, or the
 * API_KEY where CCXT takes no wallet address for the venue.
 */
export function configuredAddress(
	broker: Exchange,
	venueName: string,
	kind = "wallet address",
): string {
	const address = (broker.walletAddress ?? broker.apiKey)?.toLowerCase();
	if (address === undefined || !/^0x[0-9a-f]{40}$/.test(address)) {
		throw new Error(`The ${venueName} account's API_KEY must be its ${kind}`);
	}
	return address;
}
