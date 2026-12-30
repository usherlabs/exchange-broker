import ccxt, { type Exchange } from "ccxt";
import { z } from "zod";
import { checkAnswer, type EvmChain, readRpc } from "./deposit-source";
import { setExchangeTransport } from "./exchange-transport";

/**
 * Reads Hyperliquid through the broker's own CCXT exchange, and HyperEVM and
 * Arbitrum over their public RPC.
 */

const ENVIRONMENTS = {
	mainnet: {
		name: "mainnet",
		hyperEvm: {
			name: "HyperEVM",
			rpc: "https://rpc.hyperliquid.xyz/evm",
		},
		hyperEvmChain: "eip155:999",
	},
	testnet: {
		name: "testnet",
		hyperEvm: {
			name: "HyperEVM",
			rpc: "https://rpc.hyperliquid-testnet.xyz/evm",
		},
		hyperEvmChain: "eip155:998",
	},
} as const;

export type HyperliquidEnvironment =
	(typeof ENVIRONMENTS)[keyof typeof ENVIRONMENTS] & {
		/** The broker's exchange. Its sandbox mode selects Hyperliquid's API. */
		hyperliquid: Exchange;
	};

export function hyperliquidEnvironment(
	broker: Exchange,
): HyperliquidEnvironment {
	const { testnet, mainnet } = ENVIRONMENTS;
	return {
		...(broker.isSandboxModeEnabled === true ? testnet : mainnet),
		hyperliquid: broker,
	};
}

/**
 * Reads Hyperliquid's unsigned info endpoint. CCXT's unified methods are not
 * used: they first load the markets, for which CCXT signs and sends account
 * actions, and they turn a malformed answer into an empty one.
 */
export async function readHyperliquidInfo<T>(
	hyperliquid: Exchange,
	request: { type: string } & Record<string, unknown>,
	schema: z.ZodType<T>,
): Promise<T> {
	const source = `Hyperliquid ${request.type} request`;
	const { publicPostInfo } = hyperliquid as Exchange & {
		publicPostInfo(request: Record<string, unknown>): Promise<unknown>;
	};
	let answer: unknown;
	try {
		answer = await publicPostInfo.call(hyperliquid, request);
	} catch (error) {
		// A failed read is this action's error, not one of the venue's own.
		const reason = error instanceof Error ? error.name : "unknown error";
		throw new Error(`${source} failed: ${reason}`, { cause: error });
	}
	return checkAnswer(source, answer, schema);
}

/** Hyperliquid mainnet, read without credentials when the broker is not on it. */
export function hyperliquidMainnet(
	environment: HyperliquidEnvironment,
): Exchange {
	if (environment.name === "mainnet") {
		return environment.hyperliquid;
	}
	const mainnet = new ccxt.hyperliquid() as unknown as Exchange;
	setExchangeTransport(mainnet);
	return mainnet;
}

const UserRoleSchema = z.object({
	role: z.enum(["missing", "user", "agent", "vault", "subAccount"]),
});

/** Whether Hyperliquid knows the account. */
export async function readAccountKnown(
	hyperliquid: Exchange,
	account: string,
): Promise<boolean> {
	const { role } = await readHyperliquidInfo(
		hyperliquid,
		{ type: "userRole", user: account },
		UserRoleSchema,
	);
	return role !== "missing";
}
