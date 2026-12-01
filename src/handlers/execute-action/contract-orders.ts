import * as grpc from "@grpc/grpc-js";
import ccxt, { Precise } from "ccxt";
import type { z } from "zod";
import {
	archiveOrderExecutionInBackground,
	captureMarketMetadataSnapshot,
	rethrowArchiveDurabilityError,
} from "../../helpers/broker-execution-archive";
import { Action } from "../../helpers/constants";
import {
	type ContractOrderResult,
	checkContractOrder,
	contractOrderParams,
	ensureContractMarkets,
	establishedRejection,
	normalizeContractOrder,
} from "../../helpers/contract-order";
import { findContractOrderByClientId } from "../../helpers/contract-order-lookup";
import {
	mapCcxtErrorToGrpcStatus,
	stableGrpcErrorCode,
} from "../../helpers/grpc/status";
import {
	emitOrderExecutionTelemetryInBackground,
	type OrderTelemetryContext,
} from "../../helpers/order-telemetry";
import {
	getSessionKeyAccount,
	type SessionKeyAccount,
} from "../../helpers/session-key-account";
import {
	getErrorMessage,
	safeLogRedactedError,
} from "../../helpers/shared/errors";
import { sanitizeVenueError } from "../../helpers/venue-evidence";
import {
	ContractCancelPayloadSchema,
	ContractOrderLookupPayloadSchema,
} from "../../schemas/action-payloads";
import type { ExecuteActionContext } from "./context";
import { parsePayloadForAction } from "./context";

function record(
	ctx: ExecuteActionContext,
	context: OrderTelemetryContext,
	order: ContractOrderResult | undefined,
	error?: unknown,
	marketMetadataHash?: string,
): void {
	emitOrderExecutionTelemetryInBackground(
		ctx.otelMetrics,
		context,
		order,
		error,
	);
	archiveOrderExecutionInBackground(ctx.brokerArchiver, context, order, error, {
		marketMetadataHash,
	});
}

function reject(
	ctx: ExecuteActionContext,
	code: grpc.status,
	message: string,
): void {
	ctx.wrappedCallback({ code, message }, null);
}

async function createContractOrder(ctx: ExecuteActionContext): Promise<void> {
	const { broker, cex, symbol, selectedBrokerAccount } = ctx;
	let check: Awaited<ReturnType<typeof checkContractOrder>>;
	try {
		check = await checkContractOrder({
			policy: ctx.policy,
			exchange: broker,
			cex,
			symbol,
			payload: ctx.call.request.payload,
		});
	} catch (error) {
		safeLogRedactedError("Contract order could not be checked", error);
		return reject(
			ctx,
			mapCcxtErrorToGrpcStatus(error) ?? grpc.status.UNAVAILABLE,
			"order_not_submitted: Could not read venue rules",
		);
	}
	if (!check.valid) {
		return reject(
			ctx,
			grpc.status.INVALID_ARGUMENT,
			check.reasons.map((reason) => reason.message).join("; "),
		);
	}
	const { terms } = check;
	const context: OrderTelemetryContext = {
		action: "CreateOrder",
		cex,
		accountLabel: selectedBrokerAccount?.label,
		symbol: terms.contract.symbol,
		side: terms.side,
		orderType: "limit",
		requestedQuantity: Number(terms.amountBase),
		requestedNotional: Number(Precise.stringMul(terms.amountBase, terms.price)),
		clientOrderId: terms.clientOrderId,
		brokerObservedTimestamp: new Date().toISOString(),
	};
	if (selectedBrokerAccount?.label) {
		ctx.orderActivityTracker?.record(
			cex,
			selectedBrokerAccount.label,
			terms.contract.symbol,
		);
	}
	let marketMetadataHash: string | undefined;
	let submitted = false;
	try {
		marketMetadataHash = await captureMarketMetadataSnapshot(
			ctx.brokerArchiver,
			broker,
			{
				exchange: cex,
				accountSelector: selectedBrokerAccount?.label,
				symbol: terms.contract.symbol,
				action: "CreateOrder",
				brokerObservedTimestamp: context.brokerObservedTimestamp,
				clientOrderId: terms.clientOrderId,
			},
		);
		const params = contractOrderParams(broker, terms);
		submitted = true;
		// CCXT accepts decimal strings at runtime; its declarations only name
		// numbers here.
		const placed = await broker.createOrder(
			terms.contract.symbol,
			"limit",
			terms.side,
			terms.amountBase as unknown as number,
			terms.price as unknown as number,
			params,
		);
		const order = normalizeContractOrder(broker, placed.info);
		if (!order.id || order.clientOrderId !== terms.clientOrderId) {
			throw new Error("The venue's reply does not identify the order");
		}
		record(ctx, context, order, undefined, marketMetadataHash);
		return ctx.wrappedCallback(null, { result: JSON.stringify(order) });
	} catch (error) {
		rethrowArchiveDurabilityError(error);
		safeLogRedactedError("Contract order creation failed", error);
		record(ctx, context, undefined, error, marketMetadataHash);
		if (!submitted) {
			return reject(
				ctx,
				grpc.status.INTERNAL,
				"order_not_submitted: The order could not be prepared",
			);
		}
		const rejection = establishedRejection(error);
		if (rejection) {
			return reject(ctx, grpc.status.FAILED_PRECONDITION, rejection);
		}
		reject(
			ctx,
			grpc.status.UNKNOWN,
			`order_outcome_unknown: The order may have been accepted; look up clientOrderId ${terms.clientOrderId} and do not resend it`,
		);
	}
}

