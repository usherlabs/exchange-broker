import type { Exchange } from "ccxt";
import {
	confirmBridgeDeposit,
	hasArbitrumBridge,
} from "./hyperliquid-deposit-arbitrum-bridge";
import {
	type CctpRoute,
	confirmCctpDeposit,
	describeCctpDeposit,
	resolveCctpRoute,
} from "./hyperliquid-deposit-cctp-hypercore";
import type { HyperliquidBalance } from "./hyperliquid-deposit-core-deposit-wallet";
import {
	confirmLinkedDeposit,
	describeLinkedDeposit,
	type LinkedRoute,
	linkedMethod,
	resolveLinkedRoute,
} from "./hyperliquid-deposit-hyperevm-linked";
import type {
	HyperliquidCredit,
	HyperliquidDepositClaim,
} from "./hyperliquid-deposit-ledger";
import {
	DepositMethodUnsupportedError,
	type HyperliquidEnvironment,
	hyperliquidEnvironment,
} from "./hyperliquid-deposit-source";
import {
	confirmUnitDeposit,
	describeUnitDeposit,
	resolveUnitRoute,
	type UnitRoute,
} from "./hyperliquid-deposit-unit";
import { normalizeBrokerNetworkId } from "./index";

/**
 * Chooses how an asset on a network is deposited to Hyperliquid. Which assets
 * are accepted is always the answer of Hyperliquid, Circle or Unit.
 */

const HYPEREVM_NETWORK = "HYPEREVM";
const ADDRESS = /^0x[0-9a-f]{40}$/;

export type HyperliquidDepositRequest = {
	environment: HyperliquidEnvironment;
	account: string;
	/** The asset without a token id, for the deposit policy and the answer. */
	asset: string;
	tokenId: string | undefined;
	network: string;
	balance: HyperliquidBalance | undefined;
	/** Set when no source needs to be read to know the route. */
	cctp: CctpRoute | undefined;
};

export type HyperliquidDepositRoute =
	| { kind: "cctp"; route: CctpRoute }
	| { kind: "linked"; route: LinkedRoute }
	| { kind: "unit"; route: UnitRoute };

/**
 * The configured account's wallet address. The key that signs for the account
 * may have another address, which is never used here.
 */
function hyperliquidDepositAccount(broker: Exchange): string {
	const account = broker.walletAddress?.toLowerCase();
	if (account === undefined || !ADDRESS.test(account)) {
		throw new Error(
			"The Hyperliquid account's API_KEY must be its wallet address",
		);
	}
	return account;
}

/** The checks a deposit request must pass before anything is read. */
export function parseHyperliquidDepositRequest(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): HyperliquidDepositRequest {
	const { balance, ...others } = params;
	if (Object.keys(others).length > 0) {
		throw new DepositMethodUnsupportedError(
			"The only parameter of a Hyperliquid deposit is balance",
		);
	}
	if (balance !== undefined && balance !== "perps" && balance !== "spot") {
		throw new DepositMethodUnsupportedError("balance must be perps or spot");
	}
	const environment = hyperliquidEnvironment(broker);
	const network = normalizeBrokerNetworkId(chain);
	const [asset = "", tokenId, ...rest] = symbol.trim().split(":");
	if (
		rest.length > 0 ||
		(tokenId !== undefined && network !== HYPEREVM_NETWORK)
	) {
		throw new DepositMethodUnsupportedError(
			"Only a HyperEVM token may be named with its token id, as NAME:tokenId",
		);
	}
	const usdc = asset.toUpperCase() === "USDC";
	if (balance === "perps" && !usdc && network !== HYPEREVM_NETWORK) {
		throw new DepositMethodUnsupportedError(
			"Unit credits the spot balance only",
		);
	}
	const account = hyperliquidDepositAccount(broker);
	return {
		environment,
		account,
		asset,
		tokenId,
		network,
		balance,
		cctp:
			usdc && network !== HYPEREVM_NETWORK
				? resolveCctpRoute(environment, account, network, balance)
				: undefined,
	};
}

/** Asks Hyperliquid or Unit whether it accepts the deposit. */
export async function resolveHyperliquidDepositRoute(
	request: HyperliquidDepositRequest,
): Promise<HyperliquidDepositRoute> {
	const { environment, account, asset, tokenId, network, balance } = request;
	if (request.cctp) {
		return { kind: "cctp", route: request.cctp };
	}
	return network === HYPEREVM_NETWORK
		? {
				kind: "linked",
				route: await resolveLinkedRoute(
					environment,
					account,
					asset,
					tokenId,
					balance,
				),
			}
		: {
				kind: "unit",
				route: await resolveUnitRoute(environment, account, asset, network),
			};
}

/** The route's method and balance, as a client sees them. */
export function summarizeHyperliquidDepositRoute({
	kind,
	route,
}: HyperliquidDepositRoute): { method: string; balance: HyperliquidBalance } {
	switch (kind) {
		case "cctp":
			return { method: "cctp-hypercore", balance: route.balance };
		case "linked":
			return { method: linkedMethod(route), balance: route.balance };
		case "unit":
			return { method: "unit", balance: "spot" };
	}
}

export async function describeHyperliquidDeposit(
	request: HyperliquidDepositRequest,
) {
	const { kind, route } = await resolveHyperliquidDepositRoute(request);
	switch (kind) {
		case "cctp":
			return describeCctpDeposit(route);
		case "linked":
			return describeLinkedDeposit(route);
		case "unit":
			return describeUnitDeposit(route);
	}
}

function isTransactionHash(
	request: HyperliquidDepositRequest,
	hash: string,
): boolean {
	const evm =
		request.network === HYPEREVM_NETWORK ||
		request.cctp?.source.sourceChain.startsWith("eip155:");
	return evm
		? /^0x[0-9a-fA-F]{64}$/.test(hash)
		: /^[0-9a-zA-Z]{32,}(?::[0-9a-zA-Z-]+)?$/.test(hash);
}

export async function confirmHyperliquidDeposit(
	request: HyperliquidDepositRequest,
	claim: HyperliquidDepositClaim,
): Promise<HyperliquidCredit> {
	const { account, network } = request;
	if (!isTransactionHash(request, claim.transactionHash)) {
		return {
			status: "invalid_request",
			message: `ValidationError: transactionHash must be a ${network} transaction hash`,
		};
	}
	if (claim.recipientAddress.trim().toLowerCase() !== account) {
		return {
			status: "mismatch",
			message: `deposit_address_mismatch: expected the configured account ${account}, observed ${claim.recipientAddress}`,
		};
	}
	const { kind, route } = await resolveHyperliquidDepositRoute(request);
	switch (kind) {
		case "cctp":
			return (
				(hasArbitrumBridge(route) &&
					(await confirmBridgeDeposit(route, claim))) ||
				confirmCctpDeposit(route, claim)
			);
		case "linked":
			return confirmLinkedDeposit(route, claim);
		case "unit":
			return confirmUnitDeposit(route, claim);
	}
}
