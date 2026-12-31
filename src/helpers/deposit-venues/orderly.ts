import { keccak_256 } from "@noble/hashes/sha3.js";
import { type Exchange, Precise } from "ccxt";
import { z } from "zod";
import { configuredAddress } from "../account-address";
import {
	checkEvmClaim,
	type DepositClaim,
	type DepositCredit,
	matchRecord,
	REPORTED_FAILED,
} from "../deposit-credit";
import {
	type Amounts,
	assertDepositAmount,
	contractCall,
	type DepositSteps,
	IRREVERSIBLE,
} from "../deposit-prepare";
import {
	checkAnswer,
	DepositMethodUnsupportedError,
	EVM_CHAINS,
	type EvmChain,
	readContract,
	readSourceAnswer,
	requestSource,
} from "../deposit-source";
import { normalizeBrokerNetworkId } from "../index";
import { defineDepositVenue, type VenueDeposit } from "./venue";

/**
 * Deposits to an Orderly Network broker by depositTo() on the Orderly Vault.
 * Every broker uses the same contracts; the broker id picks the account.
 *
 * Contracts: github.com/OrderlyNetwork/contract-evm, src/vaultSide/Vault.sol
 * Addresses: orderly.network/docs/build-on-omnichain/addresses
 * API: orderly.network/docs/orderly.openapi.json
 * In December 2026 the deposit code of each mainnet Vault matched its verified
 * source (sourcify.dev), directly or by identical bytecode.
 *
 * The account is keccak256(abi.encode(wallet, keccak256(brokerId))). The Vault
 * checks it against the receiver, and Orderly opens it on the first deposit.
 *
 * What loses funds, and how it is refused:
 * - A token sent to the Vault by a plain transfer is not credited. The only
 *   plan is a call of depositTo().
 * - Another broker id, or a mistyped wallet address, credits another account.
 *   The configured Orderly key must be registered to the computed account.
 * - Orderly's ledger keeps fewer decimals than some tokens have and drops the
 *   rest (LedgerCrossChainManager.convertDecimal: github.com/OrderlyNetwork/
 *   evm-cross-chain). The amount must be exact in ledger decimals.
 * - Orderly's other way in, a transfer to a receiver address of the account,
 *   permanently loses an amount below its minimum, a wrong token or a wrong
 *   chain (docs: user-flows/deposit-by-transfer). It is not offered.
 *
 * Limits:
 * - Only EVM chains; Orderly's Solana vault is not offered.
 * - The Vault has no minimum beyond a non-zero amount, so the smallest amount
 *   is one unit of ledger precision.
 * - The Vault caps its holding of some tokens. The cap is not read; a deposit
 *   over it reverts and moves nothing.
 * - The fee of the cross-chain message follows gas prices. A call that carries
 *   less than the fee reverts; LayerZero refunds what it carries above it.
 */

/** One Vault on every mainnet; the testnets have their own. */
const MAINNET_VAULT = "0x816f722424b49cf1275cc86da9840fbd5a6167e9";

function mainnet(chainId: number, chain: EvmChain) {
	return { chainId, chain, vault: MAINNET_VAULT };
}

const MAINNET = {
	ETHEREUM: mainnet(1, EVM_CHAINS[1]),
	OPTIMISM: mainnet(10, {
		name: "Optimism",
		rpc: "https://mainnet.optimism.io",
	}),
	BNB: mainnet(56, EVM_CHAINS[56]),
	POLYGON: mainnet(137, EVM_CHAINS[137]),
	SONIC: mainnet(146, { name: "Sonic", rpc: "https://rpc.soniclabs.com" }),
	XLAYER: mainnet(196, { name: "X Layer", rpc: "https://rpc.xlayer.tech" }),
	SEI: mainnet(1329, { name: "Sei", rpc: "https://evm-rpc.sei-apis.com" }),
	ROBINHOOD: mainnet(4663, {
		name: "Robinhood Chain",
		rpc: "https://rpc.mainnet.chain.robinhood.com",
	}),
	MANTLE: mainnet(5000, { name: "Mantle", rpc: "https://rpc.mantle.xyz" }),
	BASE: mainnet(8453, { name: "Base", rpc: "https://mainnet.base.org" }),
	ADI: mainnet(36900, { name: "ADI", rpc: "https://rpc.adifoundation.ai" }),
	ARBITRUM: mainnet(42161, EVM_CHAINS[42161]),
	AVALANCHE: mainnet(43114, {
		name: "Avalanche",
		rpc: "https://api.avax.network/ext/bc/C/rpc",
	}),
	BERACHAIN: mainnet(80094, {
		name: "Berachain",
		rpc: "https://rpc.berachain.com",
	}),
};

