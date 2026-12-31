import type { Exchange } from "ccxt";
import { getSessionKeyAccount } from "./session-key-account";

/**
 * The wallet address a deposit is credited to. It is only ever that of a
 * configured account: a request cannot set or replace it.
 */

const ADDRESS = /^0x[0-9a-f]{40}$/i;
/** Kept beside CCXT, which signs or picks accounts by `walletAddress`. */
const walletAddresses = new WeakMap<Exchange, string>();
const requestAccounts = new WeakSet<Exchange>();

/** An exchange whose credentials came with a request. */
export function markRequestAccount(exchange: Exchange): void {
	requestAccounts.add(exchange);
}

/** The wallet address that CCXT or the session key already gives the account. */
function ownAddress(exchange: Exchange): string | undefined {
	return getSessionKeyAccount(exchange)?.owner ?? exchange.walletAddress;
}

/** Sets a configured account's WALLET_ADDRESS. Throws when it cannot be it. */
export function setWalletAddress(
	exchange: Exchange,
	name: string,
	address: string,
): void {
	if (!ADDRESS.test(address)) {
		throw new Error(
			`Invalid ${name}: WALLET_ADDRESS must be an EVM wallet address`,
		);
	}
	const own = ownAddress(exchange);
	if (own && own.toLowerCase() !== address.toLowerCase()) {
		throw new Error(
			`Invalid ${name}: WALLET_ADDRESS differs from API_KEY, which is the account's wallet address`,
		);
	}
	walletAddresses.set(exchange, address);
}

export function configuredAddress(
	broker: Exchange,
	venueName: string,
	kind = "wallet address",
): string {
	if (requestAccounts.has(broker)) {
		throw new Error(
			`A ${venueName} deposit needs a configured account; credentials from request metadata are not used`,
		);
	}
	const address = (
		walletAddresses.get(broker) ?? ownAddress(broker)
	)?.toLowerCase();
	if (address === undefined) {
		throw new Error(
			`The ${venueName} account has no wallet address; set CEX_BROKER_${String(broker.id).toUpperCase()}_WALLET_ADDRESS`,
		);
	}
	if (!ADDRESS.test(address)) {
		throw new Error(`The ${venueName} account's API_KEY must be its ${kind}`);
	}
	return address;
}
