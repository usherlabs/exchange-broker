import * as grpc from "@grpc/grpc-js";
import ccxt from "ccxt";
import { normalizeBrokerNetworkId } from "../../helpers";
import {
	archiveTransferEventInBackground,
	normalizeCcxtTransactionForArchive,
	normalizeTimestamp,
} from "../../helpers/broker-execution-archive";
import {
	depositField,
	depositMatchesTransaction,
	normalizeAddress,
	normalizeDepositStatus,
	stringAmountEquals,
} from "../../helpers/deposit";
import type { DepositClaim } from "../../helpers/deposit-credit";
import { DepositMethodUnsupportedError } from "../../helpers/deposit-source";
import { stableGrpcErrorCode } from "../../helpers/grpc/status";
import {
	confirmHyperliquidDeposit,
	parseHyperliquidDepositRequest,
} from "../../helpers/hyperliquid-deposit";
import {
	confirmLighterDeposit,
	parseLighterDepositRequest,
} from "../../helpers/lighter-deposit-zklighter";
import { log } from "../../helpers/logger";
import { getErrorMessage, safeLogError } from "../../helpers/shared/errors";
import {
	resolveTransferNetwork,
	type TransferNetworkResolution,
} from "../../helpers/transfer-network";
import type { ExchangeWithDiscovery } from "../../helpers/treasury-discovery";
import {
	type DepositPayload,
	DepositPayloadSchema,
} from "../../schemas/action-payloads";
import type { ExecuteActionContext } from "./context";
import { parsePayloadForAction, rejectWithGrpcError, succeed } from "./context";

/** The venue's own checks, and how it confirms a deposit that passes them. */
function parseVenueDeposit(
	{ broker, normalizedCex }: ExecuteActionContext,
	symbol: string,
	chain: string,
) {
	if (normalizedCex === "lighter") {
		const deposit = parseLighterDepositRequest(broker, symbol, chain);
		return {
			network: deposit.network,
			confirm: (claim: DepositClaim) => confirmLighterDeposit(deposit, claim),
		};
	}
	const deposit = parseHyperliquidDepositRequest(broker, symbol, chain);
	return {
		network: deposit.network,
		confirm: (claim: DepositClaim) => confirmHyperliquidDeposit(deposit, claim),
	};
}

/** Confirmed from the venue's own record of the credit, not through ccxt. */
async function handleVenueDeposit(
	ctx: ExecuteActionContext,
	symbol: string,
	value: DepositPayload,
): Promise<void> {
	const { normalizedCex, selectedBrokerAccount } = ctx;
	const { network, chain = network } = value.params;
	if (
		chain === undefined ||
		(network !== undefined &&
			normalizeBrokerNetworkId(String(network)) !==
				normalizeBrokerNetworkId(String(chain)))
	) {
		return ctx.wrappedCallback(
			{
				code: grpc.status.INVALID_ARGUMENT,
				message:
					"ValidationError: params.network must name the network the deposit was sent on",
			},
			null,
		);
	}
	try {
		const deposit = parseVenueDeposit(ctx, symbol, String(chain));
		const credit = await deposit.confirm(value);
		if (credit.status === "invalid_request" || credit.status === "mismatch") {
			return ctx.wrappedCallback(
				{
					code:
						credit.status === "mismatch"
							? grpc.status.FAILED_PRECONDITION
							: grpc.status.INVALID_ARGUMENT,
					message: credit.message,
				},
				null,
			);
		}
		const answer = {
			status: credit.status,
			exchange: normalizedCex,
			accountSelector: selectedBrokerAccount?.label,
			asset: symbol,
			operatorAlias: deposit.network,
			brokerNetworkId: deposit.network,
			exchangeNetworkId: deposit.network,
			txid: value.transactionHash,
			transactionId: value.transactionHash,
			address: value.recipientAddress,
			expectedAmount: value.amount,
		};
		if (credit.status !== "credited") {
			return succeed(ctx, {
				...answer,
				...(credit.status === "pending" && { reason: credit.reason }),
				raw: null,
			});
		}
		archiveTransferEventInBackground(ctx.brokerArchiver, {
			exchange: normalizedCex,
			accountSelector: selectedBrokerAccount?.label,
			assetSymbol: symbol,
			transfer: {
				eventKind: "deposit",
				lifecycleAction: "observe_deposit",
				// transfer_events holds ccxt's vocabulary; see below.
				status: "ok",
				amount: credit.creditedAmount,
				address: credit.account,
				network: deposit.network,
				externalId: value.transactionHash,
				txid: value.transactionHash,
				exchangeTimestamp: normalizeTimestamp(credit.creditedAt),
				payload: credit.entry,
			},
		});
		const observedAmount = Number(credit.creditedAmount);
		succeed(ctx, {
			...answer,
			amount: observedAmount,
			observedAmount,
			observedAddress: credit.account,
			creditedAt: credit.creditedAt,
			raw: credit.entry,
		});
	} catch (error) {
		const message = getErrorMessage(error);
		if (error instanceof DepositMethodUnsupportedError) {
			return ctx.wrappedCallback(
				{ code: stableGrpcErrorCode(message), message },
				null,
			);
		}
		safeLogError("Deposit confirmation failed", error);
		rejectWithGrpcError(ctx, error, {
			message,
			prefix: "deposit_observation_unavailable: ",
			appendClassName: true,
		});
	}
}

