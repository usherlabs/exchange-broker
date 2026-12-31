import ccxt, { type Exchange } from "ccxt";

/**
 * CCXT's class of an exchange: the streaming one, or the REST one when CCXT has
 * none, as for Hibachi. A REST class refuses every `watch` call as not
 * supported.
 */
export function findExchangeClass(cex: string): typeof Exchange | undefined {
	const streaming = (ccxt.pro as Record<string, typeof Exchange>)[cex];
	if (streaming) return streaming;
	return ccxt.exchanges.includes(cex)
		? (ccxt as unknown as Record<string, typeof Exchange>)[cex]
		: undefined;
}
