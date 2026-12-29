import {
	chooseSourceDeposit,
	type DepositClaim,
	type DepositCredit,
} from "./deposit-credit";
import { decimalAmount } from "./deposit-source";
import type { CctpRoute } from "./hyperliquid-deposit-cctp-hypercore";
import { findBridgeCredit } from "./hyperliquid-deposit-ledger";
import {
	addressTopic,
	readEvmTransaction,
	TRANSFER_TOPIC,
} from "./hyperliquid-deposit-source";

/**
 * Hyperliquid's own bridge on Arbitrum. It is deprecated and still credits the
 * sender of a USDC transfer. The broker confirms such deposits and offers CCTP.
 * On testnet the bridge takes a USDC of its own, which is not Circle's.
 *
 * Source: hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/usdc
 */
const BRIDGES = {
	mainnet: {
		network: "ARBITRUM",
		chain: { name: "Arbitrum", rpc: "https://arb1.arbitrum.io/rpc" },
		bridge: "0x2df1c51e09aecf9cacb7bc98cb1742757f163df7",
		token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
	},
	testnet: {
		network: "ARBITRUM_SEPOLIA",
		chain: {
			name: "Arbitrum Sepolia",
			rpc: "https://sepolia-rollup.arbitrum.io/rpc",
		},
		bridge: "0x08cfc1b6b2dcf36a1480b99353a354aa8ac56f89",
		token: "0x1baabb04529d43a73232b713c0fe471f7c7334d5",
	},
} as const;
const USDC_DECIMALS = 6;

export function hasArbitrumBridge(route: CctpRoute): boolean {
	return route.network === BRIDGES[route.environment.name].network;
}

/**
 * Confirms the transaction if its logs show a transfer to the bridge. Answers
 * null when they do not, so that it can be a CCTP burn.
 */
export async function confirmBridgeDeposit(
	{ environment, account, source }: CctpRoute,
	claim: DepositClaim,
): Promise<DepositCredit | null> {
	const { chain, bridge, token } = BRIDGES[environment.name];
	const transaction = await readEvmTransaction(chain, claim.transactionHash);
	if (transaction === null) {
		return { status: "not_found" };
	}
	const transfers = transaction.logs.filter(
		({ address, topics: [event, , to] }) =>
			address.toLowerCase() === token &&
			event === TRANSFER_TOPIC &&
			to === addressTopic(bridge),
	);
	if (transfers.length === 0) {
		return null;
	}
	if (
		transaction.logs.some(
			({ address }) => address.toLowerCase() === source.tokenMessenger,
		)
	) {
		return {
			status: "pending",
			reason:
				"The transaction makes both a bridge deposit and a CCTP burn, so the deposit is ambiguous",
		};
	}
	// The sender of the transfer counts, not the sender of the transaction.
	const amount = chooseSourceDeposit(
		transfers
			.filter(({ topics: [, from] }) => from === addressTopic(account))
			.map(({ data }) => decimalAmount(BigInt(data), USDC_DECIMALS)),
		claim,
		`deposit_address_mismatch: expected address ${account}, but the transaction deposits to Hyperliquid's bridge for another account`,
	);
	return typeof amount === "string"
		? findBridgeCredit(
				environment,
				account,
				transaction.time,
				claim.transactionHash,
				amount,
			)
		: amount;
}
