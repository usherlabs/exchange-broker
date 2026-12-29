import { webcrypto } from "node:crypto";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bech32m, createBase58check } from "@scure/base";
import { Precise } from "ccxt";
import { z } from "zod";
import {
	chooseSourceDeposit,
	type DepositClaim,
	type DepositCredit,
} from "./deposit-credit";
import {
	DepositMethodUnsupportedError,
	decimalAmount,
	readSourceAnswer,
	requestSource,
} from "./deposit-source";
import { findTransferCredit } from "./hyperliquid-deposit-ledger";
import {
	type HyperliquidEnvironment,
	readAccountKnown,
} from "./hyperliquid-deposit-source";

/**
 * Unit gives each Hyperliquid account a deposit address on a native chain and
 * credits its own Hyperliquid token, such as UBTC. Unit says what it accepts.
 *
 * API: docs.hyperunit.xyz/developers/api
 * Guardian keys: docs.hyperunit.xyz/developers/key-addresses
 * Signatures: docs.hyperunit.xyz/developers/api/generate-address/guardian-signatures
 */
const UNIT = {
	mainnet: {
		api: "https://api.hyperunit.xyz",
		guardians: {
			"unit-node":
				"04dc6f89f921dc816aa69b687be1fcc3cc1d48912629abc2c9964e807422e1047e0435cb5ba0fa53cb9a57a9c610b4e872a0a2caedda78c4f85ebafcca93524061",
			"hl-node":
				"048633ea6ab7e40cdacf37d1340057e84bb9810de0687af78d031e9b07b65ad4ab379180ab55075f5c2ebb96dab30d2c2fab49d5635845327b6a3c27d20ba4755b",
			"field-node":
				"04ae2ab20787f816ea5d13f36c4c4f7e196e29e867086f3ce818abb73077a237f841b33ada5be71b83f4af29f333dedc5411ca4016bd52ab657db2896ef374ce99",
		},
	},
	testnet: {
		api: "https://api.hyperunit-testnet.xyz",
		guardians: {
			"node-1":
				"04bab844e8620c4a1ec304df6284cd6fdffcde79b3330a7bffb1e4cecfee72d02a7c1f3a4415b253dc8d6ca2146db170e1617605cc8a4160f539890b8a24712152",
			"hl-node-testnet":
				"04502d20a0d8d8aaea9395eb46d50ad2d8278c1b3a3bcdc200d531253612be23f5f2e9709bf3a3a50d1447281fa81aca0bf2ac2a6a3cb8a12978381d73c24bb2d9",
			"field-node":
				"04e674a796ff01d6b74f4ee4079640729797538cdb4926ec333ce1bd18414ef7f22c1a142fd76dca120614045273f30338cd07d79bc99872c76151756aaec0f8e8",
		},
	},
} as const;
const GUARDIAN_THRESHOLD = 2;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const FlowsSchema = z.object({
	assets: z.array(
		z.object({
			symbol: z.string().min(1),
			nativeChain: z.string().min(1),
			nativeDecimals: z.number().int().nonnegative(),
			minAmount: z.string().regex(/^[0-9]+(?:\.[0-9]+)?$/),
			hypeTokenInfo: z.object({
				name: z.string().min(1),
				tokenId: z.string().min(1),
			}),
			splTokenInfo: z.object({}).nullish(),
			erc20TokenInfo: z.object({ contractAddress: z.string() }).nullish(),
		}),
	),
});

type UnitAsset = z.infer<typeof FlowsSchema>["assets"][number];

export type UnitRoute = {
	environment: HyperliquidEnvironment;
	account: string;
	asset: UnitAsset;
};

/** Finds the asset among those that Unit accepts now. */
export async function resolveUnitRoute(
	environment: HyperliquidEnvironment,
	account: string,
	symbol: string,
	network: string,
): Promise<UnitRoute> {
	const { assets } = await readSourceAnswer(
		"Unit asset request",
		await requestSource(`${UNIT[environment.name].api}/flows`),
		FlowsSchema,
	);
	const [asset, ...others] = assets.filter(
		(candidate) =>
			candidate.symbol.toUpperCase() === symbol.toUpperCase() &&
			candidate.nativeChain.toUpperCase() === network,
	);
	if (asset === undefined) {
		throw new DepositMethodUnsupportedError(
			`Unit does not accept ${symbol} from ${network}`,
		);
	}
	if (others.length > 0) {
		throw new DepositMethodUnsupportedError(
			`Unit has several assets named ${symbol} on ${network}`,
		);
	}
	return { environment, account, asset };
}

