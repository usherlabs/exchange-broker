import { type Exchange, Precise } from "ccxt";
import { z } from "zod";

/**
 * Hyperliquid has no deposit address. USDC reaches an account through Circle's
 * CCTP: a burn on Sepolia, sent to Circle's HyperCore forwarder, with the
 * account in the hook data. This module describes that method. Testnet only.
 */

export const CIRCLE_API_ORIGIN = "https://iris-api-sandbox.circle.com";
export const HYPERLIQUID_MAINNET_ORIGIN = "https://api.hyperliquid.xyz";
export const HYPERLIQUID_TESTNET_ORIGIN = "https://api.hyperliquid-testnet.xyz";

/** The network the USDC is burned on. */
export const HYPERLIQUID_DEPOSIT_NETWORK = "SEPOLIA";
export const CCTP_SOURCE_DOMAIN = 0;
export const CCTP_HYPERCORE_ROUTE = {
	method: "cctp-hypercore",
	sourceChain: "eip155:11155111",
	destinationDomain: 19,
	token: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",
	tokenMessenger: "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa",
	forwarder: "0x02e39ecb8368b41bf68ff99ff351ac9864e5e2a2",
} as const;
const FINALITY_THRESHOLD = 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const ADDRESS = /^0x[0-9a-f]{40}$/;

export class DepositMethodUnsupportedError extends Error {
	constructor(reason: string) {
		super(`deposit_method_unsupported: ${reason}`);
		this.name = "DepositMethodUnsupportedError";
	}
}

/** One request to Circle or Hyperliquid. A redirect would leave the origin. */
export function requestSource(url: string, body?: unknown): Promise<Response> {
	return fetch(url, {
		...(body !== undefined && {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		redirect: "error",
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
}

/** Reads an answer in the expected shape. Anything else is an error. */
export async function readSourceAnswer<T>(
	source: string,
	response: Response,
	schema: z.ZodType<T>,
): Promise<T> {
	if (!response.ok) {
		throw new Error(`${source} answered HTTP ${response.status}`);
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw new Error(`${source} answered with invalid JSON`);
	}
	const parsed = schema.safeParse(body);
	if (!parsed.success) {
		throw new Error(`${source} gave an unexpected answer`);
	}
	return parsed.data;
}

/** Refuses anything but Sepolia USDC on a sandbox account. */
export function assertHyperliquidDepositScope(
	broker: Exchange,
	asset: string,
	networks: unknown[],
): void {
	if (broker.isSandboxModeEnabled !== true) {
		throw new DepositMethodUnsupportedError(
			"Hyperliquid deposits are supported in sandbox mode only",
		);
	}
	if (asset.trim().toUpperCase() !== "USDC") {
		throw new DepositMethodUnsupportedError(
			"Hyperliquid deposits support USDC only",
		);
	}
	if (
		networks.some(
			(network) =>
				String(network).trim().toUpperCase() !== HYPERLIQUID_DEPOSIT_NETWORK,
		)
	) {
		throw new DepositMethodUnsupportedError(
			`Hyperliquid deposits are supported from ${HYPERLIQUID_DEPOSIT_NETWORK} only`,
		);
	}
}

/**
 * The configured account's wallet address. The key that signs for the account
 * may have another address, which is never used here.
 */
export function hyperliquidDepositAccount(broker: Exchange): string {
	const account = broker.walletAddress?.toLowerCase();
	if (account === undefined || !ADDRESS.test(account)) {
		throw new Error(
			"The Hyperliquid account's API_KEY must be its wallet address",
		);
	}
	return account;
}

export type HyperliquidDepositRoute = {
	account: string;
	balance: "perps" | "spot";
};

/** The checks a deposit method request must pass before anything is read. */
export function resolveHyperliquidDepositRoute(
	broker: Exchange,
	asset: string,
	chain: string,
	params: Record<string, string>,
): HyperliquidDepositRoute {
	assertHyperliquidDepositScope(broker, asset, [chain]);
	const { balance = "perps", ...others } = params;
	if (Object.keys(others).length > 0) {
		throw new DepositMethodUnsupportedError(
			"The only parameter of a Hyperliquid deposit is balance",
		);
	}
	if (balance !== "perps" && balance !== "spot") {
		throw new DepositMethodUnsupportedError("balance must be perps or spot");
	}
	return { account: hyperliquidDepositAccount(broker), balance };
}

const CircleFeesSchema = z.array(
	z.object({
		finalityThreshold: z.number().int(),
		minimumFee: z.number().nonnegative(),
		forwardFee: z.object({ high: z.number().int().nonnegative() }),
	}),
);

async function readCircleFee() {
	const fees = await readSourceAnswer(
		"Circle fee request",
		await requestSource(
			`${CIRCLE_API_ORIGIN}/v2/burn/USDC/fees/${CCTP_SOURCE_DOMAIN}/${CCTP_HYPERCORE_ROUTE.destinationDomain}?forward=true&hyperCoreDeposit=true`,
		),
		CircleFeesSchema,
	);
	const [fee, ...others] = fees.filter(
		(entry) => entry.finalityThreshold === FINALITY_THRESHOLD,
	);
	if (fee === undefined || others.length > 0) {
		throw new Error("Circle fee request gave an unexpected answer");
	}
	return {
		minimumBps: new Precise(String(fee.minimumFee)).toString(),
		forwardAtoms: String(fee.forwardFee.high),
	};
}

const UserRoleSchema = z.object({
	role: z.enum(["missing", "user", "agent", "vault", "subAccount"]),
});

/** Whether Hyperliquid mainnet knows the account. */
async function readAccountKnown(account: string): Promise<boolean> {
	const { role } = await readSourceAnswer(
		"Hyperliquid userRole request",
		await requestSource(`${HYPERLIQUID_MAINNET_ORIGIN}/info`, {
			type: "userRole",
			user: account,
		}),
		UserRoleSchema,
	);
	return role !== "missing";
}

/**
 * The deposit method, with the current fee. Clients parse it strictly. It holds
 * no address to send to: USDC sent to an address would be lost.
 */
export async function readHyperliquidDepositInstruction(
	route: HyperliquidDepositRoute,
) {
	const [fee, accountKnown] = await Promise.all([
		readCircleFee(),
		readAccountKnown(route.account),
	]);
	return {
		...CCTP_HYPERCORE_ROUTE,
		account: route.account,
		balance: route.balance,
		minFinalityThreshold: FINALITY_THRESHOLD,
		fee,
		accountKnown,
		observedAt: new Date().toISOString(),
	};
}
