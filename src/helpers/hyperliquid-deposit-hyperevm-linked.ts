import { Precise } from "ccxt";
import { z } from "zod";
import {
	chooseSourceDeposit,
	type DepositClaim,
	type DepositCredit,
} from "./deposit-credit";
import {
	addressTopic,
	DepositMethodUnsupportedError,
	decimalAmount,
	readEvmTransaction,
	TRANSFER_TOPIC,
} from "./deposit-source";
import {
	CORE_DEPOSIT_WALLETS,
	confirmCoreDepositWallet,
	describeCoreDepositWallet,
	type HyperliquidBalance,
} from "./hyperliquid-deposit-core-deposit-wallet";
import { findTransferCredit } from "./hyperliquid-deposit-ledger";
import {
	type HyperliquidEnvironment,
	readAccountKnown,
	readHyperliquidInfo,
} from "./hyperliquid-deposit-source";

/**
 * A token that Hyperliquid links to HyperEVM is deposited with a transfer to
 * its system address. Hyperliquid credits the sender's spot balance.
 *
 * Source: hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/
 * hypercore-less-than-greater-than-hyperevm-transfers
 */

/** HYPE is HyperEVM's native coin: it has no contract and its own address. */
const HYPE_INDEX = { mainnet: 150, testnet: 1105 } as const;
const HYPE_SYSTEM_ADDRESS = "0x2222222222222222222222222222222222222222";
const HYPE_DECIMALS = 18;
/** Received(address indexed user, uint256 amount), of HYPE's system address */
const RECEIVED_TOPIC =
	"0x88a5966d370b9919b20f3e2c13ff65706f196a4e32cc2c12bf57088f88525874";

const SpotMetaSchema = z.object({
	tokens: z.array(
		z.object({
			name: z.string(),
			index: z.number().int().nonnegative(),
			tokenId: z.string().toLowerCase(),
			weiDecimals: z.number().int().nonnegative(),
			evmContract: z
				.object({
					address: z
						.string()
						.toLowerCase()
						.regex(/^0x[0-9a-f]{40}$/),
					evm_extra_wei_decimals: z.number().int(),
				})
				.nullable(),
		}),
	),
});

export type LinkedToken = {
	name: string;
	index: number;
	tokenId: string;
	weiDecimals: number;
	/** The decimals of the token on HyperEVM. */
	decimals: number;
	/** Null for HYPE. */
	contract: string | null;
	systemAddress: string;
};

export type LinkedRoute = {
	environment: HyperliquidEnvironment;
	account: string;
	balance: HyperliquidBalance;
	/** The token, or null when Circle's wallet takes its deposits. */
	token: LinkedToken | null;
};

/**
 * Finds the token by its name, or by Hyperliquid's NAME:tokenId. A name that
 * several tokens have is refused without its tokenId.
 */
async function readLinkedToken(
	environment: HyperliquidEnvironment,
	name: string,
	tokenId: string | undefined,
): Promise<LinkedToken> {
	const { tokens } = await readHyperliquidInfo(
		environment.hyperliquid,
		{ type: "spotMeta" },
		SpotMetaSchema,
	);
	const [token, ...others] = tokens.filter(
		(candidate) =>
			candidate.name.toUpperCase() === name.toUpperCase() &&
			(tokenId === undefined || candidate.tokenId === tokenId.toLowerCase()),
	);
	if (token === undefined) {
		throw new DepositMethodUnsupportedError(
			`Hyperliquid has no token ${name}${tokenId === undefined ? "" : `:${tokenId}`}`,
		);
	}
	if (others.length > 0) {
		throw new DepositMethodUnsupportedError(
			`Hyperliquid has several tokens named ${name}; name one as ${[token, ...others].map((candidate) => `${candidate.name}:${candidate.tokenId}`).join(" or ")}`,
		);
	}
	const { evmContract, ...identity } = token;
	if (token.index === HYPE_INDEX[environment.name]) {
		return {
			...identity,
			decimals: HYPE_DECIMALS,
			contract: null,
			systemAddress: HYPE_SYSTEM_ADDRESS,
		};
	}
	if (evmContract === null) {
		throw new DepositMethodUnsupportedError(
			`Hyperliquid does not link ${token.name} to HyperEVM`,
		);
	}
	return {
		...identity,
		decimals: token.weiDecimals + evmContract.evm_extra_wei_decimals,
		contract: evmContract.address,
		systemAddress: `0x20${token.index.toString(16).padStart(38, "0")}`,
	};
}

