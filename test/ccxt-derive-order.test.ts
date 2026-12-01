import { describe, expect, test } from "bun:test";
import ccxt from "ccxt";

/**
 * Checks that the pinned CCXT can serve Derive: its current API and an option
 * whose sub-id does not fit a double. Offline, with constructed replies: it
 * says nothing about what the venue accepts.
 */

const SESSION_KEY = `0x${"11".repeat(32)}`;
const SESSION_ADDRESS = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
const OWNER = "0x00000000000000000000000000000000000000b2";
const OPTION = "ETH/USD:USDC-261225-3000-P";
// Above 2 ** 53, so adding one is lost if it is ever handled as a double.
const SUB_ID = 39614082287924319838483674368n;

async function orderRequest(
	subId: bigint,
	params: Record<string, unknown> = {},
) {
	const exchange = new ccxt.derive({
		walletAddress: SESSION_ADDRESS,
		privateKey: SESSION_KEY,
		options: { deriveWalletAddress: OWNER },
	});
	exchange.setMarkets([
		{
			id: "ETH-20261225-3000-P",
			symbol: OPTION,
			base: "ETH",
			quote: "USD",
			settle: "USDC",
			type: "option",
			spot: false,
			option: true,
			contract: true,
			active: true,
			precision: { amount: 0.01, price: 0.1 },
			limits: {},
			info: {
				base_asset_address: "0x00000000000000000000000000000000000000c3",
				base_asset_sub_id: subId.toString(),
			},
		},
	] as never);
	exchange.nonce = () => 1767225600000;
	exchange.milliseconds = () => 1767225600000;
	const sent: { url: string; body: Record<string, unknown> }[] = [];
	exchange.fetchImplementation = async (
		url: string,
		init: { body?: string },
	) => {
		sent.push({ url, body: JSON.parse(init.body ?? "{}") });
		return Response.json({ result: { order: {}, trades: [] } });
	};
	await exchange.createOrder(OPTION, "limit", "buy", 0.1, 12.5, {
		subaccount_id: 7,
		max_fee: 1,
		signature_expiry_sec: 1769817600,
		timeInForce: "IOC",
		clientOrderId: "label-1",
		...params,
	});
	expect(sent).toHaveLength(1);
	return sent[0] as (typeof sent)[number];
}

describe("pinned CCXT on Derive", () => {
	test("sends an option order to the v3 API, signed by the session key", async () => {
		const { url, body } = await orderRequest(SUB_ID);
		expect(url).toBe("https://api.derive.xyz/v3/private/order");
		expect(body).toMatchObject({
			instrument_name: "ETH-20261225-3000-P",
			direction: "buy",
			amount: "0.1",
			limit_price: "12.5",
			max_fee: "1",
			subaccount_id: 7,
			signer: SESSION_ADDRESS,
			time_in_force: "ioc",
			label: "label-1",
		});
		expect(body.signature).toMatch(/^0x[0-9a-f]{130}$/);
	});

	test("signs the option's whole sub-id", async () => {
		const first = await orderRequest(SUB_ID);
		const same = await orderRequest(SUB_ID);
		const next = await orderRequest(SUB_ID + 1n);
		expect(same.body.nonce).toBe(first.body.nonce);
		expect(same.body.signature).toBe(first.body.signature);
		expect(next.body.nonce).toBe(first.body.nonce);
		expect(next.body.signature).not.toBe(first.body.signature);
	});
});
