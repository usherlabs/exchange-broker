import {
	PREPARED_DEPOSIT_SCHEMA_VERSION,
	type PreparedDeposit,
	PreparedDepositSchema,
} from "../schemas/prepared-deposit";
import {
	type HyperliquidDepositRequest,
	resolveHyperliquidDepositRoute,
} from "./hyperliquid-deposit";
import {
	type CctpRoute,
	describeCctpDeposit,
	HOOK_HEADER,
	USDC_DECIMALS,
} from "./hyperliquid-deposit-cctp-hypercore";
import {
	DESTINATION_DEX,
	describeCoreDepositWallet,
} from "./hyperliquid-deposit-core-deposit-wallet";
import {
	describeLinkedDeposit,
	type LinkedRoute,
	type LinkedToken,
} from "./hyperliquid-deposit-hyperevm-linked";
import { DepositMethodUnsupportedError } from "./hyperliquid-deposit-source";
import {
	describeUnitDeposit,
	minimumAtoms,
	type UnitRoute,
} from "./hyperliquid-deposit-unit";

/**
 * Turns a Hyperliquid deposit method into the venue-agnostic steps that a
 * wallet on an EVM chain carries out.
 */

const VALIDITY_MS = 5 * 60_000;
const IRREVERSIBLE = "The transfer cannot be undone once sent.";
const NEW_ACCOUNT =
	"The venue has not seen this account; the deposit opens it, and the venue can charge an activation fee.";
const UNIT_ETHEREUM = { mainnet: "eip155:1", testnet: "eip155:11155111" };
const EVM_ADDRESS = /^0x[0-9a-f]{40}$/;

type Amounts = { amountAtoms: string; maxFeeAtoms?: string };

type Steps = Omit<
	PreparedDeposit,
	"schemaVersion" | "venue" | "amountAtoms" | "expiresAt"
>;

/** A decimal number as an integer of the given decimals, rounded up. */
function ceilAtoms(decimal: string, decimals: number): bigint {
	const [whole = "0", fraction = ""] = decimal.split(".");
	const kept = fraction.slice(0, decimals).padEnd(decimals, "0");
	const rest = /[1-9]/.test(fraction.slice(decimals)) ? 1n : 0n;
	return BigInt(whole + kept) + rest;
}

function ceilDivide(value: bigint, divisor: bigint): bigint {
	return (value + divisor - 1n) / divisor;
}

/** Circle's fee in basis points may have a fraction. */
function cctpMinimumFee(
	amount: bigint,
	fee: { minimumBps: string; forwardAtoms: string },
): bigint {
	const fraction = fee.minimumBps.split(".")[1]?.length ?? 0;
	return (
		ceilDivide(
			amount * ceilAtoms(fee.minimumBps, fraction),
			10_000n * 10n ** BigInt(fraction),
		) + BigInt(fee.forwardAtoms)
	);
}

function assertFeeWithinMaximum(fee: bigint, maxFeeAtoms?: string): void {
	if (maxFeeAtoms !== undefined && BigInt(maxFeeAtoms) < fee) {
		throw new Error(
			`deposit_fee_exceeds_max: The fee is ${fee} atoms and maxFeeAtoms is ${maxFeeAtoms}`,
		);
	}
}

function addressWord(address: string): string {
	return `0x${address.slice(2).padStart(64, "0")}`;
}

/** Tells Circle's forwarder which account and balance to credit. */
function forwardingHook({ account, balance }: CctpRoute): string {
	const dex = DESTINATION_DEX[balance].toString(16).padStart(8, "0");
	return `${HOOK_HEADER}00000018${account.slice(2)}${dex}`;
}

