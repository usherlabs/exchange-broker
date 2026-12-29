import { validateDeposit } from "../../helpers";
import type { Amounts } from "../../helpers/deposit-prepare";
import { stableGrpcErrorCode } from "../../helpers/grpc/status";
import { parseHyperliquidDepositRequest } from "../../helpers/hyperliquid-deposit";
import { prepareHyperliquidDeposit } from "../../helpers/hyperliquid-deposit-prepare";
import {
	parseLighterDepositRequest,
	prepareLighterDeposit,
} from "../../helpers/lighter-deposit-zklighter";
import { getErrorMessage, safeLogError } from "../../helpers/shared/errors";
import { PrepareDepositPayloadSchema } from "../../schemas/action-payloads";
import type { ExecuteActionContext } from "./context";
import {
	parsePayloadForAction,
	rejectWithGrpcError,
	requireSymbol,
	succeed,
} from "./context";

/** The venue's own checks, and how it prepares a deposit that passes them. */
function parseDeposit(
	{ broker, normalizedCex }: ExecuteActionContext,
	symbol: string,
	chain: string,
	params: Record<string, string>,
) {
	if (normalizedCex === "hyperliquid") {
		const deposit = parseHyperliquidDepositRequest(
			broker,
			symbol,
			chain,
			params,
		);
		return {
			deposit,
			prepare: (amounts: Amounts) =>
				prepareHyperliquidDeposit(deposit, amounts),
		};
	}
	if (normalizedCex === "lighter") {
		const deposit = parseLighterDepositRequest(broker, symbol, chain, params);
		return {
			deposit,
			prepare: (amounts: Amounts) => prepareLighterDeposit(deposit, amounts),
		};
	}
	throw new Error(
		`deposit_method_unsupported: A deposit to ${normalizedCex} cannot be prepared`,
	);
}

/**
 * PrepareDeposit: answers with the venue-deposit/v1 steps of one deposit. A
 * wallet reviews, signs and sends them; the broker only reads.
 */
export async function handlePrepareDeposit(
	ctx: ExecuteActionContext,
): Promise<void> {
	if (!requireSymbol(ctx)) return;
	const payload = parsePayloadForAction(ctx, PrepareDepositPayloadSchema);
	if (payload === null) return;
	const { chain, params, ...amounts } = payload;
	try {
		const { deposit, prepare } = parseDeposit(ctx, ctx.symbol, chain, params);
		const depositValidation = validateDeposit(
			ctx.policy,
			ctx.cex,
			deposit.network,
			deposit.asset,
		);
		if (!depositValidation.valid) {
			throw new Error(`policy_deposit_denied: ${depositValidation.error}`);
		}
		succeed(ctx, await prepare(amounts));
	} catch (error) {
		if (stableGrpcErrorCode(getErrorMessage(error)) === undefined) {
			safeLogError("Prepare Deposit failed", error);
		}
		rejectWithGrpcError(ctx, error, {
			prefix: "Prepare Deposit failed: ",
			preferStableMessageOnly: true,
		});
	}
}
