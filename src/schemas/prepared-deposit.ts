import { z } from "zod";

export const PREPARED_DEPOSIT_SCHEMA_VERSION = "venue-deposit/v1";

const slugSchema = z.string().regex(/^[a-z][a-z0-9-]{0,47}$(?![\s\S])/);
const addressSchema = z.string().regex(/^0x[0-9a-f]{40}$(?![\s\S])/);
// A malformed amount stops the parse before amounts are added up below.
const atomsSchema = z
	.string()
	.regex(/^(0|[1-9][0-9]{0,77})$(?![\s\S])/, { abort: true });
const positiveAtomsSchema = z
	.string()
	.regex(/^[1-9][0-9]{0,77}$(?![\s\S])/, { abort: true });
const timeSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$(?![\s\S])/);

/**
 * One deposit that a wallet can carry out: at most one exact approval, then
 * one transfer or call. It has the same shape for every venue.
 */
export const PreparedDepositSchema = z
	.object({
		schemaVersion: z.literal(PREPARED_DEPOSIT_SCHEMA_VERSION),
		venue: slugSchema,
		method: slugSchema,
		sourceChain: z.string().regex(/^eip155:[1-9][0-9]{0,77}$(?![\s\S])/),
		asset: z
			.object({
				address: z.union([z.literal("native"), addressSchema]),
				symbol: z
					.string()
					.regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$(?![\s\S])/),
				decimals: z.number().int().min(0).max(36),
			})
			.strict(),
		amountAtoms: positiveAtomsSchema,
		kind: z.enum(["native-transfer", "erc20-transfer", "evm-contract-call"]),
		to: addressSchema,
		approval: z
			.object({
				token: addressSchema,
				spender: addressSchema,
				amountAtoms: positiveAtomsSchema,
			})
			.strict()
			.nullable(),
		call: z
			.object({
				signature: z.string(),
				args: z.array(z.unknown()),
				valueAtoms: atomsSchema,
			})
			.strict()
			.nullable(),
		credit: z
			.object({
				account: addressSchema,
				balance: z.string().nullable(),
				estimatedAtoms: atomsSchema.nullable(),
				minimumAtoms: positiveAtomsSchema.nullable(),
				estimatedFeeAtoms: atomsSchema.nullable(),
				maxFeeAtoms: atomsSchema.nullable(),
				/** What the call spends in the chain's coin beyond the asset. */
				nativeFeeAtoms: atomsSchema.nullable(),
			})
			.strict(),
		preconditions: z
			.object({
				accountKnown: z.boolean(),
				senderMustMatchAccount: z.boolean(),
				requiresBrokerTransfer: z.boolean(),
				warnings: z.array(z.string().min(1).max(280)).max(16),
			})
			.strict(),
		observedAt: timeSchema,
		expiresAt: timeSchema,
		confirmation: z
			.object({
				action: z.literal("Deposit"),
				params: z.record(z.string(), z.string()),
			})
			.strict(),
	})
	.strict()
	.superRefine((value, ctx) => {
		const { kind, asset, approval, call, to, amountAtoms } = value;
		const check = (holds: boolean, path: string, message: string) => {
			if (!holds) {
				ctx.addIssue({ code: "custom", path: [path], message });
			}
		};
		if (kind === "evm-contract-call") {
			check(call !== null, "call", "A contract call needs a call");
			check(
				approval === null ||
					(asset.address !== "native" &&
						approval.token === asset.address &&
						approval.spender === to &&
						approval.amountAtoms === amountAtoms),
				"approval",
				"An approval must be of the exact amount of the asset to the called contract",
			);
		} else {
			check(
				(asset.address === "native") === (kind === "native-transfer"),
				"asset",
				`The asset does not fit ${kind}`,
			);
			check(approval === null, "approval", "A transfer has no approval");
			check(call === null, "call", "A transfer has no call");
		}
		const { nativeFeeAtoms } = value.credit;
		if (call === null) {
			check(
				nativeFeeAtoms === null,
				"credit",
				"Only a call can spend a native fee",
			);
		} else {
			const spent = asset.address === "native" ? BigInt(amountAtoms) : 0n;
			check(
				BigInt(call.valueAtoms) === spent + BigInt(nativeFeeAtoms ?? 0),
				"call",
				"The call's value must be the native fee, plus the amount of a native asset",
			);
		}
		check(
			Date.parse(value.expiresAt) > Date.parse(value.observedAt),
			"expiresAt",
			"Must be after observedAt",
		);
	});

export type PreparedDeposit = z.infer<typeof PreparedDepositSchema>;
