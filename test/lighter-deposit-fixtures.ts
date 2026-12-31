import type { Exchange } from "ccxt";
import { createBroker } from "../src/helpers/broker";
import recorded from "./fixtures/lighter-deposit/mainnet.json";
import { json, stubSources } from "./hyperliquid-deposit-fixtures";

/**
 * Replies recorded from Lighter and Ethereum mainnet for one public deposit of
 * 24.535104 USDC, and from two other public accounts: one with ETH enabled as
 * margin, and one whose ETH deposit to perps Lighter did not credit. Tests
 * answer from these and never open a connection.
 */

const ACCOUNT = recorded.account;
const API = "https://mainnet.zklighter.elliot.ai/api/v1";
const RPC = "https://ethereum-rpc.publicnode.com";

export type Replies = {
	account?: "unknown";
	assetConfigs?: Record<string, string>;
	history?: Record<string, unknown>[];
	ethMargin?: boolean;
};

/** Every source that a Lighter deposit reads. */
export function stubLighterSources(replies: Replies = {}) {
	const configs: Record<string, string> = {
		...recorded.assetConfigs,
		...replies.assetConfigs,
	};
	const indexes: Record<string, string> = recorded.tokenToAssetIndex;
	return stubSources(({ url, body }) => {
		if (url === `${API}/layer1BasicInfo`) {
			return json(recorded.layer1BasicInfo);
		}
		if (url === `${API}/assetDetails`) return json(recorded.assetDetails);
		if (url === `${API}/accountsByL1Address?l1_address=${ACCOUNT}`) {
			return replies.account === "unknown"
				? json(recorded.accountNotFound, 400)
				: json(recorded.accountsByL1Address);
		}
		if (url.startsWith(`${API}/account?by=index&value=`)) {
			return json(
				replies.ethMargin
					? recorded.accountAssetsWithEthMargin
					: recorded.accountAssets,
			);
		}
		if (url.startsWith(`${API}/deposit/history?`)) {
			if (new URL(url).searchParams.has("cursor")) {
				return json(recorded.depositHistoryNextPage);
			}
			return json({
				...recorded.depositHistory,
				...(replies.history && { deposits: replies.history }),
			});
		}
		if (url === RPC) {
			const [{ data }] = body?.params as [{ data: string }];
			const argument = data.slice(10);
			return json({
				jsonrpc: "2.0",
				id: 1,
				result: data.startsWith("0xcd565e08")
					? configs[String(BigInt(`0x${argument}`))]
					: indexes[`0x${argument.slice(24)}`],
			});
		}
		return undefined;
	});
}

export function lighter(): Exchange {
	const broker = createBroker("lighter", {
		apiKey: ACCOUNT,
		apiSecret: "unused",
	});
	if (!broker) throw new Error("no lighter broker");
	return broker;
}