export type OrderlyMainnet = keyof typeof MAINNET;

const TESTNET = {
	SEPOLIA: {
		chainId: 11155111,
		chain: EVM_CHAINS[11155111],
		vault: "0x0eac556c0c2321ba25b9dc01e4e3c95ad5cdcd2f",
	},
	ARBITRUM_SEPOLIA: {
		chainId: 421614,
		chain: EVM_CHAINS[421614],
		vault: "0x0eac556c0c2321ba25b9dc01e4e3c95ad5cdcd2f",
	},
	OPTIMISM_SEPOLIA: {
		chainId: 11155420,
		chain: { name: "OP Sepolia", rpc: "https://sepolia.optimism.io" },
		vault: "0xeff2896077b6ff95379efa89ff903598190805ec",
	},
	BASE_SEPOLIA: {
		chainId: 84532,
		chain: { name: "Base Sepolia", rpc: "https://sepolia.base.org" },
		vault: "0xdc7348975ae9334dbdcb944dda9163ba8406a0ec",
	},
};

const API = {
	mainnet: "https://api.orderly.org",
	testnet: "https://testnet-api.orderly.org",
};

const DEPOSIT_SIGNATURE =
	"depositTo(address,(bytes32,bytes32,bytes32,uint128))";
const HISTORY_PAGE_SIZE = 100;
/** The history allows 10 requests a minute. */
const HISTORY_MAX_PAGES = 10;
/** A record is made after its transaction; the margin covers clock skew. */
const HISTORY_SINCE_MARGIN_MS = 60 * 60 * 1000;

function keccakHex(data: Uint8Array): string {
	return Buffer.from(keccak_256(data)).toString("hex");
}

function hashText(text: string): string {
	return keccakHex(new TextEncoder().encode(text));
}

function selector(signature: string): string {
	return `0x${hashText(signature).slice(0, 8)}`;
}

/** The Orderly account of a wallet at a broker. */
export function orderlyAccountId(wallet: string, brokerId: string): string {
	const encoded = `${wallet.slice(2).padStart(64, "0")}${hashText(brokerId)}`;
	return `0x${keccakHex(Buffer.from(encoded, "hex"))}`;
}

type OrderlyEntry = {
	/** The venue's name in messages. */
	label: string;
	brokerId: string;
	/** The broker's mainnets. Every broker has the same testnets. */
	networks: readonly OrderlyMainnet[];
};

type OrderlyDepositRequest = {
	entry: OrderlyEntry;
	broker: Exchange;
	account: string;
	accountId: string;
	orderlyKey: string;
	api: string;
	source: (typeof MAINNET)[OrderlyMainnet];
	asset: string;
	network: string;
};

function parseRequest(
	entry: OrderlyEntry,
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): OrderlyDepositRequest {
	const { label, brokerId } = entry;
	if (Object.keys(params).length > 0) {
		throw new DepositMethodUnsupportedError(
			`A ${label} deposit takes no parameter; only the Vault deposit is offered`,
		);
	}
	const testnet = broker.isSandboxModeEnabled === true;
	const chains: Record<string, (typeof MAINNET)[OrderlyMainnet]> = testnet
		? TESTNET
		: Object.fromEntries(
				entry.networks.map((network) => [network, MAINNET[network]]),
			);
	const network = normalizeBrokerNetworkId(chain);
	const source = chains[network];
	if (source === undefined) {
		throw new DepositMethodUnsupportedError(
			`A ${label} deposit is sent on ${Object.keys(chains).join(", ")}, not ${network}`,
		);
	}
	const account = configuredAddress(broker, label);
	if (!broker.apiKey) {
		throw new DepositMethodUnsupportedError(
			`The ${label} account has no API_KEY`,
		);
	}
	return {
		entry,
		broker,
		account,
		accountId: orderlyAccountId(account, brokerId),
		orderlyKey: broker.apiKey.startsWith("ed25519:")
			? broker.apiKey
			: `ed25519:${broker.apiKey}`,
		api: testnet ? API.testnet : API.mainnet,
		source,
		asset: symbol.trim().toUpperCase(),
		network,
	};
}

