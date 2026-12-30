import { lighter as venue } from "../../src/helpers/deposit-venues/lighter";
import { describeDepositVenue } from "../deposit-conformance";
import recorded from "../fixtures/lighter-deposit/mainnet.json";
import { lighter, stubLighterSources } from "../lighter-deposit-fixtures";

describeDepositVenue("lighter", venue, {
	"zklighter-deposit": {
		broker: lighter,
		account: recorded.account,
		symbol: "USDC",
		chain: "ETHEREUM",
		amountAtoms: "5000000",
		sources: (disagrees) =>
			stubLighterSources(
				disagrees ? { assetConfigs: { "3": recorded.assetConfigs["2"] } } : {},
			),
	},
});
