import { type Exchange, Precise } from "ccxt";
import { z } from "zod";

/** The one reader of every service behind a Hyperliquid deposit. */

const REQUEST_TIMEOUT_MS = 10_000;
/** Public RPC endpoints refuse bursts, so a refused read is tried again. */
const RPC_RETRY_DELAYS_MS = [500, 1_000, 2_000];
const RPC_RATE_LIMITED = -32005;

export const HYPERLIQUID_MAINNET_API = "https://api.hyperliquid.xyz";

const ENVIRONMENTS = {
	mainnet: {
		name: "mainnet",
		hyperliquidApi: HYPERLIQUID_MAINNET_API,
		hyperEvm: {
			name: "HyperEVM",
			rpc: "https://rpc.hyperliquid.xyz/evm",
		},
		hyperEvmChain: "eip155:999",
	},
	testnet: {
		name: "testnet",
		hyperliquidApi: "https://api.hyperliquid-testnet.xyz",
		hyperEvm: {
			name: "HyperEVM",
			rpc: "https://rpc.hyperliquid-testnet.xyz/evm",
		},
		hyperEvmChain: "eip155:998",
	},
} as const;

export type HyperliquidEnvironment =
	(typeof ENVIRONMENTS)[keyof typeof ENVIRONMENTS];

export function hyperliquidEnvironment(
	broker: Exchange,
): HyperliquidEnvironment {
	return broker.isSandboxModeEnabled === true
		? ENVIRONMENTS.testnet
		: ENVIRONMENTS.mainnet;
}

export class DepositMethodUnsupportedError extends Error {
	constructor(reason: string) {
		super(`deposit_method_unsupported: ${reason}`);
		this.name = "DepositMethodUnsupportedError";
	}
}

/** One request to a source. A redirect would leave the origin. */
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

export async function readHyperliquidInfo<T>(
	api: string,
	request: { type: string } & Record<string, unknown>,
	schema: z.ZodType<T>,
): Promise<T> {
	return readSourceAnswer(
		`Hyperliquid ${request.type} request`,
		await requestSource(`${api}/info`, request),
		schema,
	);
}

const UserRoleSchema = z.object({
	role: z.enum(["missing", "user", "agent", "vault", "subAccount"]),
});

/** Whether Hyperliquid knows the account. */
export async function readAccountKnown(
	api: string,
	account: string,
): Promise<boolean> {
	const { role } = await readHyperliquidInfo(
		api,
		{ type: "userRole", user: account },
		UserRoleSchema,
	);
	return role !== "missing";
}

/** Transfer(address indexed from, address indexed to, uint256 amount) */
export const TRANSFER_TOPIC =
	"0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export type EvmChain = { name: string; rpc: string };

const RpcErrorSchema = z.object({ code: z.number(), message: z.string() });

async function readRpc<T>(
	{ name, rpc }: EvmChain,
	method: string,
	params: unknown[],
	result: z.ZodType<T>,
): Promise<T> {
	const source = `${name} ${method} request`;
	const schema = z.union([
		z.object({ error: RpcErrorSchema }),
		z.object({ result }),
	]);
	for (let attempt = 0; ; attempt++) {
		const response = await requestSource(rpc, {
			jsonrpc: "2.0",
			id: 1,
			method,
			params,
		});
		const answer =
			response.status === 429
				? { error: { code: RPC_RATE_LIMITED, message: "rate limited" } }
				: await readSourceAnswer(source, response, schema);
		if ("result" in answer) {
			return answer.result as T;
		}
		const delay = RPC_RETRY_DELAYS_MS[attempt];
		if (answer.error.code !== RPC_RATE_LIMITED || delay === undefined) {
			throw new Error(`${source} failed: ${answer.error.message}`);
		}
		await new Promise((resolve) => setTimeout(resolve, delay));
	}
}

const hexSchema = z.string().regex(/^0x[0-9a-f]*$/i);

const ReceiptSchema = z
	.object({
		blockNumber: hexSchema,
		logs: z.array(
			z.object({
				address: hexSchema,
				topics: z.array(hexSchema),
				data: hexSchema,
			}),
		),
	})
	.nullable();

export type EvmLog = NonNullable<z.infer<typeof ReceiptSchema>>["logs"][number];

/** A transaction's logs and block time, or null when it is unknown. */
export async function readEvmTransaction(
	chain: EvmChain,
	transactionHash: string,
): Promise<{ logs: EvmLog[]; time: number } | null> {
	const receipt = await readRpc(
		chain,
		"eth_getTransactionReceipt",
		[transactionHash],
		ReceiptSchema,
	);
	if (receipt === null) {
		return null;
	}
	const { timestamp } = await readRpc(
		chain,
		"eth_getBlockByNumber",
		[receipt.blockNumber, false],
		z.object({ timestamp: hexSchema }),
	);
	return { logs: receipt.logs, time: Number(timestamp) * 1000 };
}

/** An address as an indexed event argument. */
export function addressTopic(address: string): string {
	return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}

/** An integer number of atoms as a decimal amount. */
export function decimalAmount(
	atoms: string | bigint,
	decimals: number,
): string {
	const amount = new Precise(String(atoms));
	amount.decimals += decimals;
	amount.reduce();
	return amount.toString();
}
