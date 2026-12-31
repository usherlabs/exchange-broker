import ccxt, { type Exchange } from "ccxt";
import type { DepositClaim, DepositCredit } from "../deposit-credit";
import type { Amounts, DepositSteps } from "../deposit-prepare";
import { DepositMethodUnsupportedError } from "../deposit-source";
import { stableGrpcErrorCode } from "../grpc/status";
import { getErrorMessage, safeLogError } from "../shared/errors";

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

/**
 * A refusal states its own stable code. Anything else came from a source, so
 * its text is logged and not repeated to the caller.
 */
function stableError(venueName: string, error: unknown): unknown {
	if (stableGrpcErrorCode(getErrorMessage(error)) !== undefined) {
		return error;
	}
	safeLogError(`${venueName} deposit failed`, error);
	return new Error(
		error instanceof ccxt.AuthenticationError ||
			error instanceof ccxt.PermissionDenied
			? `AuthenticationError: ${venueName} refused the account's credentials; they may be wrong or expired`
			: `deposit_observation_unavailable: ${venueName} or its chain could not be read, or gave an unexpected answer`,
	);
}

/**
 * Checks that a venue's functions agree on their request. With `venueName`,
 * every error that leaves them has a stable code and no text of a source.
 */
export function defineDepositVenue<Request extends DepositRequest>(
	venue: VenueDeposit<Request>,
	venueName?: string,
): VenueDeposit {
	if (venueName === undefined) {
		return venue;
	}
	const fail = (error: unknown): never => {
		throw stableError(venueName, error);
	};
	return {
		...(venue as VenueDeposit),
		// Parsing reads no source: every error of it is a refusal in our words.
		parse: (...args) => {
			try {
				return venue.parse(...args);
			} catch (error) {
				const message = getErrorMessage(error);
				throw stableGrpcErrorCode(message) === undefined
					? new DepositMethodUnsupportedError(message)
					: error;
			}
		},
		prepare: (request, amounts) =>
			venue.prepare(request as Request, amounts).catch(fail),
		confirm: (request, claim) =>
			venue.confirm(request as Request, claim).catch(fail),
	};
}
