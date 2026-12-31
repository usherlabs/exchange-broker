import { Precise } from "ccxt";
import { z } from "zod";

/** Reads the public services behind a venue deposit, over HTTP. */

const REQUEST_TIMEOUT_MS = 10_000;
/** Public RPC endpoints refuse bursts, so a refused read is tried again. */
const RPC_RETRY_DELAYS_MS = [500, 1_000, 2_000];
const RPC_RATE_LIMITED = -32005;

export class DepositMethodUnsupportedError extends Error {
	constructor(reason: string) {
		super(`deposit_method_unsupported: ${reason}`);
		this.name = "DepositMethodUnsupportedError";
	}
}

/** One request to a source. A redirect would leave the origin. */
export function requestSource(
	url: string,
	body?: unknown,
	headers?: Record<string, string>,
): Promise<Response> {
	return fetch(url, {
		...(body === undefined
			? headers && { headers }
			: {
					method: "POST",
					headers: { "content-type": "application/json", ...headers },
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
	return checkAnswer(source, body, schema);
}

export function checkAnswer<T>(
	source: string,
	answer: unknown,
	schema: z.ZodType<T>,
): T {
	const parsed = schema.safeParse(answer);
	if (!parsed.success) {
		throw new Error(`${source} gave an unexpected answer`);
	}
	return parsed.data;
}

export type EvmChain = { name: string; rpc: string };

/**
 * Public RPC of the chains that venues take deposits on, by chain id. A chain
 * that is not here is declared in its venue's module.
 */
export const EVM_CHAINS = {
	1: { name: "Ethereum", rpc: "https://ethereum-rpc.publicnode.com" },
	56: { name: "BNB Chain", rpc: "https://bsc-dataseed.bnbchain.org" },
	137: { name: "Polygon", rpc: "https://polygon-bor-rpc.publicnode.com" },
	5042: { name: "Arc", rpc: "https://rpc.mainnet.arc.io" },
	42161: { name: "Arbitrum", rpc: "https://arb1.arbitrum.io/rpc" },
	57073: { name: "Ink", rpc: "https://rpc-gel.inkonchain.com" },
	421614: {
		name: "Arbitrum Sepolia",
		rpc: "https://sepolia-rollup.arbitrum.io/rpc",
	},
	5042002: { name: "Arc Testnet", rpc: "https://rpc.testnet.arc.io" },
	11155111: {
		name: "Sepolia",
		rpc: "https://ethereum-sepolia-rpc.publicnode.com",
	},
} as const satisfies Record<number, EvmChain>;

const RpcErrorSchema = z.object({ code: z.number(), message: z.string() });

export async function readRpc<T>(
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

const wordsSchema = z.string().regex(/^0x(?:[0-9a-fA-F]{64})+$/);

/**
 * The words that a contract's view returns. Each argument is one static value
 * in hex, without 0x.
 */
export async function readContract(
	chain: EvmChain,
	to: string,
	selector: string,
	...args: string[]
): Promise<bigint[]> {
	const data = `${selector}${args.map((arg) => arg.padStart(64, "0")).join("")}`;
	const answer = await readRpc(
		chain,
		"eth_call",
		[{ to, data }, "latest"],
		wordsSchema,
	);
	return (answer.slice(2).match(/.{64}/g) ?? []).map((word) =>
		BigInt(`0x${word}`),
	);
}

/** Transfer(address indexed from, address indexed to, uint256 amount) */
export const TRANSFER_TOPIC =
	"0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const hexSchema = z.string().regex(/^0x[0-9a-f]*$/i);

const ReceiptSchema = z
	.object({
		status: hexSchema.optional(),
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

/** A block's time in milliseconds. */
export async function readEvmBlockTime(
	chain: EvmChain,
	block: number | string,
): Promise<number> {
	const { timestamp } = await readRpc(
		chain,
		"eth_getBlockByNumber",
		[typeof block === "number" ? `0x${block.toString(16)}` : block, false],
		z.object({ timestamp: hexSchema }),
	);
	return Number(timestamp) * 1000;
}

export async function readEvmBlockNumber(chain: EvmChain): Promise<number> {
	return Number(await readRpc(chain, "eth_blockNumber", [], hexSchema));
}

const LogsSchema = z.array(
	z.object({ transactionHash: hexSchema, data: hexSchema }),
);

/**
 * A contract's events with these topics, in chain order. Some public RPCs take
 * only a limited block range at once, `maxRange`.
 */
export async function readEvmLogs(
	chain: EvmChain,
	address: string,
	topics: string[],
	fromBlock: number,
	toBlock: number,
	maxRange = Number.POSITIVE_INFINITY,
): Promise<z.infer<typeof LogsSchema>> {
	const logs: z.infer<typeof LogsSchema> = [];
	for (let from = fromBlock; from <= toBlock; from += maxRange) {
		const to = Math.min(toBlock, from + maxRange - 1);
		logs.push(
			...(await readRpc(
				chain,
				"eth_getLogs",
				[
					{
						address,
						topics,
						fromBlock: `0x${from.toString(16)}`,
						toBlock: `0x${to.toString(16)}`,
					},
				],
				LogsSchema,
			)),
		);
	}
	return logs;
}

/** A mined transaction's outcome, logs, block and block time, or null. */
export async function readEvmTransaction(
	chain: EvmChain,
	transactionHash: string,
): Promise<{
	succeeded: boolean;
	logs: EvmLog[];
	blockNumber: number;
	time: number;
} | null> {
	const receipt = await readRpc(
		chain,
		"eth_getTransactionReceipt",
		[transactionHash],
		ReceiptSchema,
	);
	if (receipt === null) {
		return null;
	}
	return {
		succeeded: receipt.status === "0x1",
		logs: receipt.logs,
		blockNumber: Number(receipt.blockNumber),
		time: await readEvmBlockTime(chain, receipt.blockNumber),
	};
}

/** An address as an indexed event argument. */
export function addressTopic(address: string): string {
	return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}
