import type { Exchange } from "ccxt";
import { log } from "../logger";

const MARKET_LIST_MAX_AGE_MS = 5 * 60_000;

type MarketList = {
	source?: Exchange;
	checkedAt: number;
	loading?: Promise<Exchange>;
};

function hasSameSymbols(a: Exchange, b: Exchange): boolean {
	return (
		a.symbols.length === b.symbols.length &&
		a.symbols.every((symbol, index) => symbol === b.symbols[index])
	);
}

/**
 * One loaded market list per exchange, used by every keyless public client.
 * The clients stay separate because CCXT cannot run two depths of one symbol,
 * or reliably end one stream, on a shared client for every exchange.
 */
export class SharedPublicMarkets {
	readonly #lists = new Map<string, MarketList>();

	constructor(
		private readonly createExchange: (exchange: string) => Exchange | null,
	) {}

	/** Creates a client whose first market load takes the shared list. */
	createClient(exchange: string): Exchange | null {
		const client = this.createExchange(exchange);
		if (!client) return null;
		const loadMarkets = client.loadMarkets.bind(client);
		client.loadMarkets = async (reload = false, params = {}) => {
			if (!reload && client.markets === undefined) {
				client.setMarketsFromExchange(await this.#current(exchange));
			}
			return loadMarkets(reload, params);
		};
		return client;
	}

	#current(exchange: string): Promise<Exchange> {
		const list = this.#lists.get(exchange) ?? { checkedAt: 0 };
		this.#lists.set(exchange, list);
		if (list.source && Date.now() - list.checkedAt < MARKET_LIST_MAX_AGE_MS) {
			return Promise.resolve(list.source);
		}
		list.loading ??= this.#load(exchange, list).finally(() => {
			list.loading = undefined;
		});
		return list.loading;
	}

	async #load(exchange: string, list: MarketList): Promise<Exchange> {
		// A new client each time: CCXT keeps returning a failed first load.
		const fresh = this.createExchange(exchange);
		if (!fresh) throw new Error(`Exchange ${exchange} is not available`);
		try {
			await fresh.loadMarkets();
		} catch (error) {
			if (!list.source) throw error;
			log.warn("Public market list refresh failed; keeping the loaded list", {
				exchange,
				error,
			});
			return list.source;
		}
		// Live clients hold the list they started with, so an unchanged list is
		// kept instead of adding another copy in memory.
		if (!list.source || !hasSameSymbols(list.source, fresh)) {
			list.source = fresh;
		}
		list.checkedAt = Date.now();
		return list.source;
	}
}