/** EIP-55. Unit's guardians sign the account in this form. */
function checksumAddress(address: string): string {
	const digits = address.slice(2).toLowerCase();
	const hash = Buffer.from(keccak_256(Buffer.from(digits))).toString("hex");
	return `0x${[...digits]
		.map((digit, index) =>
			Number.parseInt(hash.charAt(index), 16) >= 8
				? digit.toUpperCase()
				: digit,
		)
		.join("")}`;
}

/**
 * The address as the guardians sign it. Unit shows a Zcash address in the
 * ZIP 320 form (tex1), and the guardians sign the same key hash as t1.
 */
function signedAddress(address: string): string {
	if (!address.startsWith("tex1")) {
		return address;
	}
	const { bytes } = bech32m.decodeToBytes(address);
	return createBase58check(sha256).encode(
		Uint8Array.from([0x1c, 0xb8, ...bytes]),
	);
}

async function assertGuardiansSigned(
	route: UnitRoute,
	address: string,
	signatures: Record<string, string>,
): Promise<void> {
	const { environment, account, asset } = route;
	const destination = checksumAddress(account);
	const signed = signedAddress(address);
	const coinType = EVM_ADDRESS.test(address) ? "ethereum" : asset.nativeChain;
	const proposals = [
		`user-${coinType}-hyperliquid-${destination}-${signed}`,
		// Unit's older signatures, which it never made for Ethereum addresses.
		...(coinType === "ethereum"
			? []
			: [
					`${destination}-hyperliquid-${asset.symbol.toLowerCase()}-${signed}-${asset.nativeChain}-deposit`,
				]),
	];
	let verified = 0;
	for (const [guardian, publicKey] of Object.entries(
		UNIT[environment.name].guardians,
	)) {
		const signature = signatures[guardian];
		if (signature === undefined) {
			continue;
		}
		const key = await webcrypto.subtle.importKey(
			"raw",
			Buffer.from(publicKey, "hex"),
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["verify"],
		);
		const results = await Promise.all(
			proposals.map((proposal) =>
				webcrypto.subtle.verify(
					{ name: "ECDSA", hash: "SHA-256" },
					key,
					Buffer.from(signature, "base64"),
					Buffer.from(`${guardian}:${proposal}`),
				),
			),
		);
		if (results.includes(true)) {
			verified++;
		}
	}
	if (verified < GUARDIAN_THRESHOLD) {
		throw new Error(
			`Unit's deposit address has ${verified} valid guardian signatures and needs ${GUARDIAN_THRESHOLD}`,
		);
	}
}

const GeneratedAddressSchema = z.object({
	status: z.literal("OK"),
	address: z.string().min(1),
	signatures: z.record(z.string(), z.string()),
});

async function readDepositAddress(route: UnitRoute): Promise<string> {
	const { environment, account, asset } = route;
	const { address, signatures } = await readSourceAnswer(
		"Unit address request",
		await requestSource(
			`${UNIT[environment.name].api}/gen/${encodeURIComponent(asset.nativeChain)}/hyperliquid/${encodeURIComponent(asset.symbol.toLowerCase())}/${account}`,
		),
		GeneratedAddressSchema,
	);
	await assertGuardiansSigned(route, address, signatures);
	return address;
}

const nativeFeeSchema = z.object({
	"deposit-fee-in-units": z.number().nonnegative(),
	depositEta: z.string(),
});
const erc20FeeSchema = z.object({
	"erc20-deposit-fee-in-units": z.number().nonnegative(),
	"erc20-deposit-eta": z.string(),
});

/** Unit's current estimate, in the source chain's own coin. */
async function readFeeEstimate({ environment, asset }: UnitRoute) {
	const source = "Unit fee request";
	const response = await requestSource(
		`${UNIT[environment.name].api}/v2/estimate-fees`,
	);
	const exact = (fee: number) => new Precise(String(fee)).toString();
	if (asset.erc20TokenInfo?.contractAddress) {
		const key = `${asset.nativeChain}-erc20`;
		const fees = await readSourceAnswer(
			source,
			response,
			z.object({ [key]: erc20FeeSchema }),
		);
		const fee = fees[key] as z.infer<typeof erc20FeeSchema>;
		return {
			estimate: exact(fee["erc20-deposit-fee-in-units"]),
			eta: fee["erc20-deposit-eta"],
		};
	}
	const key = asset.splTokenInfo ? "spl" : asset.nativeChain;
	const fees = await readSourceAnswer(
		source,
		response,
		z.object({ [key]: nativeFeeSchema }),
	);
	const fee = fees[key] as z.infer<typeof nativeFeeSchema>;
	return {
		estimate: exact(fee["deposit-fee-in-units"]),
		eta: fee.depositEta,
	};
}

