import { type Exchange, Precise } from "ccxt";
import { z } from "zod";
import {
	checkEvmClaim,
	type DepositClaim,
	type DepositCredit,
	matchRecord,
} from "./deposit-credit";
import {
	type Amounts,
	assertDepositAmount,
	ceilAtoms,
	contractCall,
	type DepositSteps,
	IRREVERSIBLE,
} from "./deposit-prepare";
import {
	checkAnswer,
	DepositMethodUnsupportedError,
	EVM_CHAINS,
	readContract,
	readSourceAnswer,
	requestSource,
} from "./deposit-source";
import { configuredAddress } from "./deposit-venues/venue";
import { normalizeBrokerNetworkId } from "./index";

/**
 * Deposits to Lighter by ZkLighter.deposit() on Ethereum. A token transferred
 * to the contract without that call goes to Lighter's treasury.
 *
 * Contract: github.com/elliottech/lighter-contracts, AdditionalZkLighter
 * API, routes and testnet host: docs.lighter.xyz (developers)
 */

const ENVIRONMENTS = {
	// CCXT's testnet host no longer answers, so the API is read directly.
	mainnet: {
		api: "https://mainnet.zklighter.elliot.ai",
		network: "ETHEREUM",
		chainId: 1,
		chain: EVM_CHAINS[1],
	},
	testnet: {
		api: "https://api.testnet.lighter.xyz",
		network: "SEPOLIA",
		chainId: 11155111,
		chain: EVM_CHAINS[11155111],
	},
} as const;

/** The contract's own indexes: ETH, and USDC, which perps always takes. */
const NATIVE_ASSET_INDEX = 1;
const USDC_ASSET_INDEX = 3;
const ROUTE_TYPES = { perps: 0, spot: 1 } as const;
/** deposit(address _to, uint16 _assetIndex, uint8 _routeType, uint256 _amount) */
const DEPOSIT_SIGNATURE = "deposit(address,uint16,uint8,uint256)";
/** assetConfigs(uint16) and tokenToAssetIndex(address) */
const ASSET_CONFIGS = "0xcd565e08";
const TOKEN_TO_ASSET_INDEX = "0x899cfa29";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ACCOUNT_NOT_FOUND = 21100;
const HISTORY_MAX_PAGES = 50;

export type LighterDepositRequest = {
	environment: (typeof ENVIRONMENTS)[keyof typeof ENVIRONMENTS];
	account: string;
	asset: string;
	network: string;
	balance: keyof typeof ROUTE_TYPES;
};

/** The checks a deposit request must pass before anything is read. */
export function parseLighterDepositRequest(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): LighterDepositRequest {
	const asset = symbol.trim();
	const {
		balance = asset.toUpperCase() === "USDC" ? "perps" : "spot",
		...others
	} = params;
	if (Object.keys(others).length > 0) {
		throw new DepositMethodUnsupportedError(
			"The only parameter of a Lighter deposit is balance",
		);
	}
	if (balance !== "perps" && balance !== "spot") {
		throw new DepositMethodUnsupportedError("balance must be perps or spot");
	}
	const environment =
		ENVIRONMENTS[broker.isSandboxModeEnabled === true ? "testnet" : "mainnet"];
	const network = normalizeBrokerNetworkId(chain);
	if (network !== environment.network) {
		throw new DepositMethodUnsupportedError(
			`A Lighter deposit is sent on ${environment.network}, not ${network}`,
		);
	}
	const account = configuredAddress(broker, "Lighter", "L1 wallet address");
	return { environment, account, asset, network, balance };
}

const addressSchema = z
	.string()
	.regex(/^0x[0-9a-fA-F]{40}$/)
	.toLowerCase();
const amountSchema = z.string().regex(/^[0-9]+(?:\.[0-9]+)?$/);

const Layer1Schema = z.object({
	l1_providers: z.array(z.object({ chainId: z.number() })),
	contract_addresses: z.array(
		z.object({ name: z.string(), address: z.string() }),
	),
});

const AssetsSchema = z.object({
	asset_details: z.array(
		z.object({
			asset_id: z.number().int().positive(),
			symbol: z.string(),
			l1_decimals: z.number().int().min(0).max(36),
			l1_address: addressSchema,
			min_transfer_amount: amountSchema,
			margin_mode: z.string(),
		}),
	),
});

const AccountsSchema = z.object({
	code: z.literal(200),
	sub_accounts: z.array(
		z.object({
			account_type: z.number().int(),
			index: z.number().int().nonnegative(),
			l1_address: addressSchema,
		}),
	),
});

async function readApi<T>(
	{ environment }: LighterDepositRequest,
	path: string,
	schema: z.ZodType<T>,
): Promise<T> {
	const source = `Lighter ${path.split("?")[0]} request`;
	return readSourceAnswer(
		source,
		await requestSource(`${environment.api}/api/v1/${path}`),
		schema,
	);
}

