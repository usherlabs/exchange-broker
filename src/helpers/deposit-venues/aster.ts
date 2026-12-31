import ccxt, { type Exchange, Precise } from "ccxt";
import { z } from "zod";
import { configuredAddress } from "../account-address";
import {
	checkEvmClaim,
	chooseSourceDeposit,
	type DepositClaim,
	type DepositCredit,
	REPORTED_FAILED,
} from "../deposit-credit";
import {
	type Amounts,
	assertDepositAmount,
	ceilAtoms,
	contractCall,
	type DepositSteps,
	IRREVERSIBLE,
} from "../deposit-prepare";
import {
	addressTopic,
	DepositMethodUnsupportedError,
	decimalAmount,
	EVM_CHAINS,
	readContract,
	readEvmTransaction,
	readSourceAnswer,
	requestSource,
} from "../deposit-source";
import { normalizeBrokerNetworkId } from "../index";
import { defineDepositVenue } from "./venue";

/**
 * Deposits to Aster by AstherusVault.depositFor(currency, forAddress, amount,
 * broker) on Ethereum, BNB Chain and Arbitrum. Aster documents that the deposit
 * is credited to `forAddress`, and that `broker` 1000 credits the spot account
 * and any other value the futures (perps) account.
 *
 * Aster's API does not serve the vault addresses, so they are pinned below.
 * Their source is Aster's own documentation of the deposit, which also lists
 * the addresses, the native placeholder and the asset list API:
 * github.com/asterdex/api-docs, demo/aster-deposit-withdrawal.md, and
 * github.com/asterdex/aster-api-website, docs/aster-chain/endpoints.en.md.
 * The contract's source (AstherusVault) is verified on sourcify.dev behind each
 * proxy. Before a plan is given, the vault must answer NATIVE() with the
 * placeholder below, not be paused, and list the asset with the decimals of
 * Aster's asset list. The minimum is read from that list. The vault takes no
 * deposit fee; its `fees` are withdrawal fees.
 *
 * What loses funds, and is refused:
 * - A plain transfer to the vault names no balance. A token that Aster does not
 *   list, sent that way, reaches the vault and is not credited. Only the
 *   depositFor call is prepared.
 * - A wrong `broker` value credits another account. Only the two values below
 *   are used, and a request cannot give one.
 * - An asset that Aster does not list for the chosen balance. depositFor
 *   reverts for a token the vault does not list, and for one that takes a fee
 *   on transfer.
 * - A wallet that Aster may not know. Aster does not say whether a deposit for
 *   an address with no account is credited, so the account must answer a signed
 *   request first.
 * - Testnet: Aster's testnet takes no user deposits
 *   (docs.asterdexcorp.com/aster-chain/testnet).
 * - Solana and Sui have their own rails, which are not prepared here. A plain
 *   transfer on Solana is not credited.
 */

const ASSETS_URL =
	"https://www.asterdex.com/bapi/futures/v1/public/future/aster/deposit/assets";

const NETWORKS = {
	ETHEREUM: {
		chainId: 1,
		chain: EVM_CHAINS[1],
		vault: "0x604dd02d620633ae427888d41bfd15e38483736e",
	},
	BNB: {
		chainId: 56,
		chain: EVM_CHAINS[56],
		vault: "0x128463a60784c4d3f46c23af3f65ed859ba87974",
	},
	ARBITRUM: {
		chainId: 42161,
		chain: EVM_CHAINS[42161],
		vault: "0x9e36cb86a159d479ced94fa05036f235ac40e1d5",
	},
} as const;

/**
 * What a balance is called in Aster's API, and its `broker` value. For perps
 * any value but 1000 would do; 1 is what Aster's deposit script
 * (github.com/asterdex/aster-skills-hub, aster-deposit-fund) and most deposits
 * on chain use.
 */
const BALANCES = {
	perps: { accountType: "perp", broker: "1" },
	spot: { accountType: "spot", broker: "1000" },
} as const;

/** The currency of ETH and BNB: address(bytes20(keccak256("NATIVE"))). */
const NATIVE_CURRENCY = "0xfdae1ba7c826abdc4c99903c8056f82a1a04a615";
const DEPOSIT_SIGNATURE = "depositFor(address,address,uint256,uint256)";
/** Deposit(address indexed account, address indexed currency, bool, uint256 amount, uint256 broker) */
const DEPOSIT_TOPIC =
	"0x18081cde2fa64894914e1080b98cca17bb6d1acf633e57f6e26ebdb945ad830b";
/** NATIVE(), paused() and supportToken(address) */
const NATIVE = "0xa0cf0aea";
const PAUSED = "0x5c975abb";
const SUPPORT_TOKEN = "0x2a4f1621";
/**
 * POST /fapi/v3/aster/deposit-withdraw-history, documented in the files above.
 * Its records name the transaction, the chain and the spot or perps account.
 */
