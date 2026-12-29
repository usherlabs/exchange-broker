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