/** The index of the account's master account, or null when there is none. */
async function readAccountIndex({
	environment,
	account,
}: LighterDepositRequest): Promise<number | null> {
	const source = "Lighter accountsByL1Address request";
	const response = await requestSource(
		`${environment.api}/api/v1/accountsByL1Address?l1_address=${account}`,
	);
	// An unknown account is answered with HTTP 400 and its own code.
	if (response.status === 400) {
		const body: unknown = await response.json().catch(() => null);
		checkAnswer(source, body, z.object({ code: z.literal(ACCOUNT_NOT_FOUND) }));
		return null;
	}
	const { sub_accounts } = await readSourceAnswer(
		source,
		response,
		AccountsSchema,
	);
	const master = sub_accounts.find(
		(entry) => entry.account_type === 0 && entry.l1_address === account,
	);
	if (master === undefined) {
		throw new Error(`${source} gave an unexpected answer`);
	}
	return master.index;
}

const AccountSchema = z.object({
	code: z.literal(200),
	accounts: z.tuple([
		z.object({
			assets: z.array(
				z.object({ asset_id: z.number().int(), margin_mode: z.string() }),
			),
		}),
	]),
});

/**
 * Lighter credits an asset other than USDC to perps only when the account has
 * already enabled it as margin. Otherwise it credits nothing, and the deposit
 * waits on Ethereum to be claimed.
 */
async function assertPerpsTakes(
	request: LighterDepositRequest,
	asset: Asset,
	accountIndex: number | null,
): Promise<void> {
	if (asset.asset_id === USDC_ASSET_INDEX) {
		return;
	}
	if (asset.margin_mode !== "enabled") {
		throw new DepositMethodUnsupportedError(
			`Lighter does not take ${asset.symbol} as perps margin`,
		);
	}
	const account =
		accountIndex === null
			? undefined
			: await readApi(
					request,
					`account?by=index&value=${accountIndex}`,
					AccountSchema,
				);
	const enabled = account?.accounts[0].assets.some(
		(entry) =>
			entry.asset_id === asset.asset_id && entry.margin_mode === "enabled",
	);
	if (!enabled) {
		throw new DepositMethodUnsupportedError(
			`The account has not enabled ${asset.symbol} as margin, so Lighter would not credit it to perps; deposit to spot or enable it first`,
		);
	}
}

async function readAsset(request: LighterDepositRequest) {
	const { asset_details } = await readApi(
		request,
		"assetDetails",
		AssetsSchema,
	);
	const [asset, ...others] = asset_details.filter(
		(entry) => entry.symbol.toUpperCase() === request.asset.toUpperCase(),
	);
	if (asset === undefined || others.length > 0) {
		throw new DepositMethodUnsupportedError(
			`Lighter does not list ${request.asset}; its assets are ${asset_details.map((entry) => entry.symbol).join(", ")}`,
		);
	}
	return asset;
}

type Asset = Awaited<ReturnType<typeof readAsset>>;

async function readContractAddress(
	request: LighterDepositRequest,
): Promise<string> {
	const { l1_providers, contract_addresses } = await readApi(
		request,
		"layer1BasicInfo",
		Layer1Schema,
	);
	const contract = addressSchema.safeParse(
		contract_addresses.find(({ name }) => name === "ZkLighterContract")
			?.address,
	);
	if (
		!contract.success ||
		!l1_providers.some(({ chainId }) => chainId === request.environment.chainId)
	) {
		throw new Error(
			"Lighter layer1BasicInfo request gave an unexpected answer",
		);
	}
	return contract.data;
}

/**
 * The contract's tick and minimum of the asset, in the token's atoms. Throws
 * unless the contract has registered the asset as Lighter's API says.
 */
async function readRegisteredAsset(
	request: LighterDepositRequest,
	contract: string,
	asset: Asset,
) {
	const native = asset.asset_id === NATIVE_ASSET_INDEX;
	const { chain } = request.environment;
	const [config, index] = await Promise.all([
		readContract(chain, contract, ASSET_CONFIGS, asset.asset_id.toString(16)),
		native
			? [BigInt(NATIVE_ASSET_INDEX)]
			: readContract(
					chain,
					contract,
					TOKEN_TO_ASSET_INDEX,
					asset.l1_address.slice(2),
				),
	]);
	const [token, withdrawalsEnabled, , tick, , minTicks] = config;
	if (
		native !== (asset.l1_address === ZERO_ADDRESS) ||
		token !== BigInt(asset.l1_address) ||
		index[0] !== BigInt(asset.asset_id) ||
		!tick ||
		!minTicks
	) {
		throw new Error(
			`The contract ${contract} does not have ${asset.symbol} registered as Lighter's API says`,
		);
	}
	return {
		tick,
		minimum: tick * minTicks,
		withdrawable: withdrawalsEnabled === 1n,
	};
}

