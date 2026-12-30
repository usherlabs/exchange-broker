import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import * as grpc from "@grpc/grpc-js";
import type { Exchange } from "ccxt";
import { handleDeposit } from "../src/handlers/execute-action/deposit";
import { handlePrepareDeposit } from "../src/handlers/execute-action/prepare-deposit";
import { Action } from "../src/helpers/constants";
import {
	DEPOSIT_VENUES,
	type DepositVenueEntry,
} from "../src/helpers/deposit-venues/index";
import type { VenueDeposit } from "../src/helpers/deposit-venues/venue";
import { PreparedDepositSchema } from "../src/schemas/prepared-deposit";
import type { PolicyConfig } from "../src/types";
import { createActionContext, testPolicy } from "./order-bounds-fixtures";

/**
 * The rules that every venue meets. A venue joins with its fixtures, in
 * test/deposit-venues/<cex>.test.ts, and needs no registration to run them.
 */

export type DepositCase = {
	broker(): Exchange;
	account: string;
	symbol: string;
	chain: string;
	amountAtoms: string;
	params?: Record<string, string>;
	/**
	 * Stands in for every source. With `disagrees`, an address, token or limit
	 * cannot be read or does not match.
	 */
	sources(disagrees: boolean): { requests: unknown[]; restore: () => void };
};

const UNTESTED = expect.stringContaining("has been confirmed yet");

/** `cases` has one deposit for each of the venue's methods. */
export function describeDepositVenue(
	cex: string,
	venue: VenueDeposit,
	cases: Record<string, DepositCase>,
): void {
	describe(`${cex} deposit rules`, () => {
		let restore = () => {};
		let registered: DepositVenueEntry | undefined;
		beforeAll(() => {
			registered = DEPOSIT_VENUES[cex];
			DEPOSIT_VENUES[cex] = { name: cex, ...venue };
		});
		afterAll(() => {
			if (registered) DEPOSIT_VENUES[cex] = registered;
			else delete DEPOSIT_VENUES[cex];
		});
		afterEach(() => restore());

		function sources(deposit: DepositCase, disagrees = false) {
			restore();
			const stub = deposit.sources(disagrees);
			restore = stub.restore;
			return stub.requests;
		}

		async function run(
			action: typeof Action.PrepareDeposit | typeof Action.Deposit,
			deposit: DepositCase,
			payload: Record<string, string>,
			policy: PolicyConfig = testPolicy({ deposit: {} }),
		) {
			const fixture = createActionContext(action, deposit.broker(), {
				symbol: deposit.symbol,
				payload,
				policy,
			});
			fixture.ctx.cex = cex;
			fixture.ctx.normalizedCex = cex;
			await (action === Action.Deposit ? handleDeposit : handlePrepareDeposit)(
				fixture.ctx,
			);
			expect(fixture.getCallbackCount()).toBe(1);
			return fixture;
		}

		const prepare = (
			deposit: DepositCase,
			params = deposit.params,
			policy?: PolicyConfig,
		) =>
			run(
				Action.PrepareDeposit,
				deposit,
				{
					chain: deposit.chain,
					amountAtoms: deposit.amountAtoms,
					...(params && { params: JSON.stringify(params) }),
				},
				policy,
			);

		test("has a case for each method", () => {
			expect(Object.keys(cases).sort()).toEqual(
				Object.keys(venue.methods).sort(),
			);
		});

		describe.each(Object.entries(cases))("%s", (method, deposit) => {
			test("checks the deposit policy before it reads", async () => {
				const requests = sources(deposit);
				const fixture = await prepare(deposit, deposit.params, testPolicy());
				expect(fixture.getError()?.code).toBe(grpc.status.PERMISSION_DENIED);
				expect(requests).toEqual([]);
			});

			test("refuses an unknown parameter", async () => {
				const requests = sources(deposit);
				const fixture = await prepare(deposit, {
					...deposit.params,
					unknown: "1",
				});
				expect(fixture.getError()?.message).toStartWith(
					"deposit_method_unsupported",
				);
				expect(requests).toEqual([]);
			});

			test("prepares a valid plan for the configured account", async () => {
				sources(deposit);
				const fixture = await prepare(deposit);
				expect(fixture.getError()).toBeNull();
				const plan = PreparedDepositSchema.parse(fixture.getResult());
				expect(plan).toMatchObject({
					venue: cex,
					method,
					amountAtoms: deposit.amountAtoms,
					credit: { account: deposit.account },
				});
				if (plan.approval) {
					expect(plan.approval).toEqual({
						token: plan.asset.address,
						spender: plan.to,
						amountAtoms: deposit.amountAtoms,
					});
				}
				expect(plan.preconditions.warnings).toEqual(
					venue.methods[method]?.status === "tested"
						? expect.not.arrayContaining([UNTESTED])
						: expect.arrayContaining([UNTESTED]),
				);
			});

			test("confirms no other account", async () => {
				sources(deposit);
				const fixture = await run(Action.Deposit, deposit, {
					recipientAddress: "0x00000000000000000000000000000000000000a1",
					amount: "1",
					transactionHash: `0x${"1".repeat(64)}`,
					params: JSON.stringify({ network: deposit.chain }),
				});
				expect(fixture.getError()?.message).toStartWith(
					"deposit_address_mismatch",
				);
			});

			test("gives no plan when a source disagrees", async () => {
				sources(deposit, true);
				const fixture = await prepare(deposit);
				expect(fixture.getError()).not.toBeNull();
				expect(fixture.getResponse()).toBeNull();
			});

			test("prepares the same call again", async () => {
				sources(deposit);
				const steps = async () => {
					const { sourceChain, asset, kind, to, approval, call } = (
						await prepare(deposit)
					).getResult();
					return { sourceChain, asset, kind, to, approval, call };
				};
				const first = await steps();
				expect(await steps()).toEqual(first);
			});
		});
	});
}
