import { describe, expect, test } from "bun:test";
import ccxt from "ccxt";
import { isOrderNotFound } from "../src/helpers/order-not-found";
import missingOrder from "./fixtures/mexc-unknown-order.json";

const reply = JSON.stringify(missingOrder.body);

function mexcError(body: string): Error {
	return new ccxt.ExchangeError(`mexc ${body}`);
}

/** The error CCXT's own MEXC adapter throws for the recorded reply. */
function recordedMexcError(): unknown {
	try {
		new ccxt.mexc().handleErrors(
			missingOrder.http_status,
			"Bad Request",
			"https://api.mexc.com/api/v3/order",
			"GET",
			{},
			reply,
			missingOrder.body,
			{},
			undefined,
		);
	} catch (error) {
		return error;
	}
	throw new Error("CCXT accepted the recorded MEXC reply");
}

describe("isOrderNotFound", () => {
	test.each(["mexc", "binance"])("accepts ccxt OrderNotFound on %s", (cex) => {
		const error = new ccxt.OrderNotFound("missing order");
		expect(isOrderNotFound(cex, error)).toBe(true);
	});

	test("accepts the recorded MEXC missing-order reply", () => {
		const error = recordedMexcError();
		// CCXT leaves the code unmapped, so the MEXC reply decides the result.
		expect(error).toBeInstanceOf(ccxt.ExchangeError);
		expect(error).not.toBeInstanceOf(ccxt.OrderNotFound);
		expect(isOrderNotFound("mexc", error)).toBe(true);
	});

	test.each([
		{ code: -2015, msg: "Order does not exist." },
		{ code: 700004, msg: "Order does not exist." },
		{ code: "-2013", msg: "Order does not exist." },
		{ code: -2013, msg: "Request failed" },
		{ code: -2013, msg: "Order does not exist" },
		{ code: -2013, msg: "order does not exist." },
	])("rejects another MEXC code or message: %j", (body) => {
		const error = mexcError(JSON.stringify(body));
		expect(isOrderNotFound("mexc", error)).toBe(false);
	});

	test.each([
		"",
		"Order does not exist.",
		'{"code":-2013,"msg":"Order does not exist."',
		`${reply} trailing`,
		"null",
		"-2013",
		'"Order does not exist."',
		`[${reply}]`,
		"{}",
		'{"code":-2013}',
		'{"msg":"Order does not exist."}',
	])("rejects a malformed MEXC reply: %j", (body) => {
		expect(isOrderNotFound("mexc", mexcError(body))).toBe(false);
	});

	test.each([
		reply,
		`binance ${reply}`,
		`mexc${reply}`,
		`Error: mexc ${reply}`,
	])("rejects a MEXC reply without the adapter prefix: %j", (message) => {
		const error = new ccxt.ExchangeError(message);
		expect(isOrderNotFound("mexc", error)).toBe(false);
	});

	test.each<[string, unknown]>([
		["a plain Error", new Error(`mexc ${reply}`)],
		["a ccxt NetworkError", new ccxt.NetworkError(`mexc ${reply}`)],
		["a string", `mexc ${reply}`],
		["the bare reply body", missingOrder.body],
		["null", null],
		["undefined", undefined],
	])("rejects %s in place of a ccxt ExchangeError", (_label, error) => {
		expect(isOrderNotFound("mexc", error)).toBe(false);
	});

	test.each([
		"binance",
		"gate",
	])("rejects the MEXC missing-order reply on %s", (cex) => {
		expect(isOrderNotFound(cex, recordedMexcError())).toBe(false);
	});
});
