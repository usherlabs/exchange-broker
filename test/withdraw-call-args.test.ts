import { describe, expect, test } from "bun:test";
import ccxt from "ccxt";
import { withdrawCallArgs } from "../src/helpers/treasury-discovery";

const ARGS = ["USDT", 12.5, "0xaddress"];

describe("withdrawCallArgs", () => {
	test("CCXT's withdraw takes params as its fourth argument", () => {
		// The normalizer exists for this signature; revisit it if this changes.
		expect(ccxt.binance.prototype.withdraw.toString()).toMatch(
			/^async withdraw\(code, amount, address, params = \{\}\)/,
		);
	});

	test("keeps the network of the form with a tag", () => {
		for (const [tag, expected] of [
			[null, { network: "ETH" }],
			["", { network: "ETH" }],
			["memo", { tag: "memo", network: "ETH" }],
		] as const) {
			expect(withdrawCallArgs([...ARGS, tag, { network: "ETH" }])).toEqual([
				...ARGS,
				expected,
			]);
		}
	});

	test("moves a tag without params", () => {
		expect(withdrawCallArgs([...ARGS, "memo"])).toEqual([
			...ARGS,
			{ tag: "memo" },
		]);
	});

	test("leaves the current form unchanged", () => {
		expect(withdrawCallArgs(ARGS)).toEqual(ARGS);
		expect(withdrawCallArgs([...ARGS, { network: "ETH" }])).toEqual([
			...ARGS,
			{ network: "ETH" },
		]);
	});
});
