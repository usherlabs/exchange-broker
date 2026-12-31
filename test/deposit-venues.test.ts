import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import ccxt from "ccxt";
import { handleDeposit } from "../src/handlers/execute-action/deposit";
import { handlePrepareDeposit } from "../src/handlers/execute-action/prepare-deposit";
import { Action } from "../src/helpers/constants";
import {
	DEPOSIT_VENUES,
	type DepositVenueEntry,
} from "../src/helpers/deposit-venues/index";
import * as registered from "../src/helpers/deposit-venues/registered";
import {
	defineDepositVenue,
	type VenueDeposit,
} from "../src/helpers/deposit-venues/venue";
import {
	createActionContext,
	createOfflineExchange,
	testPolicy,
} from "./order-bounds-fixtures";

function status(entry: DepositVenueEntry): string {
	if (!("methods" in entry)) {
		return entry.status === "planned" ? "Planned" : "Blocked";
	}
	const methods = Object.entries(entry.methods);
	const tested = methods.flatMap(([method, state]) =>
		state.status === "tested"
			? [`\`${method}\` on ${state.network}, ${state.date}`]
			: [],
	);
	if (tested.length === 0) {
		return "Built, not tested";
	}
	const untested = methods.flatMap(([method, state]) =>
		state.status === "tested" ? [] : [`\`${method}\``],
	);
	return [
		`Tested: ${tested.join("; ")}`,
		...(untested.length ? [`not tested: ${untested.join(", ")}`] : []),
	].join("; ");
}

describe("deposit venues", () => {
	test("are shown in the README as the registry has them", () => {
		const readme = readFileSync(join(import.meta.dir, "../README.md"), "utf8");
		const section = readme
			.split("#### Perpetual DEX deposit status\n")[1]
			?.split("\n#")[0];
		const rows = section?.split("\n").filter((line) => line.startsWith("|"));
		expect(rows?.slice(2)).toEqual(
			Object.entries(DEPOSIT_VENUES).map(([cex, entry]) => {
				const id = ccxt.exchanges.includes(cex) ? `\`${cex}\`` : "not in CCXT";
				return `| ${entry.name} | ${id} | ${status(entry)} | ${entry.note} |`;
			}),
		);
	});

	test("each implemented one is listed and has its rules test", () => {
		for (const cex of Object.keys(registered)) {
			expect(Object.keys(DEPOSIT_VENUES)).toContain(cex);
			expect(
				existsSync(join(import.meta.dir, `deposit-venues/${cex}.test.ts`)),
			).toBe(true);
		}
	});

	test.each([
		...Object.entries(DEPOSIT_VENUES).flatMap(([cex, entry]) =>
			"methods" in entry ? [] : [cex],
		),
		"binance",
	])("prepares nothing for %s", async (cex) => {
		const fixture = createActionContext(
			Action.PrepareDeposit,
			createOfflineExchange("binance").broker,
			{
				symbol: "USDC",
				payload: { chain: "ETHEREUM", amountAtoms: "1" },
				policy: testPolicy({ deposit: {} }),
			},
		);
		fixture.ctx.cex = cex;
		fixture.ctx.normalizedCex = cex;
		await handlePrepareDeposit(fixture.ctx);
		expect(fixture.getError()?.code).toBe(grpc.status.UNIMPLEMENTED);
		expect(fixture.getError()?.message).toStartWith(
			"deposit_method_unsupported",
		);
		expect(fixture.getResponse()).toBeNull();
	});
});

/** A venue whose functions throw, or answer, what a test gives them. */
async function answerOf(
	action: typeof Action.PrepareDeposit | typeof Action.Deposit,
	venue: Partial<VenueDeposit>,
) {
	const throwing = async () => {
		throw new Error("unused");
	};
	const previous = DEPOSIT_VENUES.binance;
	DEPOSIT_VENUES.binance = {
		name: "binance",
		...defineDepositVenue(
			{
				note: "",
				methods: {},
				newAccountWarning: "",
				parse: () => ({ asset: "USDC", network: "ETHEREUM" }),
				prepare: throwing,
				confirm: throwing,
				...venue,
			},
			"Venue",
		),
	};
	try {
		const fixture = createActionContext(
			action,
			createOfflineExchange("binance").broker,
			{
				symbol: "USDC",
				payload:
					action === Action.Deposit
						? {
								recipientAddress: "0x1",
								amount: "1",
								transactionHash: "0x2",
								params: '{"network":"ETHEREUM"}',
							}
						: { chain: "ETHEREUM", amountAtoms: "1" },
				policy: testPolicy({ deposit: {} }),
			},
		);
		await (action === Action.Deposit ? handleDeposit : handlePrepareDeposit)(
			fixture.ctx,
		);
		return fixture;
	} finally {
		if (previous) DEPOSIT_VENUES.binance = previous;
		else delete DEPOSIT_VENUES.binance;
	}
}

describe("a venue's errors", () => {
	const fail = (error: Error) => async () => {
		throw error;
	};
	const both = [Action.PrepareDeposit, Action.Deposit] as const;

	test.each<[string, Error, grpc.status, string]>([
		[
			"a source's answer",
			new Error("venue POST failed: <html>upstream</html>"),
			grpc.status.UNIMPLEMENTED,
			"deposit_observation_unavailable: ",
		],
		[
			"ccxt's refusal of the credentials",
			new ccxt.AuthenticationError('venue {"error":"upstream"}'),
			grpc.status.UNAUTHENTICATED,
			"AuthenticationError: ",
		],
		[
			"the venue's own refusal",
			new Error("deposit_account_unknown: upstream is not said"),
			grpc.status.FAILED_PRECONDITION,
			"deposit_account_unknown: ",
		],
	])("reach the client with a stable code for %s", async (_, error, code, start) => {
		for (const action of both) {
			const fixture = await answerOf(action, {
				prepare: fail(error),
				confirm: fail(error),
			});
			expect(fixture.getError()?.code).toBe(code);
			expect(fixture.getError()?.message).toStartWith(start);
			expect(fixture.getError()?.message).not.toContain("<html>");
			expect(fixture.getError()?.message).not.toContain('{"error"');
		}
	});

	test("give a refused request the unsupported code", async () => {
		for (const action of both) {
			const fixture = await answerOf(action, {
				parse: () => {
					throw new Error("The account has no API key");
				},
			});
			expect(fixture.getError()).toMatchObject({
				code: grpc.status.UNIMPLEMENTED,
				message: "deposit_method_unsupported: The account has no API key",
			});
		}
	});
});