const HISTORY_PATH = "v3/aster/deposit-withdraw-history";
const HISTORY_TIMEOUT_MS = 10_000;
const KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;

type Balance = keyof typeof BALANCES;

export type AsterDepositRequest = {
	asset: string;
	network: keyof typeof NETWORKS;
	account: string;
	balance: Balance;
	/** Asks Aster for the account's history, signed with its API wallet key. */
	requestHistory(): Promise<Response>;
};

function isBalance(value: unknown): value is Balance {
	return value === "perps" || value === "spot";
}

/**
 * Aster answers a signed request only for a wallet that has approved the
 * signing key. The key is that of an API wallet, never the wallet's own, which
 * the broker does not hold.
 */
function historyRequester(
	broker: Exchange,
	account: string,
): AsterDepositRequest["requestHistory"] {
	const key = broker.secret?.trim() ?? "";
	if (!KEY.test(key)) {
		throw new DepositMethodUnsupportedError(
			"The Aster account's API_SECRET must be the private key of an API wallet that the account approved",
		);
	}
	const privateKey = `0x${key.replace(/^0x/, "")}`;
	const signer = new ccxt.aster({ privateKey });
	if (
		signer.ethGetAddressFromPrivateKey(privateKey).toLowerCase() === account
	) {
		throw new DepositMethodUnsupportedError(
			"The Aster account's API_SECRET is the wallet's own key; configure an API wallet key",
		);
	}
	return () => {
		// CCXT signs as `signer`, the key's address, for the wallet `user`.
		const { url, method, headers, body } = signer.sign(
			HISTORY_PATH,
			["fapiPrivate"],
			"POST",
			{ user: account },
		) as {
			url: string;
			method: string;
			headers: Record<string, string>;
			body: string;
		};
		return fetch(url, {
			method,
			headers,
			body,
			redirect: "error",
			signal: AbortSignal.timeout(HISTORY_TIMEOUT_MS),
		});
	};
}

/** The checks a deposit request must pass before anything is read. */
export function parseAsterDepositRequest(
	broker: Exchange,
	symbol: string,
	chain: string,
	params: Record<string, string> = {},
): AsterDepositRequest {
	const { balance = "perps", ...others } = params;
	if (Object.keys(others).length > 0) {
		throw new DepositMethodUnsupportedError(
			"The only parameter of an Aster deposit is balance",
		);
	}
	if (!isBalance(balance)) {
		throw new DepositMethodUnsupportedError("balance must be perps or spot");
	}
	if (broker.isSandboxModeEnabled === true) {
		throw new DepositMethodUnsupportedError(
			"Aster's testnet takes no deposits",
		);
	}
	const network = normalizeBrokerNetworkId(chain);
	if (!Object.hasOwn(NETWORKS, network)) {
		throw new DepositMethodUnsupportedError(
			`An Aster deposit is sent on ETHEREUM, BNB or ARBITRUM, not ${network}`,
		);
	}
	const account = configuredAddress(broker, "Aster");
	return {
		asset: symbol.trim(),
		network: network as keyof typeof NETWORKS,
		account,
		balance,
		requestHistory: historyRequester(broker, account),
	};
}

const AssetsSchema = z.object({
	code: z.literal("000000"),
	data: z.array(
		z.object({
			name: z.string(),
			contractAddress: z.string(),
			chainId: z.number().int(),
			decimals: z.number().int().min(0).max(36),
			depositType: z.string(),
			isNative: z.boolean(),
			minDeposit: z.union([
				z.number().nonnegative(),
				z.string().regex(/^[0-9]+(?:\.[0-9]+)?$/),
			]),
		}),
	),
});

const HistorySchema = z.array(
	z.looseObject({
		type: z.string(),
		asset: z.string(),
		amount: z.string().regex(/^-?[0-9]+(?:\.[0-9]+)?$/),
		state: z.string(),
		txHash: z.string().nullish(),
		time: z.number().int(),
		chainId: z.number().int().nullish(),
		accountType: z.string(),
	}),
);

const HISTORY_SOURCE = "Aster deposit history request";