/** The lists also name Solana, so an address is checked once a row is picked. */
const addressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const chainIdSchema = z.string();
const decimalsSchema = z.number().int().min(0).max(36);

const ChainInfoSchema = z.object({
	success: z.literal(true),
	data: z.object({
		rows: z.array(
			z.object({ chain_id: chainIdSchema, vault_address: z.string() }),
		),
	}),
});

const TokensSchema = z.object({
	success: z.literal(true),
	data: z.object({
		rows: z.array(
			z.object({
				token: z.string(),
				decimals: decimalsSchema,
				chain_details: z.array(
					z.object({
						chain_id: chainIdSchema,
						/** Empty for the chain's coin. */
						contract_address: z.string(),
						decimals: decimalsSchema,
					}),
				),
			}),
		),
	}),
});

const OrderlyKeySchema = z.union([
	z.object({
		success: z.literal(true),
		data: z.object({ orderly_key: z.string(), expiration: z.number() }),
	}),
	z.object({ success: z.literal(false), message: z.string() }),
]);

async function readApi<T>(
	{ api }: OrderlyDepositRequest,
	path: string,
	schema: z.ZodType<T>,
): Promise<T> {
	const source = `Orderly ${path.split("?")[0]} request`;
	return readSourceAnswer(
		source,
		await requestSource(`${api}/v1/${path}`),
		schema,
	);
}

/**
 * Proves that the configured wallet and Orderly key are one account of this
 * broker, so that the deposit is credited where it can be confirmed.
 */
async function assertOwnAccount(request: OrderlyDepositRequest): Promise<void> {
	const { entry, account, accountId, orderlyKey } = request;
	const query = new URLSearchParams({
		account_id: accountId,
		orderly_key: orderlyKey,
	});
	const answer = await readApi(
		request,
		`get_orderly_key?${query}`,
		OrderlyKeySchema,
	);
	if (
		!answer.success ||
		answer.data.orderly_key !== orderlyKey ||
		answer.data.expiration <= Date.now()
	) {
		throw new Error(
			`deposit_account_unknown: The API_KEY is not a current Orderly key of the ${entry.label} account of ${account}; register the account and its key, and check WALLET_ADDRESS`,
		);
	}
}

/** The asset on the source chain, checked against the Vault's address book. */
async function readAsset(request: OrderlyDepositRequest) {
	const { entry, asset, source, network } = request;
	const [chains, tokens] = await Promise.all([
		readApi(
			request,
			`public/chain_info?broker_id=${entry.brokerId}`,
			ChainInfoSchema,
		),
		readApi(request, "public/token", TokensSchema),
	]);
	const chainId = String(source.chainId);
	const listed = chains.data.rows.find((row) => row.chain_id === chainId);
	if (listed === undefined) {
		throw new DepositMethodUnsupportedError(
			`Orderly does not list ${network} for ${entry.label}`,
		);
	}
	if (listed.vault_address.toLowerCase() !== source.vault) {
		throw new DepositMethodUnsupportedError(
			`Orderly's API names another vault on ${network} than ${source.vault}`,
		);
	}
	const onChain = tokens.data.rows.flatMap((token) =>
		token.chain_details
			.filter((details) => details.chain_id === chainId)
			.map((details) => ({
				symbol: token.token,
				ledgerDecimals: token.decimals,
				address: details.contract_address,
				decimals: details.decimals,
			})),
	);
	const [found, ...others] = onChain.filter(
		(token) => token.symbol.toUpperCase() === asset,
	);
	if (found === undefined || others.length > 0) {
		throw new DepositMethodUnsupportedError(
			`Orderly does not take ${asset} on ${network}`,
		);
	}
	if (found.address !== "" && !addressSchema.safeParse(found.address).success) {
		throw new DepositMethodUnsupportedError(
			`Orderly names no token contract for ${asset} on ${network}`,
		);
	}
	return { ...found, address: found.address.toLowerCase() };
}