export async function resolveLinkedRoute(
	environment: HyperliquidEnvironment,
	account: string,
	asset: string,
	tokenId: string | undefined,
	balance: HyperliquidBalance | undefined,
): Promise<LinkedRoute> {
	const token = await readLinkedToken(environment, asset, tokenId);
	if (token.contract === CORE_DEPOSIT_WALLETS[environment.name].wallet) {
		return {
			environment,
			account,
			balance: balance ?? "perps",
			token: null,
		};
	}
	if (balance === "perps") {
		throw new DepositMethodUnsupportedError(
			"Hyperliquid credits a HyperEVM transfer to the spot balance only",
		);
	}
	return { environment, account, balance: "spot", token };
}

export function linkedMethod(route: LinkedRoute): string {
	return route.token === null ? "core-deposit-wallet" : "hyperevm-linked";
}

export async function describeLinkedDeposit(route: LinkedRoute) {
	const { environment, account, balance, token } = route;
	if (token === null) {
		return describeCoreDepositWallet(environment, account, balance);
	}
	const accountKnown = await readAccountKnown(environment.hyperliquid, account);
	return {
		method: linkedMethod(route),
		sourceChain: environment.hyperEvmChain,
		token: token.contract,
		decimals: token.decimals,
		systemAddress: token.systemAddress,
		hyperliquidToken: `${token.name}:${token.tokenId}`,
		creditDecimals: Math.min(token.weiDecimals, token.decimals),
		sender: account,
		account,
		balance,
		accountKnown,
		observedAt: new Date().toISOString(),
	};
}

/** What Hyperliquid credits: it burns what its own decimals cannot hold. */
function creditedAmount(atoms: bigint, token: LinkedToken): string {
	const extra = token.decimals - token.weiDecimals;
	return extra > 0
		? decimalAmount(atoms / 10n ** BigInt(extra), token.weiDecimals)
		: decimalAmount(atoms, token.decimals);
}

export async function confirmLinkedDeposit(
	route: LinkedRoute,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { environment, account, token } = route;
	if (token === null) {
		return confirmCoreDepositWallet(environment, account, claim);
	}
	const transaction = await readEvmTransaction(
		environment.hyperEvm,
		claim.transactionHash,
	);
	if (transaction === null) {
		return { status: "not_found" };
	}
	const sender = addressTopic(account);
	const system = addressTopic(token.systemAddress);
	// The sender of the transfer counts, not the sender of the transaction.
	const deposits = transaction.logs
		.filter(({ address, topics: [event, from, to] }) =>
			token.contract === null
				? address.toLowerCase() === token.systemAddress &&
					event === RECEIVED_TOPIC &&
					from === sender
				: address.toLowerCase() === token.contract &&
					event === TRANSFER_TOPIC &&
					from === sender &&
					to === system,
		)
		.map((log) => BigInt(log.data));
	const sent = chooseSourceDeposit(
		deposits.map((atoms) => decimalAmount(atoms, token.decimals)),
		claim,
		`deposit_address_mismatch: expected a transfer of ${token.name} from ${account} to ${token.systemAddress}, but the transaction has none`,
	);
	if (typeof sent !== "string") {
		return sent;
	}
	const atoms = deposits.find(
		(candidate) => decimalAmount(candidate, token.decimals) === sent,
	) as bigint;
	const credited = creditedAmount(atoms, token);
	return findTransferCredit(
		environment,
		account,
		transaction.time,
		(transfer) =>
			transfer.type === "spotTransfer" &&
			transfer.user === token.systemAddress &&
			transfer.token === token.name &&
			Precise.stringEq(transfer.amount, credited),
	);
}
