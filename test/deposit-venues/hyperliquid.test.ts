import { hyperliquid as venue } from "../../src/helpers/deposit-venues/hyperliquid";
import { type DepositCase, describeDepositVenue } from "../deposit-conformance";
import unit from "../fixtures/hyperliquid-deposit/unit.json";
import {
	hyperliquid,
	stubPrepareSources,
} from "../hyperliquid-deposit-fixtures";

const ACCOUNT = "0xc6d330e5b7deb31824b837aa77771178bd8e6713";

function deposit(
	symbol: string,
	chain: string,
	amountAtoms: string,
	disagreement: Parameters<typeof stubPrepareSources>[0],
	{ account = ACCOUNT, sandbox = false } = {},
): DepositCase {
	return {
		broker: () => hyperliquid({ sandbox, walletAddress: account }),
		account,
		symbol,
		chain,
		amountAtoms,
		sources: (disagrees) => stubPrepareSources(disagrees ? disagreement : {}),
	};
}

describeDepositVenue("hyperliquid", venue, {
	"cctp-hypercore": deposit(
		"USDC",
		"SEPOLIA",
		"10000000",
		{ fees: [] },
		{ sandbox: true },
	),
	"core-deposit-wallet": deposit("USDC", "HYPEREVM", "5000000", {
		role: "unknown",
	}),
	"hyperevm-linked": deposit("USDT0", "HYPEREVM", "1", { spotMeta: {} }),
	unit: deposit(
		"ETH",
		"ETHEREUM",
		"10000000000000000",
		// An address that Unit's guardians did not sign.
		{ unitAddress: { ...unit.addresses.virtual, signatures: {} } },
		{ account: unit.account },
	),
});
