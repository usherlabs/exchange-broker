import { orderlyDepositVenue } from "./orderly";

/**
 * ModeTrade (trade.mode.network) is the Orderly broker "mode", which
 * GET /v1/public/broker/name calls "Mode"; ccxt's modetrade signs keys for it.
 * Orderly does not list Polygon for it, and the Vault there refuses the broker.
 */
export const modetrade = orderlyDepositVenue({
	label: "ModeTrade",
	brokerId: "mode",
	networks: [
		"ETHEREUM",
		"OPTIMISM",
		"BNB",
		"SONIC",
		"XLAYER",
		"SEI",
		"ROBINHOOD",
		"MANTLE",
		"BASE",
		"ADI",
		"ARBITRUM",
		"AVALANCHE",
		"BERACHAIN",
	],
});