async function getContractOrder(
	ctx: ExecuteActionContext,
	account: SessionKeyAccount,
	lookup: z.infer<typeof ContractOrderLookupPayloadSchema>,
): Promise<ContractOrderResult> {
	await ensureContractMarkets(ctx.broker);
	if (lookup.orderId !== undefined) {
		// Without a symbol, an order of an expired contract can still be read.
		const order = await ctx.broker.fetchOrder(lookup.orderId);
		return normalizeContractOrder(ctx.broker, order.info);
	}
	return findContractOrderByClientId(
		ctx.broker,
		account.subaccountId,
		lookup.clientOrderId ?? "",
		lookup.since ?? 0,
	);
}

function rejectRead(
	ctx: ExecuteActionContext,
	context: OrderTelemetryContext,
	error: unknown,
): void {
	rethrowArchiveDurabilityError(error);
	safeLogRedactedError(`${context.action} failed for ${ctx.cex}`, error);
	record(ctx, context, undefined, error);
	const message = getErrorMessage(error);
	const stable = stableGrpcErrorCode(message);
	if (stable !== undefined) {
		reject(ctx, stable, message);
		return;
	}
	reject(
		ctx,
		error instanceof ccxt.OrderNotFound
			? grpc.status.NOT_FOUND
			: grpc.status.INTERNAL,
		`${context.action} failed: ${sanitizeVenueError(error, ctx.broker)}`,
	);
}

async function readContractOrder(
	ctx: ExecuteActionContext,
	account: SessionKeyAccount,
): Promise<void> {
	const lookup = parsePayloadForAction(ctx, ContractOrderLookupPayloadSchema);
	if (lookup === null) return;
	const context: OrderTelemetryContext = {
		action: "GetOrderDetails",
		cex: ctx.cex,
		accountLabel: ctx.selectedBrokerAccount?.label,
		symbol: ctx.symbol,
		clientOrderId: lookup.clientOrderId,
	};
	try {
		const order = await getContractOrder(ctx, account, lookup);
		if (!order.id) {
			throw new ccxt.OrderNotFound("The venue returned no order");
		}
		if (ctx.symbol && order.symbol !== ctx.symbol) {
			throw new Error(
				"order_symbol_mismatch: The order is for another contract",
			);
		}
		record(ctx, context, order);
		ctx.wrappedCallback(null, { result: JSON.stringify(order) });
	} catch (error) {
		rejectRead(ctx, context, error);
	}
}

async function cancelContractOrder(ctx: ExecuteActionContext): Promise<void> {
	const payload = parsePayloadForAction(ctx, ContractCancelPayloadSchema);
	if (payload === null) return;
	const context: OrderTelemetryContext = {
		action: "CancelOrder",
		cex: ctx.cex,
		accountLabel: ctx.selectedBrokerAccount?.label,
		symbol: ctx.symbol,
	};
	if (!ctx.symbol) {
		return reject(
			ctx,
			grpc.status.INVALID_ARGUMENT,
			"ValidationError: Symbol required",
		);
	}
	try {
		await ensureContractMarkets(ctx.broker);
		const cancelled = await ctx.broker.cancelOrder(payload.orderId, ctx.symbol);
		const order = normalizeContractOrder(ctx.broker, cancelled.info);
		record(ctx, context, order);
		ctx.wrappedCallback(null, { result: JSON.stringify(order) });
	} catch (error) {
		rejectRead(ctx, context, error);
	}
}

/** Order actions on a venue enabled for contract orders. */
export async function handleContractOrders(
	ctx: ExecuteActionContext,
): Promise<void> {
	const account = getSessionKeyAccount(ctx.broker);
	if (!account) {
		return reject(
			ctx,
			grpc.status.FAILED_PRECONDITION,
			"Contract orders need a configured session-key account",
		);
	}
	if (ctx.action === Action.CreateOrder) return createContractOrder(ctx);
	if (ctx.action === Action.GetOrderDetails)
		return readContractOrder(ctx, account);
	if (ctx.action === Action.CancelOrder) return cancelContractOrder(ctx);
}