async function prepareCctp(
	route: CctpRoute,
	{ amountAtoms, maxFeeAtoms }: Amounts,
): Promise<Steps> {
	const { network, source, account, balance } = route;
	if (!source.sourceChain.startsWith("eip155:")) {
		throw new DepositMethodUnsupportedError(
			`A deposit from ${network} cannot be prepared: it is not an EVM chain`,
		);
	}
	const method = await describeCctpDeposit(route);
	if (route.environment.name === "testnet" && !method.accountKnown) {
		throw new Error(
			`deposit_account_unknown: Circle's testnet deposit cannot be credited until ${account} exists on Hyperliquid mainnet`,
		);
	}
	const amount = BigInt(amountAtoms);
	const minimumFee = cctpMinimumFee(amount, method.fee);
	assertFeeWithinMaximum(minimumFee, maxFeeAtoms);
	const maximumFee =
		maxFeeAtoms === undefined ? minimumFee : BigInt(maxFeeAtoms);
	if (maximumFee >= amount) {
		throw new Error(
			`deposit_amount_too_small: The amount of ${amount} atoms must exceed the maximum fee of ${maximumFee} atoms`,
		);
	}
	const forwarder = addressWord(method.forwarder);
	return {
		method: method.method,
		sourceChain: method.sourceChain,
		asset: { address: method.token, symbol: "USDC", decimals: USDC_DECIMALS },
		kind: "evm-contract-call",
		to: method.tokenMessenger,
		approval: {
			token: method.token,
			spender: method.tokenMessenger,
			amountAtoms,
		},
		call: {
			signature:
				"depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
			args: [
				amountAtoms,
				method.destinationDomain,
				forwarder,
				method.token,
				forwarder,
				String(maximumFee),
				method.minFinalityThreshold,
				forwardingHook(route),
			],
			valueAtoms: "0",
		},
		credit: {
			account,
			balance,
			estimatedAtoms: String(amount - maximumFee),
			minimumAtoms: null,
			estimatedFeeAtoms: String(minimumFee),
			maxFeeAtoms: String(maximumFee),
		},
		preconditions: {
			accountKnown: method.accountKnown,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				"A first deposit can be charged 1 USDC to activate the account.",
				IRREVERSIBLE,
			],
		},
		observedAt: method.observedAt,
		confirmation: { action: "Deposit", params: { network, balance } },
	};
}

async function prepareCoreDepositWallet(
	{ environment, account, balance }: LinkedRoute,
	{ amountAtoms }: Amounts,
): Promise<Steps> {
	const method = await describeCoreDepositWallet(environment, account, balance);
	return {
		method: method.method,
		sourceChain: method.sourceChain,
		asset: {
			address: method.token,
			symbol: "USDC",
			decimals: method.decimals,
		},
		kind: "evm-contract-call",
		to: method.depositWallet,
		approval: {
			token: method.token,
			spender: method.depositWallet,
			amountAtoms,
		},
		call: {
			signature: "deposit(uint256,uint32)",
			args: [amountAtoms, method.destinationDex],
			valueAtoms: "0",
		},
		credit: {
			account,
			balance,
			estimatedAtoms: amountAtoms,
			minimumAtoms: null,
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
		},
		preconditions: {
			accountKnown: method.accountKnown,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				"Do not transfer USDC directly to the deposit wallet or system address; use deposit().",
				IRREVERSIBLE,
			],
		},
		observedAt: method.observedAt,
		confirmation: {
			action: "Deposit",
			params: { network: "HYPEREVM", balance },
		},
	};
}

async function prepareLinked(
	route: LinkedRoute & { token: LinkedToken },
	{ amountAtoms }: Amounts,
): Promise<Steps> {
	const { account, token } = route;
	const amount = BigInt(amountAtoms);
	// Hyperliquid burns what its own decimals cannot hold.
	const unit = 10n ** BigInt(Math.max(token.decimals - token.weiDecimals, 0));
	const credited = amount - (amount % unit);
	if (credited === 0n) {
		throw new Error(
			`deposit_amount_too_small: Hyperliquid credits ${token.name} in units of ${unit} atoms`,
		);
	}
	const { method, sourceChain, accountKnown, observedAt } =
		await describeLinkedDeposit(route);
	return {
		method,
		sourceChain,
		asset: {
			address: token.contract ?? "native",
			symbol: token.name,
			decimals: token.decimals,
		},
		kind: token.contract === null ? "native-transfer" : "erc20-transfer",
		to: token.systemAddress,
		approval: null,
		call: null,
		credit: {
			account,
			balance: "spot",
			estimatedAtoms: String(credited),
			minimumAtoms: null,
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
		},
		preconditions: {
			accountKnown,
			senderMustMatchAccount: true,
			requiresBrokerTransfer: false,
			warnings: [
				"Hyperliquid credits the sending wallet's spot balance; sender must match the credited account.",
				IRREVERSIBLE,
			],
		},
		observedAt,
		confirmation: {
			action: "Deposit",
			params: { network: "HYPEREVM", balance: "spot" },
		},
	};
}