type Asset = Awaited<ReturnType<typeof readAsset>>;

/**
 * Checks the asset against the contracts and reads the fee of the cross-chain
 * message, in the chain's coin, or null when the Vault takes none.
 */
async function readVault(
	{ source, account, accountId, entry }: OrderlyDepositRequest,
	{ symbol, address, decimals }: Asset,
	amountAtoms: string,
): Promise<bigint | null> {
	const { chain, vault } = source;
	const tokenHash = hashText(symbol);
	const native = address === "";
	const [[paused], [nativeHash], [feeEnabled], [fee]] = await Promise.all([
		readContract(chain, vault, selector("paused()")),
		readContract(chain, vault, selector("nativeTokenHash()")),
		readContract(chain, vault, selector("depositFeeEnabled()")),
		// The Vault refuses here a broker or token that it does not take.
		readContract(
			chain,
			vault,
			selector("getDepositFee(address,(bytes32,bytes32,bytes32,uint128))"),
			account.slice(2),
			accountId.slice(2),
			hashText(entry.brokerId),
			tokenHash,
			BigInt(amountAtoms).toString(16),
		),
	]);
	// The quote above does not check this, and a deposit would revert.
	if (paused) {
		throw new DepositMethodUnsupportedError(`The vault ${vault} is paused`);
	}
	let agrees = native === (nativeHash === BigInt(`0x${tokenHash}`));
	if (native) {
		agrees &&= decimals === 18;
	} else if (agrees) {
		const [[allowed], [tokenDecimals]] = await Promise.all([
			readContract(
				chain,
				vault,
				selector("getAllowedToken(bytes32)"),
				tokenHash,
			),
			readContract(chain, address, selector("decimals()")),
		]);
		agrees = allowed === BigInt(address) && tokenDecimals === BigInt(decimals);
	}
	if (!agrees) {
		throw new DepositMethodUnsupportedError(
			`The vault ${vault} does not have ${symbol} registered as Orderly's API says`,
		);
	}
	if (!feeEnabled) {
		return null;
	}
	if (!fee) {
		throw new DepositMethodUnsupportedError(
			`The vault ${vault} quotes no deposit fee`,
		);
	}
	return fee;
}

async function prepare(
	request: OrderlyDepositRequest,
	{ amountAtoms }: Amounts,
): Promise<DepositSteps> {
	const { entry, account, accountId, source, network } = request;
	const [asset] = await Promise.all([
		readAsset(request),
		assertOwnAccount(request),
	]);
	const { symbol, address, decimals, ledgerDecimals } = asset;
	// The smallest amount the ledger keeps. Orderly states no other minimum.
	const tick = 10n ** BigInt(Math.max(0, decimals - ledgerDecimals));
	assertDepositAmount(entry.label, symbol, amountAtoms, tick, tick);
	const fee = await readVault(request, asset, amountAtoms);
	const native = address === "";
	return {
		method: "orderly-vault",
		sourceChain: `eip155:${source.chainId}`,
		...contractCall({
			asset: { address: native ? "native" : address, symbol, decimals },
			to: source.vault,
			amountAtoms,
			signature: DEPOSIT_SIGNATURE,
			args: [
				account,
				[
					accountId,
					`0x${hashText(entry.brokerId)}`,
					`0x${hashText(symbol)}`,
					amountAtoms,
				],
			],
			nativeFeeAtoms: fee === null ? null : String(fee),
		}),
		credit: {
			account,
			balance: null,
			estimatedAtoms: amountAtoms,
			minimumAtoms: String(tick),
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
			nativeFeeAtoms: fee === null ? null : String(fee),
		},
		preconditions: {
			// assertOwnAccount refuses an account that Orderly does not know.
			accountKnown: true,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				native
					? "Deposit only by calling depositTo()."
					: "Never transfer the token to the Orderly Vault; a plain transfer is not credited. Use depositTo().",
				...(fee === null
					? []
					: [
							"The native fee pays the cross-chain message and follows gas prices. If the call reverts, prepare again.",
						]),
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network } },
	};
}