/** Aster's entry for the asset in the chosen balance on the chosen chain. */
async function readAsset({ asset, network, balance }: AsterDepositRequest) {
	const { chainId } = NETWORKS[network];
	const query = new URLSearchParams({
		chainIds: String(chainId),
		networks: "EVM",
		accountType: BALANCES[balance].accountType,
	});
	const { data } = await readSourceAnswer(
		"Aster deposit asset request",
		await requestSource(`${ASSETS_URL}?${query}`),
		AssetsSchema,
	);
	const listed = data.filter((entry) => entry.chainId === chainId);
	const [entry, ...others] = listed.filter(
		({ name }) => name.toUpperCase() === asset.toUpperCase(),
	);
	if (entry === undefined || others.length > 0) {
		throw new DepositMethodUnsupportedError(
			`Aster does not take ${asset} into its ${balance} balance on ${network}`,
		);
	}
	if (entry.depositType !== "normal") {
		throw new DepositMethodUnsupportedError(
			`Aster takes ${entry.name} on ${network} another way than the vault deposit`,
		);
	}
	const address = entry.contractAddress.toLowerCase();
	if (
		!/^0x[0-9a-f]{40}$/.test(address) ||
		entry.isNative !== (address === NATIVE_CURRENCY)
	) {
		throw new Error("Aster deposit asset request gave an unexpected answer");
	}
	return { ...entry, contractAddress: address };
}

type Asset = Awaited<ReturnType<typeof readAsset>>;

/** Throws unless the pinned vault takes the asset as Aster's list says. */
async function assertVaultTakes(
	{ network }: AsterDepositRequest,
	{ name, contractAddress, decimals }: Asset,
): Promise<void> {
	const { chain, vault } = NETWORKS[network];
	const [native, paused, token] = await Promise.all([
		readContract(chain, vault, NATIVE),
		readContract(chain, vault, PAUSED),
		readContract(chain, vault, SUPPORT_TOKEN, contractAddress.slice(2)),
	]);
	if (native[0] !== BigInt(NATIVE_CURRENCY)) {
		throw new DepositMethodUnsupportedError(
			`The contract ${vault} is not Aster's vault`,
		);
	}
	// depositFor does not check this, but a paused vault is not in service.
	if (paused[0] !== 0n) {
		throw new DepositMethodUnsupportedError(
			`Aster's vault on ${network} is paused`,
		);
	}
	// supportToken(currency): currency, then currencyDecimals as the sixth word.
	if (token[0] !== BigInt(contractAddress) || token[5] !== BigInt(decimals)) {
		throw new DepositMethodUnsupportedError(
			`The vault ${vault} does not list ${name} as Aster's asset list says`,
		);
	}
}

/**
 * Refuses a wallet that Aster does not answer for, since a deposit for one may
 * not be credited and could not be confirmed.
 */
async function assertAccountKnown(request: AsterDepositRequest): Promise<void> {
	const response = await request.requestHistory();
	if ([400, 401, 403].includes(response.status)) {
		throw new Error(
			`deposit_account_unknown: Aster answered HTTP ${response.status} to a request signed for this wallet: it may not know the wallet, the API wallet key may not be approved, or the signature was refused. A deposit for a wallet that Aster does not know may not be credited`,
		);
	}
	await readSourceAnswer(HISTORY_SOURCE, response, HistorySchema);
}

export async function prepareAsterDeposit(
	request: AsterDepositRequest,
	{ amountAtoms }: Amounts,
): Promise<DepositSteps> {
	const { account, balance, network } = request;
	const { chainId, vault } = NETWORKS[network];
	const [asset] = await Promise.all([
		readAsset(request),
		assertAccountKnown(request),
	]);
	await assertVaultTakes(request, asset);
	const { name: symbol, decimals, contractAddress } = asset;
	const listed = ceilAtoms(
		new Precise(String(asset.minDeposit)).toString(),
		decimals,
	);
	const least = listed > 1n ? listed : 1n;
	assertDepositAmount("Aster", symbol, amountAtoms, least);
	return {
		method: "astherus-vault-deposit",
		sourceChain: `eip155:${chainId}`,
		...contractCall({
			asset: {
				address: asset.isNative ? "native" : contractAddress,
				symbol,
				decimals,
			},
			to: vault,
			amountAtoms,
			signature: DEPOSIT_SIGNATURE,
			args: [contractAddress, account, amountAtoms, BALANCES[balance].broker],
		}),
		credit: {
			account,
			balance,
			// The vault takes no deposit fee.
			estimatedAtoms: amountAtoms,
			minimumAtoms: String(least),
			estimatedFeeAtoms: "0",
			maxFeeAtoms: "0",
			nativeFeeAtoms: null,
		},
		preconditions: {
			accountKnown: true,
			senderMustMatchAccount: false,
			requiresBrokerTransfer: false,
			warnings: [
				"Deposit only by calling depositFor(). Do not send the asset to the Aster vault: a plain transfer does not choose a balance, and a token Aster does not list is lost that way.",
				IRREVERSIBLE,
			],
		},
		observedAt: new Date().toISOString(),
		confirmation: { action: "Deposit", params: { network, balance } },
	};
}

