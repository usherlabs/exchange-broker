import type { Exchange } from "ccxt";
import { setWalletAddress } from "../../../src/helpers/account-address";
import { createBroker } from "../../../src/helpers/broker";
import { json, stubSources } from "../../hyperliquid-deposit-fixtures";
import mainnet from "./mainnet.json";
import testnet from "./testnet.json";

/**
 * Public replies recorded from Orderly, Ethereum, Polygon and Arbitrum Sepolia,
 * for a public wallet. A current Orderly key and an account's history are
 * private, so those replies are written from Orderly's published API schema.
 * Tests answer from these and never open a connection.
 */

export const ACCOUNT = mainnet.account;
export const VAULT = "0x816f722424b49cf1275cc86da9840fbd5a6167e9";
export const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
export const ORDERLY_KEY = "ed25519:11111111111111111111111111111111";
/** Not the secret of any account. */
const ORDERLY_SECRET = `ed25519:${"2".repeat(44)}`;
export const BROKER_HASH = {
	mode: "0x93ad29622c7a43be4ba50a1e97ec04a11d86740d6e621d111f2e1b8ce170acae",
	woofi_pro:
		"0x6ca2f644ef7bd6d75953318c7f2580014941e753b3c6d54da56b3bf75dd14dfc",
};
export const TOKEN_HASH = {
	USDC: "0xd6aca1be9729c13d677335161321649cccae6a591554772516700f986f942eaa",
	ETH: "0xaaaebeba3810b1e6b70781f14b2d72c1cb89c0b2b320c43bb67ff79f562f5ff4",
};

const CHAINS: Record<string, "1" | "137"> = {
	"https://ethereum-rpc.publicnode.com": "1",
	"https://polygon-bor-rpc.publicnode.com": "137",
};
const TESTNET_RPC = "https://sepolia-rollup.arbitrum.io/rpc";
const SELECTORS = {
	"0x5c975abb": "paused",
	"0xd515bb03": "nativeTokenHash",
	"0xe6b40bf2": "depositFeeEnabled",
	"0xc7eeb9c2": "allowedUsdc",
	"0x313ce567": "usdcDecimals",
} as const;
const GET_DEPOSIT_FEE = "0x0074f419";

export const word = (value: bigint | string) =>
	`0x${BigInt(value).toString(16).padStart(64, "0")}`;

export type Replies = {
	key?: "unknown" | "expired" | "other";
	vaultAddress?: string;
	/** Changes to what the Vault and the token answer. */
	vault?: Partial<
		Record<(typeof SELECTORS)[keyof typeof SELECTORS], string> & {
			/** null makes the Vault revert. */
			fee: string | null;
		}
	>;
};

/** The recorded quote for the broker and token that the call names. */
function recordedFee(fees: Record<string, string>, data: string) {
	const wordAt = (index: number) =>
		`0x${data.slice(10 + 64 * index, 74 + 64 * index)}`;
	const [broker] =
		Object.entries(BROKER_HASH).find(([, hash]) => hash === wordAt(2)) ?? [];
	const [token] =
		Object.entries(TOKEN_HASH).find(([, hash]) => hash === wordAt(3)) ?? [];
	return fees[`${broker}:${token}`] ?? null;
}

/** Every public source that an Orderly deposit reads. */
export function stubOrderlySources(replies: Replies = {}) {
	return stubSources(({ url, body }) => {
		const onTestnet =
			url === TESTNET_RPC || url.startsWith("https://testnet-api.");
		const { pathname, searchParams } = new URL(url);
		if (pathname === "/v1/get_orderly_key") {
			if (replies.key === "unknown") return json(mainnet.unknownKey);
			return json({
				success: true,
				data: {
					orderly_key:
						replies.key === "other"
							? "ed25519:other"
							: searchParams.get("orderly_key"),
					expiration: replies.key === "expired" ? 1 : 4_102_444_800_000,
				},
			});
		}
		if (pathname === "/v1/public/chain_info") {
			const broker = searchParams.get("broker_id") as "mode" | "woofi_pro";
			const info = onTestnet ? testnet.chainInfo : mainnet.chainInfo[broker];
			return json({
				...info,
				data: {
					rows: info.data.rows.map((row) => ({
						...row,
						vault_address: replies.vaultAddress ?? row.vault_address,
					})),
				},
			});
		}
		if (pathname === "/v1/public/token") {
			return json(onTestnet ? testnet.token : mainnet.token);
		}
		const chain = CHAINS[url];
		if (chain === undefined && url !== TESTNET_RPC) return undefined;
		const recorded =
			chain === undefined ? testnet.vault : mainnet.vault[chain];
		const [{ data }] = body?.params as [{ data: string }];
		const selector = data.slice(0, 10);
		let result: string | null | undefined;
		if (selector === GET_DEPOSIT_FEE) {
			result =
				replies.vault?.fee !== undefined
					? replies.vault.fee
					: typeof recorded.fee === "string"
						? recorded.fee
						: recordedFee(recorded.fee, data);
			if (result === null) {
				return json({
					jsonrpc: "2.0",
					id: 1,
					error: { code: 3, message: "execution reverted" },
				});
			}
		} else {
			const name = SELECTORS[selector as keyof typeof SELECTORS];
			result = replies.vault?.[name] ?? recorded[name];
		}
		return result === undefined
			? undefined
			: json({ jsonrpc: "2.0", id: 1, result });
	});
}

export type HistoryRequest = { url: URL; headers: Record<string, string> };

/**
 * A configured account of the broker. Its signed requests are answered with the
 * history pages given, and kept.
 */
export function orderlyBroker(
	cex: "modetrade" | "woofipro",
	options: {
		pages?: Record<string, unknown>[][];
		total?: number;
		sandbox?: boolean;
	} = {},
): { broker: Exchange; requests: HistoryRequest[] } {
	const broker = createBroker(cex, {
		apiKey: ORDERLY_KEY,
		apiSecret: ORDERLY_SECRET,
	});
	if (!broker) throw new Error(`no ${cex} broker`);
	setWalletAddress(broker, `${cex} account`, ACCOUNT);
	if (options.sandbox) broker.setSandboxMode(true);
	broker.enableRateLimit = false;
	const pages = options.pages ?? [];
	const requests: HistoryRequest[] = [];
	broker.fetch = async (
		url: string,
		_method?: string,
		headers?: Record<string, string>,
	) => {
		const request = { url: new URL(url), headers: headers ?? {} };
		requests.push(request);
		const page = Number(request.url.searchParams.get("page"));
		return {
			success: true,
			data: {
				meta: { total: options.total ?? pages.flat().length },
				rows: pages[page - 1] ?? [],
			},
		};
	};
	return { broker, requests };
}

/** A deposit record of the shape Orderly publishes for asset/history. */
export function record(changes: Record<string, unknown> = {}) {
	return {
		id: "230707030600002",
		tx_id: `0x${"ab".repeat(32)}`,
		side: "DEPOSIT",
		token: "USDC",
		amount: 5,
		fee: 0,
		trans_status: "COMPLETED",
		created_time: 1_798_600_000_000,
		updated_time: 1_798_600_060_000,
		chain_id: "1",
		...changes,
	};
}