const HistorySchema = z.object({
	success: z.literal(true),
	data: z.object({
		meta: z.object({ total: z.number().int().nonnegative() }),
		rows: z.array(
			z.looseObject({
				tx_id: z.string(),
				side: z.string(),
				token: z.string(),
				amount: z.number(),
				trans_status: z.string(),
				chain_id: z.union([z.string(), z.number()]),
				updated_time: z.number().int(),
			}),
		),
	}),
});

/**
 * The account's deposits of the asset. It is read through ccxt's signed
 * request: woofipro's fetchDeposits sends and parses another venue's fields.
 */
async function readHistory(
	{ broker, accountId, asset }: OrderlyDepositRequest,
	since: number | undefined,
) {
	const account = broker as Exchange & {
		accountId?: string;
		v1PrivateGetAssetHistory(params: object): Promise<unknown>;
	};
	// ccxt signs for an account id, which follows from the wallet address.
	account.accountId = accountId;
	const rows: z.infer<typeof HistorySchema>["data"]["rows"] = [];
	for (let page = 1; page <= HISTORY_MAX_PAGES; page++) {
		const { data } = checkAnswer(
			"Orderly asset/history request",
			await account.v1PrivateGetAssetHistory({
				side: "DEPOSIT",
				token: asset,
				page,
				size: HISTORY_PAGE_SIZE,
				...(since !== undefined && {
					start_t: since - HISTORY_SINCE_MARGIN_MS,
				}),
			}),
			HistorySchema,
		);
		rows.push(...data.rows);
		if (data.rows.length === 0 || rows.length >= data.meta.total) {
			return rows;
		}
	}
	// An unread record could be a second match.
	throw new Error("Orderly deposit history could not be read to its end");
}

/** Credited only when exactly one record of the account's history matches. */
async function confirm(
	request: OrderlyDepositRequest,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { account, asset, network, source } = request;
	const refused = checkEvmClaim(claim, account, network);
	if (refused) {
		return refused;
	}
	const hash = claim.transactionHash.toLowerCase();
	const records = (await readHistory(request, claim.since)).filter(
		(record) =>
			record.tx_id.toLowerCase() === hash &&
			record.side === "DEPOSIT" &&
			record.token.toUpperCase() === asset &&
			Number(record.chain_id) === source.chainId,
	);
	const match = matchRecord(records, claim, (record) => String(record.amount));
	if ("credit" in match) {
		return match.credit;
	}
	const { record } = match;
	// Not final: Orderly does not say what FAILED means.
	if (record.trans_status === "FAILED") {
		return { status: "pending", reason: REPORTED_FAILED };
	}
	if (record.trans_status !== "COMPLETED") {
		return {
			status: "pending",
			reason: "Orderly has not completed the deposit yet",
		};
	}
	return {
		status: "credited",
		account,
		creditedAmount: new Precise(String(record.amount)).toString(),
		creditedAt: record.updated_time,
		entry: record,
	};
}

export function orderlyDepositVenue(entry: OrderlyEntry): VenueDeposit {
	return defineDepositVenue<OrderlyDepositRequest>(
		{
			note: "Live reads and call simulation only; no deposit has been signed",
			methods: { "orderly-vault": { status: "built" } },
			// Never added: a plan is made only for an account that Orderly knows.
			newAccountWarning: "Orderly does not know this account.",
			parse: (broker, symbol, chain, params) =>
				parseRequest(entry, broker, symbol, chain, params),
			prepare,
			confirm,
		},
		entry.label,
	);
}