/** Aster's entry of the asset in the claimed balance, or in either one. */
async function readListedAsset(
	request: AsterDepositRequest,
	balance: Balance | undefined,
): Promise<Asset> {
	if (balance !== undefined) {
		return readAsset({ ...request, balance });
	}
	try {
		return await readAsset({ ...request, balance: "perps" });
	} catch (error) {
		if (!(error instanceof DepositMethodUnsupportedError)) throw error;
		return readAsset({ ...request, balance: "spot" });
	}
}

/**
 * Credited only when the transaction deposits the claimed amount into the
 * vault for the account and Aster's history has one successful record of that
 * transaction. The amount is the vault's event, not the record's: Aster
 * documents no precision of the recorded amount. Aster documents no paging for
 * this history; an older deposit that it no longer returns stays `not_found`.
 */
export async function confirmAsterDeposit(
	request: AsterDepositRequest,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const { account, network } = request;
	const refused = checkEvmClaim(claim, account, network);
	if (refused) {
		return refused;
	}
	const { balance } = claim.params;
	if (balance !== undefined && !isBalance(balance)) {
		return {
			status: "invalid_request",
			message: "ValidationError: params.balance must be perps or spot",
		};
	}
	const { chainId, chain, vault } = NETWORKS[network];
	const hash = claim.transactionHash.toLowerCase();
	const transaction = await readEvmTransaction(chain, hash);
	if (transaction === null) {
		return { status: "not_found" };
	}
	if (!transaction.succeeded) {
		return {
			status: "mismatch",
			message: "deposit_transaction_failed: the transaction did not succeed",
		};
	}
	const { contractAddress, decimals, name } = await readListedAsset(
		request,
		balance,
	);
	const deposits = transaction.logs.flatMap(({ address, topics, data }) => {
		const [topic, forAddress, currency] = topics;
		const [, amount, broker] = data.slice(2).match(/.{64}/g) ?? [];
		return address.toLowerCase() === vault &&
			topic === DEPOSIT_TOPIC &&
			forAddress?.toLowerCase() === addressTopic(account) &&
			currency?.toLowerCase() === addressTopic(contractAddress) &&
			amount !== undefined &&
			broker !== undefined
			? [
					{
						amount: decimalAmount(BigInt(`0x${amount}`), decimals),
						// Any broker but the spot one credits perps.
						balance: (BigInt(`0x${broker}`) === BigInt(BALANCES.spot.broker)
							? "spot"
							: "perps") as Balance,
					},
				]
			: [];
	});
	const amount = chooseSourceDeposit(
		deposits
			.filter((deposit) => balance === undefined || deposit.balance === balance)
			.map((deposit) => deposit.amount),
		claim,
		`deposit_address_mismatch: the transaction deposits no ${name} into Aster's vault for the account`,
	);
	if (typeof amount !== "string") {
		return amount;
	}
	const target = deposits.find((deposit) => deposit.amount === amount)
		?.balance as Balance;
	const history = await readSourceAnswer(
		HISTORY_SOURCE,
		await request.requestHistory(),
		HistorySchema,
	);
	const records = history.filter(
		(entry) =>
			entry.type === "DEPOSIT" &&
			entry.txHash?.toLowerCase() === hash &&
			entry.chainId === chainId &&
			entry.asset.toUpperCase() === name.toUpperCase() &&
			entry.accountType === BALANCES[target].accountType,
	);
	const [entry] = records;
	if (entry === undefined) {
		return { status: "not_found" };
	}
	// Records name no log, so several deposits of one transaction into one
	// balance cannot be told apart.
	if (
		records.length > 1 ||
		deposits.filter((deposit) => deposit.balance === target).length > 1
	) {
		return {
			status: "pending",
			reason: "More than one deposit in the transaction matches",
		};
	}
	// Not final: Aster does not say what FAILED means.
	if (entry.state === "FAILED") {
		return { status: "pending", reason: REPORTED_FAILED };
	}
	if (entry.state !== "SUCCESS") {
		return {
			status: "pending",
			reason: "Aster has not reported the deposit as successful yet",
		};
	}
	return {
		status: "credited",
		account,
		creditedAmount: amount,
		creditedAt: entry.time,
		entry,
	};
}

export const aster = defineDepositVenue(
	{
		note: "Recorded replies only; no deposit has been signed",
		methods: { "astherus-vault-deposit": { status: "built" } },
		// Not shown: a wallet that Aster does not know is refused.
		newAccountWarning: "Aster has not seen this account.",
		parse: parseAsterDepositRequest,
		prepare: prepareAsterDeposit,
		confirm: confirmAsterDeposit,
	},
	"Aster",
);
