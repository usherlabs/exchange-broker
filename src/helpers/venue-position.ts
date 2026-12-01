import type { Exchange } from "ccxt";

type PositionRecord = Record<string, unknown>;

/**
 * Keeps CCXT from estimating position fields the venue did not report.
 *
 * Since 4.5.94, CCXT's safePosition fills in missing fields such as
 * liquidationPrice, notional and unrealizedPnl from the others. A caller cannot
 * tell such an estimate from the venue's own value. Two fields CCXT filled in
 * before that are kept: percentage, when the venue reports both of its inputs,
 * and contractSize, from the market.
 */
export function keepVenuePositionFields(exchange: Exchange): void {
	const safePosition = exchange.safePosition.bind(exchange);
	exchange.safePosition = (position) => {
		// CCXT fills in the object it is given.
		const reported: PositionRecord = { ...position };
		const result = safePosition(position);
		const fields = result as unknown as PositionRecord;
		const isReported = (key: string) =>
			reported[key] !== undefined && reported[key] !== null;
		const marketContractSize =
			typeof reported.symbol === "string"
				? exchange.markets?.[reported.symbol]?.contractSize
				: undefined;
		for (const key of Object.keys(fields)) {
			if (
				isReported(key) ||
				(key === "percentage" &&
					isReported("unrealizedPnl") &&
					isReported("initialMargin")) ||
				(key === "contractSize" && fields[key] === marketContractSize)
			) {
				continue;
			}
			if (key in reported) {
				fields[key] = reported[key];
			} else {
				delete fields[key];
			}
		}
		return result;
	};
}
