import { Precise } from "ccxt";
import {
	chooseSourceDeposit,
	type DepositClaim,
	type DepositCredit,
} from "./deposit-credit";
import {
	addressTopic,
	decimalAmount,
	type EvmLog,
	readEvmTransaction,
	TRANSFER_TOPIC,
} from "./deposit-source";
import { findTransferCredit } from "./hyperliquid-deposit-ledger";
import {
	type HyperliquidEnvironment,
	readAccountKnown,
} from "./hyperliquid-deposit-source";

/**
 * USDC on HyperEVM reaches HyperCore through Circle's CoreDepositWallet. The
 * holder approves the wallet and calls deposit(amount, destinationDex). USDC
 * sent to the wallet, or to USDC's system address, is lost.
 *
 * Wallets: developers.circle.com/cctp/references/hypercore-contract-addresses
 * USDC: developers.circle.com/stablecoins/usdc-contract-addresses
 * Behaviour: github.com/circlefin/hyperevm-circle-contracts, CoreDepositWallet
 */
export const CORE_DEPOSIT_WALLETS = {
	mainnet: {
		wallet: "0x6b9e773128f453f5c2c60935ee2de2cbc5390a24",
		token: "0xb88339cb7199b77e23db6e890353e22632ba630f",
	},
	testnet: {
		wallet: "0x0b80659a4076e9e93c7dbe0f10675a16a3e5c206",
		token: "0x2b3370ee501b4a559b57d449569354196457d8ab",
	},
} as const;
const USDC_SYSTEM_ADDRESS = "0x2000000000000000000000000000000000000000";
const USDC_DECIMALS = 6;
const USDC_WEI_DECIMALS = 8;
export const DESTINATION_DEX = { perps: 0, spot: 4294967295 } as const;
/** SendAsset(address indexed coreRecipient, uint64 coreAmount, uint32 dex) */
const SEND_ASSET_TOPIC =
	"0xf5e9b71b7a0ec5f112c549671463ab7b4f788764e329c97a9605296866a4a99d";

export type HyperliquidBalance = keyof typeof DESTINATION_DEX;

export async function describeCoreDepositWallet(
	environment: HyperliquidEnvironment,
	account: string,
	balance: HyperliquidBalance,
) {
	const { token, wallet } = CORE_DEPOSIT_WALLETS[environment.name];
	const accountKnown = await readAccountKnown(environment.hyperliquid, account);
	return {
		method: "core-deposit-wallet",
		sourceChain: environment.hyperEvmChain,
		token,
		decimals: USDC_DECIMALS,
		depositWallet: wallet,
		destinationDex: DESTINATION_DEX[balance],
		account,
		balance,
		accountKnown,
		observedAt: new Date().toISOString(),
	};
}

/**
 * The credit of USDC that the wallet deposited. The wallet sends it to the
 * perps balance itself; a spot deposit comes from USDC's system address.
 */
export function findWalletCredit(
	environment: HyperliquidEnvironment,
	account: string,
	since: number,
	amount: string,
): Promise<DepositCredit> {
	const { wallet } = CORE_DEPOSIT_WALLETS[environment.name];
	return findTransferCredit(
		environment,
		account,
		since,
		(transfer) =>
			transfer.token === "USDC" &&
			((transfer.type === "send" && transfer.user === wallet) ||
				(transfer.type === "spotTransfer" &&
					transfer.user === USDC_SYSTEM_ADDRESS)) &&
			Precise.stringEq(transfer.amount, amount),
	);
}

/** The amount that a log of the wallet credits to the account, if any. */
function walletDeposit(log: EvmLog, wallet: string, account: string): string[] {
	const [event, party, to] = log.topics;
	if (log.address.toLowerCase() !== wallet || party !== addressTopic(account)) {
		return [];
	}
	const atoms = BigInt(log.data.slice(0, 66));
	if (event === SEND_ASSET_TOPIC) {
		return [decimalAmount(atoms, USDC_WEI_DECIMALS)];
	}
	return event === TRANSFER_TOPIC && to === addressTopic(USDC_SYSTEM_ADDRESS)
		? [decimalAmount(atoms, USDC_DECIMALS)]
		: [];
}

export async function confirmCoreDepositWallet(
	environment: HyperliquidEnvironment,
	account: string,
	claim: DepositClaim,
): Promise<DepositCredit> {
	const transaction = await readEvmTransaction(
		environment.hyperEvm,
		claim.transactionHash,
	);
	if (transaction === null) {
		return { status: "not_found" };
	}
	const { wallet } = CORE_DEPOSIT_WALLETS[environment.name];
	const deposits = transaction.logs.flatMap((log) =>
		walletDeposit(log, wallet, account),
	);
	const amount = chooseSourceDeposit(
		deposits,
		claim,
		`deposit_address_mismatch: expected address ${account}, but the transaction makes no deposit for it through the CoreDepositWallet`,
	);
	return typeof amount === "string"
		? findWalletCredit(environment, account, transaction.time, amount)
		: amount;
}