/** Unit loses a deposit below the minimum, so a fraction is rounded up. */
export function minimumAtoms(minAmount: string): bigint {
	const [whole = "0", fraction = ""] = minAmount.split(".");
	return BigInt(whole) + (/[1-9]/.test(fraction) ? 1n : 0n);
}

export async function describeUnitDeposit(route: UnitRoute) {
	const { environment, account, asset } = route;
	const [address, fee, accountKnown] = await Promise.all([
		readDepositAddress(route),
		readFeeEstimate(route),
		readAccountKnown(environment.hyperliquid, account),
	]);
	return {
		method: "unit",
		environment: environment.name,
		sourceChain: asset.nativeChain,
		asset: asset.symbol,
		decimals: asset.nativeDecimals,
		address,
		minimum: decimalAmount(minimumAtoms(asset.minAmount), asset.nativeDecimals),
		fee,
		hyperliquidToken: `${asset.hypeTokenInfo.name}:${asset.hypeTokenInfo.tokenId}`,
		account,
		balance: "spot",
		accountKnown,
		observedAt: new Date().toISOString(),
	};
}

const OperationsSchema = z.object({
	operations: z
		.array(
			z.object({
				sourceTxHash: z.string(),
				destinationTxHash: z.string().nullish(),
				sourceChain: z.string(),
				destinationChain: z.string(),
				destinationAddress: z.string(),
				asset: z.string(),
				sourceAmount: z.string().regex(/^[0-9]+$/),
				state: z.string(),
				opCreatedAt: z.iso.datetime(),
			}),
		)
		.nullable(),
});

type UnitOperation = NonNullable<
	z.infer<typeof OperationsSchema>["operations"]
>[number];

/** Unit adds an output, trace or address to a source hash: "<hash>:<part>". */
function isSourceTransaction(operation: UnitOperation, hash: string): boolean {
	const fold = (value: string) =>
		/^(?:0x)?[0-9a-f]+(?::|$)/i.test(value) ? value.toLowerCase() : value;
	const source = fold(operation.sourceTxHash);
	return source === fold(hash) || source.startsWith(`${fold(hash)}:`);
}

export async function confirmUnitDeposit(
	route: UnitRoute,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { environment, account, asset } = route;
	const answer = await readSourceAnswer(
		"Unit operations request",
		await requestSource(`${UNIT[environment.name].api}/operations/${account}`),
		OperationsSchema,
	);
	const operations = (answer.operations ?? []).filter(
		(operation) =>
			operation.destinationChain === "hyperliquid" &&
			operation.sourceChain === asset.nativeChain &&
			operation.asset.toUpperCase() === asset.symbol.toUpperCase() &&
			// Unit leaves it empty until it has created the operation.
			(operation.destinationAddress === "" ||
				operation.destinationAddress.toLowerCase() === account) &&
			isSourceTransaction(operation, claim.transactionHash),
	);
	if (operations.length === 0) {
		return { status: "not_found" };
	}
	const amounts = operations.map((operation) =>
		decimalAmount(operation.sourceAmount, asset.nativeDecimals),
	);
	const amount = chooseSourceDeposit(amounts, claim, "");
	if (typeof amount !== "string") {
		return amount;
	}
	const operation = operations[amounts.indexOf(amount)] as UnitOperation;
	if (!operation.destinationTxHash) {
		return {
			status: "pending",
			reason: `Unit has not credited the deposit yet; its state is ${operation.state}`,
		};
	}
	// "<sender>:<nonce>" names one Hyperliquid transfer.
	const transfer = /^(0x[0-9a-fA-F]{40}):([0-9]+)$/.exec(
		operation.destinationTxHash,
	);
	if (transfer === null) {
		throw new Error("Unit operations request gave an unexpected answer");
	}
	const sender = transfer[1]?.toLowerCase();
	const nonce = Number(transfer[2]);
	return findTransferCredit(
		environment,
		account,
		Date.parse(operation.opCreatedAt),
		(entry) =>
			entry.type === "spotTransfer" &&
			entry.user === sender &&
			entry.nonce === nonce &&
			entry.token === asset.hypeTokenInfo.name,
	);
}
