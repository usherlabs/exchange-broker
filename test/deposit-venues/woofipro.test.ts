import { expect, test } from "bun:test";
import { orderlyAccountId } from "../../src/helpers/deposit-venues/orderly";
import { woofipro } from "../../src/helpers/deposit-venues/woofipro";
import { describeDepositVenue } from "../deposit-conformance";
import mainnet from "../fixtures/orderly-deposit/mainnet.json";
import {
	ACCOUNT,
	BROKER_HASH,
	orderlyBroker,
	record,
	stubOrderlySources,
	TOKEN_HASH,
	word,
} from "../fixtures/orderly-deposit/stubs";

// Polygon is a chain of WOOFi Pro and not of ModeTrade.
describeDepositVenue("woofipro", woofipro, {
	"orderly-vault": {
		broker: () => orderlyBroker("woofipro").broker,
		account: ACCOUNT,
		symbol: "USDC",
		chain: "POLYGON",
		amountAtoms: "5000000",
		sources: (disagrees) =>
			stubOrderlySources(
				disagrees ? { vault: { allowedUsdc: word("0xbad") } } : {},
			),
	},
});

const ACCOUNT_ID = mainnet.getAccount.data.account_id;

test("computes the account id that Orderly gives the wallet", () => {
	expect(orderlyAccountId(ACCOUNT, "woofi_pro")).toBe(ACCOUNT_ID);
	expect(orderlyAccountId(ACCOUNT, "mode")).not.toBe(ACCOUNT_ID);
});

test("deposits under the WOOFi Pro broker id", async () => {
	const sources = stubOrderlySources();
	try {
		const deposit = woofipro.parse(
			orderlyBroker("woofipro").broker,
			"USDC",
			"POLYGON",
		);
		const steps = await woofipro.prepare(deposit, { amountAtoms: "5000000" });
		expect(steps.sourceChain).toBe("eip155:137");
		expect(steps.call?.args).toEqual([
			ACCOUNT,
			[ACCOUNT_ID, BROKER_HASH.woofi_pro, TOKEN_HASH.USDC, "5000000"],
		]);
		expect(steps.credit.nativeFeeAtoms).toBe(
			String(BigInt(mainnet.vault["137"].fee["woofi_pro:USDC"])),
		);
	} finally {
		sources.restore();
	}
});

test("confirms from the raw history, not from ccxt's parser", async () => {
	const { broker, requests } = orderlyBroker("woofipro", {
		pages: [[record({ chain_id: 137 })]],
	});
	const deposit = woofipro.parse(broker, "USDC", "POLYGON");
	const credit = await woofipro.confirm(deposit, {
		recipientAddress: ACCOUNT,
		amount: 5,
		transactionHash: record().tx_id,
		params: { network: "POLYGON" },
	});
	expect(credit).toMatchObject({ status: "credited", creditedAmount: "5" });
	expect(requests[0]?.url.searchParams.get("side")).toBe("DEPOSIT");
	expect(requests[0]?.headers["orderly-account-id"]).toBe(ACCOUNT_ID);
});
