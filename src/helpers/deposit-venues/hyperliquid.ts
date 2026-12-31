import {
	confirmHyperliquidDeposit,
	parseHyperliquidDepositRequest,
} from "../hyperliquid-deposit";
import { prepareHyperliquidDeposit } from "../hyperliquid-deposit-prepare";
import { defineDepositVenue } from "./venue";

export const hyperliquid = defineDepositVenue({
	note: "Live answers and simulation only; no deposit has been signed",
	methods: {
		"cctp-hypercore": { status: "built" },
		"core-deposit-wallet": { status: "built" },
		"hyperevm-linked": { status: "built" },
		unit: { status: "built" },
	},
	newAccountWarning:
		"The venue has not seen this account; the deposit opens it, and the venue can charge an activation fee.",
	parse: parseHyperliquidDepositRequest,
	prepare: prepareHyperliquidDeposit,
	confirm: confirmHyperliquidDeposit,
});
