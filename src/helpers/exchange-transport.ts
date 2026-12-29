import type { Exchange } from "ccxt";

// ccxt calls a user-supplied fetchImplementation as fetch(url, init) and also
// passes node-style `timeout`/`agent` options, which the platform fetch ignores.
type CcxtFetchInit = {
	method: string;
	headers?: Record<string, string>;
	body?: string;
	signal?: AbortSignal;
};

/**
 * Makes a ccxt exchange instance send its REST requests with the platform fetch.
 *
 * ccxt resolves its fetch implementation on the instance's first request. If
 * none is installed by then, on Node it loads its own undici client and never
 * consults a fetchImplementation assigned later, so this runs at creation
 * (applyCommonExchangeConfig does this).
 */
export function setExchangeTransport(exchange: Exchange): void {
	exchange.fetchImplementation = (url: string, init: CcxtFetchInit) =>
		fetch(url, {
			method: init.method,
			headers: init.headers,
			body: init.body,
			signal: init.signal,
			// Exchange REST APIs do not redirect legitimately; ccxt's native fetch
			// path refuses redirects too.
			redirect: "error",
		});
}
