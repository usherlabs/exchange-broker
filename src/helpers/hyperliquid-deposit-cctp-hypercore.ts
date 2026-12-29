import { Precise } from "ccxt";
import { z } from "zod";
import {
	CCTP_MAINNET_SOURCES,
	CCTP_TESTNET_SOURCES,
	type CctpSource,
} from "./hyperliquid-deposit-cctp-chains";
import {
	findWalletCredit,
	type HyperliquidBalance,
} from "./hyperliquid-deposit-core-deposit-wallet";
import type {
	HyperliquidCredit,
	HyperliquidDepositClaim,
} from "./hyperliquid-deposit-ledger";
import {
	DepositMethodUnsupportedError,
	decimalAmount,
	type HyperliquidEnvironment,
	hyperliquidMainnet,
	readAccountKnown,
	readSourceAnswer,
	requestSource,
} from "./hyperliquid-deposit-source";

/**
 * USDC reaches HyperCore from other chains through Circle's CCTP: a burn, sent
 * to Circle's HyperCore forwarder, with the account in the hook data. Circle
 * says what was burned, for whom and at what fee.
 *
 * Forwarders: developers.circle.com/cctp/references/hypercore-contract-addresses
 */
const CIRCLE = {
	mainnet: {
		api: "https://iris-api.circle.com",
		forwarder: "0xb21d281dedb17ae5b501f6aa8256fe38c4e45757",
		sources: CCTP_MAINNET_SOURCES,
	},
	testnet: {
		api: "https://iris-api-sandbox.circle.com",
		forwarder: "0x02e39ecb8368b41bf68ff99ff351ac9864e5e2a2",
		sources: CCTP_TESTNET_SOURCES,
	},
} as const;
const DESTINATION_DOMAIN = 19;
const FINALITY_THRESHOLD = 1000;
export const USDC_DECIMALS = 6;
/** "cctp-forward", padded to 24 bytes, then hook data version 0. */
export const HOOK_HEADER = `0x${Buffer.from("cctp-forward").toString("hex").padEnd(48, "0")}00000000`;

export type CctpRoute = {
	environment: HyperliquidEnvironment;
	account: string;
	balance: HyperliquidBalance;
	network: string;
	source: CctpSource;
};

export function resolveCctpRoute(
	environment: HyperliquidEnvironment,
	account: string,
	network: string,
	balance: HyperliquidBalance = "perps",
): CctpRoute {
	const { sources } = CIRCLE[environment.name];
	const source = Object.hasOwn(sources, network) ? sources[network] : undefined;
	if (source === undefined) {
		throw new DepositMethodUnsupportedError(
			`Circle does not carry USDC to Hyperliquid ${environment.name} from ${network}; its networks are ${Object.keys(sources).join(", ")}`,
		);
	}
	return { environment, account, balance, network, source };
}

const CircleFeesSchema = z.array(
	z.object({
		finalityThreshold: z.number().int(),
		minimumFee: z.number().nonnegative(),
		forwardFee: z.object({ high: z.number().int().nonnegative() }),
	}),
);