export async function handleDeposit(ctx: ExecuteActionContext): Promise<void> {
	const {
		normalizedCex,
		symbol,
		selectedBrokerAccount,
		broker,
		brokerArchiver,
	} = ctx;

	if (!symbol) {
		return ctx.wrappedCallback(
			{
				code: grpc.status.INVALID_ARGUMENT,
				message: "ValidationError: Symbol required",
			},
			null,
		);
	}
	const value = parsePayloadForAction(ctx, DepositPayloadSchema);
	if (value === null) return;
	if (normalizedCex === "hyperliquid" || normalizedCex === "lighter") {
		return handleVenueDeposit(ctx, symbol, value);
	}
	let depositNetwork: TransferNetworkResolution | undefined;
	try {
		const depositBroker = broker as ExchangeWithDiscovery;
		const requestedNetwork =
			typeof value.params.network === "string"
				? value.params.network
				: typeof value.params.chain === "string"
					? value.params.chain
					: undefined;
		depositNetwork = requestedNetwork
			? await resolveTransferNetwork(broker, symbol, requestedNetwork)
			: undefined;
		const depositParams: Record<string, unknown> = {
			...(value.params ?? {}),
		};
		if (depositNetwork) {
			depositParams.network = depositNetwork.exchangeNetworkId;
		}
		if (
			typeof depositBroker.fetchDeposits !== "function" ||
			depositBroker.has?.fetchDeposits === false
		) {
			return ctx.wrappedCallback(null, {
				result: JSON.stringify({
					status: "unsupported",
					exchange: normalizedCex,
					accountSelector: selectedBrokerAccount?.label,
					asset: symbol,
					operatorAlias: depositNetwork?.operatorAlias ?? null,
					brokerNetworkId: depositNetwork?.brokerNetworkId ?? null,
					exchangeNetworkId: depositNetwork?.exchangeNetworkId ?? null,
					txid: value.transactionHash,
					transactionId: value.transactionHash,
					address: value.recipientAddress,
					expectedAmount: value.amount,
					raw: null,
				}),
			});
		}
		const deposits = (await depositBroker.fetchDeposits(
			symbol,
			value.since,
			50,
			depositParams,
		)) as unknown as Array<Record<string, unknown>>;
		const deposit = deposits.find((deposit) =>
			depositMatchesTransaction(deposit, value.transactionHash),
		);
		if (deposit) {
			const observedAmount = depositField(deposit, ["amount"]);
			if (
				observedAmount !== undefined &&
				!stringAmountEquals(observedAmount, value.amount)
			) {
				return ctx.wrappedCallback(
					{
						code: grpc.status.FAILED_PRECONDITION,
						message: `deposit_amount_mismatch: expected ${value.amount}, observed ${observedAmount}`,
					},
					null,
				);
			}
			const observedAddress = depositField(deposit, [
				"address",
				"recipientAddress",
				"to",
				"destination",
			]);
			if (
				normalizeAddress(observedAddress) !== undefined &&
				normalizeAddress(observedAddress) !==
					normalizeAddress(value.recipientAddress)
			) {
				return ctx.wrappedCallback(
					{
						code: grpc.status.FAILED_PRECONDITION,
						message: `deposit_address_mismatch: expected address ${value.recipientAddress}, observed ${String(observedAddress)}`,
					},
					null,
				);
			}
			const responseStatus = normalizeDepositStatus(
				depositField(deposit, ["status", "state"]),
			);
			// The RPC contract uses deposit lifecycle statuses such as "credited";
			// transfer_events retains ccxt's raw lowercased vocabulary such as "ok"
			// because accounting consumers query that archive contract directly.
			const archiveStatus = normalizeCcxtTransactionForArchive(deposit).status;
			const depositTxid = String(
				depositField(deposit, ["txid", "txId", "tx_hash", "txHash"]) ??
					value.transactionHash,
			);
			const creditedAt = depositField(deposit, [
				"creditedAt",
				"credited_at",
				"updated",
				"updatedAt",
				"timestamp",
				"datetime",
			]);
			// Observed deposit lifecycle fact (contract lifecycle_action
			// "observe_deposit"). MergeTree keeps all observations; dedup, if needed,
			// is at read time over (exchange, account, symbol, external_id, status).
			archiveTransferEventInBackground(brokerArchiver, {
				exchange: normalizedCex,
				accountSelector: selectedBrokerAccount?.label,
				assetSymbol: symbol,
				transfer: {
					eventKind: "deposit",
					lifecycleAction: "observe_deposit",
					status: archiveStatus,
					amount:
						observedAmount !== undefined ? String(observedAmount) : undefined,
					address: String(observedAddress ?? value.recipientAddress),
					network: depositNetwork?.exchangeNetworkId,
					externalId: depositTxid,
					txid: depositTxid,
					exchangeTimestamp: normalizeTimestamp(creditedAt),
					payload: deposit,
				},
			});
			log.info(
				`Amount ${value.amount} at ${value.transactionHash} . Paid to ${value.recipientAddress}`,
			);
			return ctx.wrappedCallback(null, {
				result: JSON.stringify({
					status: responseStatus,
					exchange: normalizedCex,
					accountSelector: selectedBrokerAccount?.label,
					asset: symbol,
					operatorAlias: depositNetwork?.operatorAlias ?? null,
					brokerNetworkId: depositNetwork?.brokerNetworkId ?? null,
					exchangeNetworkId: depositNetwork?.exchangeNetworkId ?? null,
					txid:
						depositField(deposit, ["txid", "txId", "tx_hash", "txHash"]) ??
						value.transactionHash,
					transactionId: value.transactionHash,
					amount: observedAmount,
					observedAmount,
					expectedAmount: value.amount,
					address: value.recipientAddress,
					observedAddress,
					confirmations: depositField(deposit, ["confirmations"]),
					creditedAt: depositField(deposit, [
						"creditedAt",
						"credited_at",
						"updated",
						"updatedAt",
						"timestamp",
						"datetime",
					]),
					raw: deposit,
				}),
			});
		}
		return ctx.wrappedCallback(null, {
			result: JSON.stringify({
				status: "not_found",
				exchange: normalizedCex,
				accountSelector: selectedBrokerAccount?.label,
				asset: symbol,
				operatorAlias: depositNetwork?.operatorAlias ?? null,
				brokerNetworkId: depositNetwork?.brokerNetworkId ?? null,
				exchangeNetworkId: depositNetwork?.exchangeNetworkId ?? null,
				txid: value.transactionHash,
				transactionId: value.transactionHash,
				address: value.recipientAddress,
				expectedAmount: value.amount,
				raw: null,
			}),
		});
	} catch (error) {
		safeLogError("Deposit confirmation failed", error);
		const message = getErrorMessage(error);
		if (error instanceof ccxt.NotSupported) {
			return ctx.wrappedCallback(null, {
				result: JSON.stringify({
					status: "unsupported",
					exchange: normalizedCex,
					accountSelector: selectedBrokerAccount?.label,
					asset: symbol,
					operatorAlias: depositNetwork?.operatorAlias ?? null,
					brokerNetworkId: depositNetwork?.brokerNetworkId ?? null,
					exchangeNetworkId: depositNetwork?.exchangeNetworkId ?? null,
					txid: value.transactionHash,
					transactionId: value.transactionHash,
					address: value.recipientAddress,
					expectedAmount: value.amount,
					raw: { error: message },
				}),
			});
		}
		rejectWithGrpcError(ctx, error, {
			message,
			prefix: "deposit_observation_unavailable: ",
			appendClassName: true,
		});
	}
}