async function prepareUnit(
	route: UnitRoute,
	{ amountAtoms, maxFeeAtoms }: Amounts,
): Promise<Steps> {
	const { environment, account, asset } = route;
	const network = asset.nativeChain.toUpperCase();
	if (network !== "ETHEREUM") {
		throw new DepositMethodUnsupportedError(
			`A deposit through Unit from ${network} cannot be prepared; only ETHEREUM can`,
		);
	}
	const amount = BigInt(amountAtoms);
	const minimum = minimumAtoms(asset.minAmount);
	if (amount < minimum) {
		throw new Error(
			`deposit_amount_below_minimum: Unit loses a deposit below ${minimum} atoms of ${asset.symbol}`,
		);
	}
	const method = await describeUnitDeposit(route);
	const to = method.address.toLowerCase();
	if (!EVM_ADDRESS.test(to)) {
		throw new DepositMethodUnsupportedError(
			"Unit's deposit address is not an EVM address",
		);
	}
	const contract = asset.erc20TokenInfo?.contractAddress.toLowerCase();
	const fee = contract
		? null
		: ceilAtoms(method.fee.estimate, asset.nativeDecimals);
	if (fee !== null) {
		assertFeeWithinMaximum(fee, maxFeeAtoms);
	}
	const credited = amount - (fee ?? 0n);
	return {
		method: method.method,
		sourceChain: UNIT_ETHEREUM[environment.name],
		asset: {
			address: contract || "native",
			symbol: asset.symbol,
			decimals: asset.nativeDecimals,
		},
		kind: contract ? "erc20-transfer" : "native-transfer",
		to,
		approval: null,
		call: null,
		credit: {
			account,
			balance: "spot",
			estimatedAtoms: String(credited > 0n ? credited : 0n),
			minimumAtoms: minimum > 0n ? String(minimum) : null,
			estimatedFeeAtoms: fee === null ? null : String(fee),
			// Unit takes its fee after the transfer, so nothing can cap it.
			maxFeeAtoms: null,
		},
		preconditions: {
			accountKnown: method.accountKnown,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				"Deposits below the minimum are permanently lost.",
				IRREVERSIBLE,
				...(contract
					? [
							`Unit also charges a fee, estimated at ${method.fee.estimate} of the source chain's native coin; it is not in the credit estimate.`,
						]
					: []),
			],
		},
		observedAt: method.observedAt,
		confirmation: { action: "Deposit", params: { network, balance: "spot" } },
	};
}

async function prepareSteps(
	request: HyperliquidDepositRequest,
	amounts: Amounts,
): Promise<Steps> {
	const { kind, route } = await resolveHyperliquidDepositRoute(request);
	switch (kind) {
		case "cctp":
			return prepareCctp(route, amounts);
		case "linked":
			return route.token === null
				? prepareCoreDepositWallet(route, amounts)
				: prepareLinked({ ...route, token: route.token }, amounts);
		case "unit":
			return prepareUnit(route, amounts);
	}
}

export async function prepareHyperliquidDeposit(
	request: HyperliquidDepositRequest,
	amounts: Amounts,
): Promise<PreparedDeposit> {
	const steps = await prepareSteps(request, amounts);
	const { accountKnown, warnings } = steps.preconditions;
	return PreparedDepositSchema.parse({
		schemaVersion: PREPARED_DEPOSIT_SCHEMA_VERSION,
		venue: "hyperliquid",
		amountAtoms: amounts.amountAtoms,
		...steps,
		preconditions: {
			...steps.preconditions,
			warnings: accountKnown ? warnings : [...warnings, NEW_ACCOUNT],
		},
		expiresAt: new Date(
			Date.parse(steps.observedAt) + VALIDITY_MS,
		).toISOString(),
	});
}