export async function prepareLighterDeposit(
	request: LighterDepositRequest,
	{ amountAtoms }: Amounts,
): Promise<DepositSteps> {
	const { account, balance, network, environment } = request;
	const [asset, contract, accountIndex] = await Promise.all([
		readAsset(request),
		readContractAddress(request),
		readAccountIndex(request),
	]);
	const { asset_id, symbol, l1_decimals: decimals } = asset;
	if (balance === "perps") {
		await assertPerpsTakes(request, asset, accountIndex);
	}
	const { tick, minimum, withdrawable } = await readRegisteredAsset(
		request,
		contract,
		asset,
	);
	const listed = ceilAtoms(asset.min_transfer_amount, decimals);
	const least = listed > minimum ? listed : minimum;
	assertDepositAmount("Lighter", symbol, amountAtoms, least, tick);
	const native = asset_id === NATIVE_ASSET_INDEX;
	return {
		method: "zklighter-deposit",
		sourceChain: `eip155:${environment.chainId}`,
		...contractCall({
			asset: {
				address: native ? "native" : asset.l1_address,
				symbol,
				decimals,
			},
			to: contract,
			amountAtoms,
			signature: DEPOSIT_SIGNATURE,
			args: [account, asset_id, ROUTE_TYPES[balance], amountAtoms],
		}),
		credit: {
			account,
			balance,
			estimatedAtoms: amountAtoms,
			minimumAtoms: String(least),
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
			nativeFeeAtoms: null,
		},
		preconditions: {
			accountKnown: accountIndex !== null,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				native
					? "Deposit only by calling deposit()."
					: "Never transfer the token to the Lighter contract; it would go to Lighter's treasury. Use deposit().",
				...(balance === "perps" && asset_id !== USDC_ASSET_INDEX
					? [
							`Keep ${symbol} enabled as margin until the credit; otherwise Lighter does not credit the deposit.`,
						]
					: []),
				...(withdrawable
					? []
					: [`Lighter has not enabled withdrawals of ${symbol} on L1.`]),
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network, balance } },
	};
}

const HistorySchema = z.object({
	code: z.literal(200),
	deposits: z.array(
		z.looseObject({
			asset_id: z.number().int(),
			amount: amountSchema,
			timestamp: z.number().int(),
			status: z.enum(["failed", "pending", "completed", "claimable"]),
			l1_tx_hash: z.string(),
		}),
	),
	cursor: z.string().nullish(),
});

/** Every deposit in the account's history. */
async function readHistory(request: LighterDepositRequest, index: number) {
	const deposits: z.infer<typeof HistorySchema>["deposits"] = [];
	let cursor: string | undefined;
	for (let page = 0; page < HISTORY_MAX_PAGES; page++) {
		const query = new URLSearchParams({
			account_index: String(index),
			l1_address: request.account,
			...(cursor && { cursor }),
		});
		const answer = await readApi(
			request,
			`deposit/history?${query}`,
			HistorySchema,
		);
		deposits.push(...answer.deposits);
		if (answer.deposits.length === 0 || !answer.cursor) {
			return deposits;
		}
		cursor = answer.cursor;
	}
	// An unread entry could be a second match.
	throw new Error("Lighter deposit history could not be read to its end");
}

/** Credited only when exactly one entry of Lighter's history matches. */
export async function confirmLighterDeposit(
	request: LighterDepositRequest,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { account } = request;
	const refused = checkEvmClaim(claim, account, request.network);
	if (refused) {
		return refused;
	}
	const hash = claim.transactionHash.toLowerCase();
	const [{ asset_id }, index] = await Promise.all([
		readAsset(request),
		readAccountIndex(request),
	]);
	const entries =
		index === null
			? []
			: (await readHistory(request, index)).filter(
					(entry) =>
						entry.l1_tx_hash.toLowerCase() === hash &&
						entry.asset_id === asset_id,
				);
	// A deposit that Lighter did not take is listed as claimable and completed.
	if (
		entries.some(
			(entry) =>
				entry.status === "claimable" && Number(entry.amount) === claim.amount,
		)
	) {
		return {
			status: "pending",
			reason:
				"Lighter did not credit the deposit and lists it as claimable on Ethereum",
		};
	}
	const match = matchRecord(entries, claim, (entry) => entry.amount);
	if ("credit" in match) {
		return match.credit;
	}
	const { record: entry } = match;
	if (entry.status !== "completed") {
		return {
			status: "pending",
			reason: `Lighter reports the deposit as ${entry.status}`,
		};
	}
	return {
		status: "credited",
		account,
		creditedAmount: new Precise(entry.amount).toString(),
		creditedAt: entry.timestamp,
		entry,
	};
}
