import type { Exchange } from "ccxt";
import {
	type ContractOrderResult,
	normalizeContractOrder,
} from "./contract-order";
import { isRecord } from "./shared/guards";

const PAGE_SIZE = 500;
const MAX_PAGES = 20;
/** The window ends after the venue's present, whatever the broker's clock. */
const CLOCK_ALLOWANCE_MS = 60_000;

type LookupClient = {
	privatePostGetOpenOrders: (
		params: Record<string, unknown>,
	) => Promise<unknown>;
	privatePostGetOrderHistory: (
		params: Record<string, unknown>,
	) => Promise<unknown>;
};

function ordersOf(reply: unknown): Record<string, unknown>[] | undefined {
	const result = isRecord(reply) ? reply.result : undefined;
	const orders = isRecord(result) ? result.orders : undefined;
	return Array.isArray(orders) && orders.every(isRecord) ? orders : undefined;
}

function pageCount(reply: unknown): number | undefined {
	const result = isRecord(reply) ? reply.result : undefined;
	const pagination = isRecord(result) ? result.pagination : undefined;
	const pages = isRecord(pagination) ? pagination.num_pages : undefined;
	return typeof pages === "number" && Number.isInteger(pages) && pages >= 0
		? pages
		: undefined;
}

/**
 * Finds the one order that carries a client order id. Open orders are read
 * first, then order history from `since` to now, so an order that completes
 * between the reads is still seen. Not observing an order never means it was
 * not placed.
 */
export async function findContractOrderByClientId(
	exchange: Exchange,
	subaccountId: number,
	clientOrderId: string,
	since: number,
): Promise<ContractOrderResult> {
	const client = exchange as unknown as LookupClient;
	const incomplete = () =>
		new Error(
			`order_lookup_incomplete: The orders since ${since} could not be read in full`,
		);
	const matches = new Map<string, Record<string, unknown>>();
	const collect = (orders: Record<string, unknown>[]) => {
		for (const order of orders) {
			if (order.label !== clientOrderId) {
				continue;
			}
			if (typeof order.order_id !== "string" || order.order_id === "") {
				throw incomplete();
			}
			matches.set(order.order_id, order);
		}
	};

	const open = ordersOf(
		await client.privatePostGetOpenOrders({ subaccount_id: subaccountId }),
	);
	if (!open) {
		throw incomplete();
	}
	collect(open);

	const until = exchange.nonce() + CLOCK_ALLOWANCE_MS;
	for (let page = 1; ; page += 1) {
		const reply = await client.privatePostGetOrderHistory({
			subaccount_id: subaccountId,
			from_timestamp: since,
			to_timestamp: until,
			page,
			page_size: PAGE_SIZE,
		});
		const orders = ordersOf(reply);
		const pages = pageCount(reply);
		if (!orders || pages === undefined) {
			throw incomplete();
		}
		collect(orders);
		if (page >= pages) {
			break;
		}
		if (page >= MAX_PAGES) {
			throw incomplete();
		}
	}

	const [match, ...others] = [...matches.values()];
	if (others.length > 0) {
		throw new Error(
			`client_order_id_ambiguous: ${matches.size} orders carry this client order id`,
		);
	}
	if (!match) {
		throw new Error(
			`order_not_observed: No order with this client order id was observed between ${since} and ${until}; it may still exist`,
		);
	}
	return normalizeContractOrder(exchange, match);
}
