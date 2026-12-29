import { validateDeposit } from "../../helpers";
import { stableGrpcErrorCode } from "../../helpers/grpc/status";
import { parseHyperliquidDepositRequest } from "../../helpers/hyperliquid-deposit";
import { prepareHyperliquidDeposit } from "../../helpers/hyperliquid-deposit-prepare";
import { getErrorMessage, safeLogError } from "../../helpers/shared/errors";
import { PrepareDepositPayloadSchema } from "../../schemas/action-payloads";
import type { ExecuteActionContext } from "./context";
import {
	parsePayloadForAction,
	rejectWithGrpcError,
	requireSymbol,
	succeed,
} from "./context";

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
		if (ctx.normalizedCex !== "hyperliquid") {
			throw new Error(
				`deposit_method_unsupported: A deposit to ${ctx.normalizedCex} cannot be prepared`,
			);
		}
		const deposit = parseHyperliquidDepositRequest(
			ctx.broker,
			ctx.symbol,
			chain,
			params,
		);
		const depositValidation = validateDeposit(
			ctx.policy,
			ctx.cex,
			deposit.network,
			deposit.asset,
		);
		if (!depositValidation.valid) {
			throw new Error(`policy_deposit_denied: ${depositValidation.error}`);
		}
		succeed(ctx, await prepareHyperliquidDeposit(deposit, amounts));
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
