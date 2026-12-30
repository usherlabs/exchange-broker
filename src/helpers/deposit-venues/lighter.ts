import {
	confirmLighterDeposit,
	parseLighterDepositRequest,
	prepareLighterDeposit,
} from "../lighter-deposit-zklighter";
import { defineDepositVenue } from "./venue";

export const lighter = defineDepositVenue({
	note: "Live answers only; no deposit has been signed",
	methods: { "zklighter-deposit": { status: "built" } },
	newAccountWarning: "Lighter has not seen this account; the deposit opens it.",
	parse: parseLighterDepositRequest,
	prepare: prepareLighterDeposit,
	confirm: confirmLighterDeposit,
});
