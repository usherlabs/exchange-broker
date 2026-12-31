import { orderlyDepositVenue } from "./orderly";

/** WOOFi Pro is the Orderly broker "woofi_pro" (GET /v1/public/broker/name). */
export const woofipro = orderlyDepositVenue({
	label: "WOOFi Pro",
	brokerId: "woofi_pro",
	networks: [
		"ETHEREUM",
		"OPTIMISM",
		"BNB",
		"POLYGON",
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