async function readCircleFee(api: string, domain: number) {
	const fees = await readSourceAnswer(
		"Circle fee request",
		await requestSource(
			`${api}/v2/burn/USDC/fees/${domain}/${DESTINATION_DOMAIN}?forward=true&hyperCoreDeposit=true`,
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

/**
 * The deposit method, with the current fee. Clients parse it strictly. It holds
 * no address to send to: USDC sent to an address would be lost.
 */
export async function describeCctpDeposit(route: CctpRoute) {
	const { environment, source, account, balance } = route;
	const { api, forwarder } = CIRCLE[environment.name];
	const [fee, accountKnown] = await Promise.all([
		readCircleFee(api, source.domain),
		// A testnet deposit also needs the account to exist on mainnet.
		readAccountKnown(hyperliquidMainnet(environment), account),
	]);
	return {
		method: "cctp-hypercore",
		sourceChain: source.sourceChain,
		destinationDomain: DESTINATION_DOMAIN,
		token: source.token,
		tokenMessenger: source.tokenMessenger,
		forwarder,
		account,
		balance,
		minFinalityThreshold: FINALITY_THRESHOLD,
		fee,
		accountKnown,
		observedAt: new Date().toISOString(),
	};
}

const atomsSchema = z.string().regex(/^[0-9]+$/);

const CircleMessagesSchema = z.object({
	messages: z
		.array(
			z.object({
				status: z.enum(["pending_confirmations", "complete"]),
				decodedMessage: z
					.object({
						destinationDomain: z.string(),
						decodedMessageBody: z
							.object({
								/** Circle gives none for a burn on Stellar. */
								burnToken: z.string().nullish(),
								mintRecipient: z.string(),
								amount: atomsSchema,
								feeExecuted: atomsSchema.nullish(),
								hookData: z.string().nullish(),
							})
							.nullish(),
					})
					.nullish(),
			}),
		)
		.min(1),
});

type CircleMessage = z.infer<typeof CircleMessagesSchema>["messages"][number];

/** The messages of a burn, or null when Circle does not know it. */
async function readCircleMessages(
	api: string,
	domain: number,
	transactionHash: string,
): Promise<CircleMessage[] | null> {
	const response = await requestSource(
		`${api}/v2/messages/${domain}?transactionHash=${transactionHash}`,
	);
	if (response.status === 404) {
		return null;
	}
	const { messages } = await readSourceAnswer(
		"Circle message request",
		response,
		CircleMessagesSchema,
	);
	if (
		messages.some(
			(message) => message.status === "complete" && !message.decodedMessage,
		)
	) {
		throw new Error("Circle message request gave an unexpected answer");
	}
	return messages;
}

/** The account the forwarder's hook data names, if it is hook data of its. */
function hookAccount(hookData: string | null | undefined): string | undefined {
	const data = hookData?.toLowerCase();
	if (!data?.startsWith(HOOK_HEADER)) {
		return undefined;
	}
	// A length, then that many bytes: the account and, optionally, the balance.
	const body = data.slice(HOOK_HEADER.length);
	const length = body.slice(0, 8);
	const payload = body.slice(8);
	const expected =
		length === "00000014" ? 40 : length === "00000018" ? 48 : undefined;
	return payload.length === expected && /^[0-9a-f]+$/.test(payload)
		? `0x${payload.slice(0, 40)}`
		: undefined;
}

function usdc(atoms: string): string {
	return decimalAmount(atoms, USDC_DECIMALS);
}

type Burn =
	| { complete: boolean; amount: string; fee: string | null | undefined }
	| { complete: false; reason: string }
	| { mismatch: string };

/** The one burn in the transaction that the claim describes. */
function findBurn(
	messages: CircleMessage[],
	{ source, account }: CctpRoute,
	forwarder: string,
	claimedAmount: number,
): Burn {
	const bodies = messages.flatMap((message) => {
		const body = message.decodedMessage?.decodedMessageBody;
		return body
			? [{ message, body, domain: message.decodedMessage?.destinationDomain }]
			: [];
	});
	// Circle names tokens of other chains in forms of its own.
	const evm = source.sourceChain.startsWith("eip155:");
	const forwarded = bodies.filter(
		({ body, domain }) =>
			domain === String(DESTINATION_DOMAIN) &&
			body.mintRecipient.toLowerCase() === forwarder &&
			(!evm || body.burnToken?.toLowerCase() === source.token),
	);
	const forAccount = forwarded.filter(
		({ body }) => hookAccount(body.hookData) === account,
	);
	const matches = forAccount.filter(
		({ body }) => Number(usdc(body.amount)) === claimedAmount,
	);
	const [match, ...others] = matches;
	if (others.length > 0) {
		return {
			complete: false,
			reason: "More than one burn in the transaction matches",
		};
	}
	if (match) {
		return {
			complete: match.message.status === "complete",
			amount: match.body.amount,
			fee: match.body.feeExecuted,
		};
	}
	if (messages.some((message) => !message.decodedMessage)) {
		return {
			complete: false,
			reason: "Circle has not attested the transfer yet",
		};
	}
	const [other] = forAccount;
	if (other) {
		return {
			mismatch: `deposit_amount_mismatch: expected ${claimedAmount}, observed ${usdc(other.body.amount)}`,
		};
	}
	const [wrongAccount] = forwarded;
	return {
		mismatch: wrongAccount
			? `deposit_address_mismatch: expected address ${account}, observed ${hookAccount(wrongAccount.body.hookData) ?? "no account in the hook data"}`
			: `deposit_address_mismatch: expected address ${account}, but the transaction does not send USDC to the HyperCore forwarder`,
	};
}

export async function confirmCctpDeposit(
	route: CctpRoute,
	claim: HyperliquidDepositClaim,
): Promise<HyperliquidCredit> {
	const { environment, network, source, account } = route;
	// Without it, an earlier deposit of the same amount would confirm this one.
	const { since } = claim;
	if (since === undefined || !Number.isInteger(since) || since < 1e12) {
		return {
			status: "invalid_request",
			message: `ValidationError: since must be the time of the ${network} transaction in milliseconds`,
		};
	}
	const { api, forwarder } = CIRCLE[environment.name];
	const messages = await readCircleMessages(
		api,
		source.domain,
		claim.transactionHash,
	);
	if (messages === null) {
		return { status: "not_found" };
	}
	const burn = findBurn(messages, route, forwarder, claim.amount);
	if ("mismatch" in burn) {
		return { status: "mismatch", message: burn.mismatch };
	}
	if ("reason" in burn) {
		return { status: "pending", reason: burn.reason };
	}
	if (!burn.complete) {
		return {
			status: "pending",
			reason: "Circle has not attested the transfer yet",
		};
	}
	if (!burn.fee || !Precise.stringGt(burn.amount, burn.fee)) {
		throw new Error("Circle message request gave an unexpected answer");
	}
	return findWalletCredit(
		environment,
		account,
		since,
		usdc(Precise.stringSub(burn.amount, burn.fee) as string),
	);
}
