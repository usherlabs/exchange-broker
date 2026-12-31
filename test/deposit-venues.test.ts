import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as grpc from "@grpc/grpc-js";
import ccxt from "ccxt";
import { handlePrepareDeposit } from "../src/handlers/execute-action/prepare-deposit";
import { Action } from "../src/helpers/constants";
import {
	DEPOSIT_VENUES,
	type DepositVenueEntry,
} from "../src/helpers/deposit-venues/index";
import * as registered from "../src/helpers/deposit-venues/registered";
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
