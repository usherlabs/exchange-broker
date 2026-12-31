import type { Metadata } from "@grpc/grpc-js";
import ccxt, { type Exchange } from "ccxt";
import type { BrokerCredentials } from "../types";
import { Action, type Action as ActionType, getActionName } from "./constants";
import { findExchangeClass } from "./exchange-class";

/**
 * Accounts that act for an owner's wallet through a delegated session key.
 * The client is contained where it signs: whatever a handler passes to it, a
 * private request outside the allowed paths, or one that names another owner,
 * signer or subaccount, is refused before it is signed or sent.
 */

export type SessionKeyAccount = {
	owner: string;
	signer: string;
	subaccountId: number;
};

type Params = Record<string, unknown>;

const SESSION_KEY_EXCHANGES = new Set(["derive"]);

const SESSION_KEY_ACTIONS: ReadonlySet<ActionType> = new Set<ActionType>([
	Action.CreateOrder,
	Action.GetOrderDetails,
	Action.CancelOrder,
	Action.FetchBalances,
	Action.FetchTicker,
	Action.FetchCurrency,
	Action.FetchAccountId,
	Action.FetchFees,
	Action.FetchMarketRules,
	Action.GetPerpConfigState,
	Action.Batch,
	Action.ValidateAction,
	// Both only read; a deposit is signed by the owner's wallet, not here.
	Action.Deposit,
	Action.PrepareDeposit,
]);

const ALLOWED_PRIVATE_PATHS = new Set([
	"order",
	"cancel",
	"get_order",
	"get_open_orders",
	"get_order_history",
	"get_trade_history",
	"get_subaccount",
	"get_positions",
]);

const REDIRECT_KEYS = new Set([
	"subaccount",
	"subaccountid",
	"wallet",
	"walletaddress",
	"derivewalletaddress",
	"owner",
	"signer",
	"privatekey",
	"apikey",
	"apisecret",
	"secret",
]);

const PRIVATE_STREAMS = [
	"watchBalance",
	"watchOrders",
	"watchMyTrades",
	"watchPositions",
] as const;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PRIVATE_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;
const SUBACCOUNT = /^(?:0|[1-9][0-9]{0,14})$/;
// A 65-byte signature: a login signature stays valid until the key expires.
const SIGNATURE_PATTERN = /(?:0x)?[0-9a-fA-F]{130}/g;

const accounts = new WeakMap<Exchange, SessionKeyAccount>();

export function isSessionKeyExchange(cex: string): boolean {
	return SESSION_KEY_EXCHANGES.has(cex.trim().toLowerCase());
}

export function getSessionKeyAccount(
	exchange: Exchange | null | undefined,
): SessionKeyAccount | undefined {
	return exchange ? accounts.get(exchange) : undefined;
}

/**
 * Builds the client of one session-key account. Throws, without key material,
 * when the account is incomplete or the key is the owner's own.
 */
export function createSessionKeyExchange(
	cex: string,
	label: string,
	creds: BrokerCredentials,
): Exchange {
	const name = `${cex} account '${label}'`;
	const owner = creds.apiKey.trim();
	if (!ADDRESS.test(owner)) {
		throw new Error(
			`Invalid ${name}: API_KEY must be the owner's wallet address`,
		);
	}
	const key = creds.apiSecret.trim();
	if (!PRIVATE_KEY.test(key)) {
		throw new Error(
			`Invalid ${name}: API_SECRET must be the session private key`,
		);
	}
	const subaccount = creds.subAccountId?.trim() ?? "";
	if (!SUBACCOUNT.test(subaccount)) {
		throw new Error(
			`Invalid ${name}: SUBACCOUNTID must be the account's subaccount number`,
		);
	}
	const privateKey = `0x${key.replace(/^0x/, "")}`;
	const ExchangeClass = findExchangeClass(cex);
	if (!ExchangeClass) {
		throw new Error(`Invalid ${name}: exchange is not available`);
	}
	let signer: string;
	try {
		signer = new ExchangeClass({}).ethGetAddressFromPrivateKey(privateKey);
	} catch {
		throw new Error(
			`Invalid ${name}: API_SECRET must be the session private key`,
		);
	}
	if (signer.toLowerCase() === owner.toLowerCase()) {
		throw new Error(
			`Invalid ${name}: API_SECRET is the owner's own key; configure a session key`,
		);
	}
	try {
		// Order signing refuses a mixed-case address with a wrong checksum.
		new ExchangeClass({}).ethAbiEncode(["address"], [owner]);
	} catch {
		throw new Error(
			`Invalid ${name}: API_KEY must be the owner's wallet address, with a correct checksum`,
		);
	}
	const account: SessionKeyAccount = {
		owner,
		signer,
		subaccountId: Number(subaccount),
	};
	const exchange = new ExchangeClass({
		walletAddress: signer,
		privateKey,
		options: {
			deriveWalletAddress: owner,
			subaccount_id: account.subaccountId,
		},
	});
	containSessionKeyExchange(exchange, account, privateKey);
	accounts.set(exchange, account);
	return exchange;
}

const signedOrders = new WeakMap<Exchange, number>();

/**
 * How many order requests the account's client has signed. An order attempt
 * that fails without raising it was never sent.
 */
export function signedOrderCount(exchange: Exchange): number {
	return signedOrders.get(exchange) ?? 0;
}

/** Why a request cannot run on a session-key account, or undefined. */
export function sessionKeyRequestRefusal(
	action: ActionType,
	payload: Record<string, string> | undefined,
): string | undefined {
	if (!SESSION_KEY_ACTIONS.has(action)) {
		return `session_key_account_refused: ${getActionName(action)} is not available on a session-key account`;
	}
	if (containsRedirect(payload ?? {})) {
		return "session_key_account_redirect: The owner, signer, subaccount and credentials are fixed by the account's configuration";
	}
	return undefined;
}

/** A selector that does not name an account must not fall back to another. */
export function isExactAccountSelector(metadata: Metadata): boolean {
	const values = metadata.get("use-secondary-key");
	const last = values[values.length - 1];
	return last === undefined || /^[1-9][0-9]*$/.test(last.toString());
}

function containsRedirect(value: unknown): boolean {
	if (typeof value === "string") {
		if (!/^\s*[[{]/.test(value)) {
			return false;
		}
		try {
			return containsRedirect(JSON.parse(value));
		} catch {
			return false;
		}
	}
	if (Array.isArray(value)) {
		return value.some(containsRedirect);
	}
	if (value === null || typeof value !== "object") {
		return false;
	}
	return Object.entries(value).some(
		([key, entry]) =>
			REDIRECT_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/g, "")) ||
			containsRedirect(entry),
	);
}

type ContainedClient = {
	sign: (
		path: string,
		api?: string[],
		method?: string,
		params?: Params,
	) => unknown;
	fetch2: (...args: unknown[]) => Promise<unknown>;
	fetchBalance: (params?: Params) => Promise<unknown>;
	handleDeriveSubaccountId: (
		method: string,
		params: Params,
	) => [number, Params];
	handleDeriveWalletAddress: (
		method: string,
		params: Params,
	) => [string, Params];
	has: Record<string, unknown>;
} & Partial<
	Record<
		(typeof PRIVATE_STREAMS)[number],
		(...args: unknown[]) => Promise<unknown>
	>
>;

function redirected(field: string): Error {
	return new ccxt.PermissionDenied(
		`session_key_account_redirect: ${field} is fixed by the account's configuration`,
	);
}

function assertPinned(account: SessionKeyAccount, params: Params): void {
	const expected: Record<string, string> = {
		subaccount_id: String(account.subaccountId),
		wallet: account.owner,
		deriveWalletAddress: account.owner,
		signer: account.signer,
	};
	for (const [field, value] of Object.entries(expected)) {
		const given = params[field];
		if (
			given !== undefined &&
			String(given).toLowerCase() !== value.toLowerCase()
		) {
			throw redirected(field);
		}
	}
}

function without(params: Params, field: string): Params {
	return Object.fromEntries(
		Object.entries(params).filter(([key]) => key !== field),
	);
}

function containSessionKeyExchange(
	exchange: Exchange,
	account: SessionKeyAccount,
	privateKey: string,
): void {
	const client = exchange as unknown as ContainedClient;
	const key = new RegExp(`(?:0x)?${privateKey.slice(2)}`, "gi");
	const redact = (text: string) =>
		text.replace(key, "[redacted]").replace(SIGNATURE_PATTERN, "[redacted]");
	const redacted =
		<Args extends unknown[]>(call: (...args: Args) => Promise<unknown>) =>
		async (...args: Args) => {
			try {
				return await call(...args);
			} catch (error) {
				throw redactError(error, redact);
			}
		};

	const sign = client.sign.bind(exchange);
	client.sign = (path, api = ["public"], method = "GET", params = {}) => {
		if (api[0] !== "private") {
			return sign(path, api, method, params);
		}
		if (!ALLOWED_PRIVATE_PATHS.has(path)) {
			throw new ccxt.PermissionDenied(
				`session_key_account_refused: ${path} is not available on a session-key account`,
			);
		}
		assertPinned(account, params);
		// CCXT adds its own referral code; it is not part of the signed order.
		const request = sign(path, api, method, without(params, "referral_code"));
		if (path === "order") {
			signedOrders.set(exchange, signedOrderCount(exchange) + 1);
		}
		return request;
	};
	client.handleDeriveSubaccountId = (_method, params) => {
		assertPinned(account, params);
		return [account.subaccountId, without(params, "subaccount_id")];
	};
	client.handleDeriveWalletAddress = (_method, params) => {
		assertPinned(account, params);
		return [account.owner, without(params, "deriveWalletAddress")];
	};
	const fetchBalance = client.fetchBalance.bind(exchange);
	client.fetchBalance = async (params = {}) => {
		assertPinned(account, params);
		return fetchBalance({ subaccount_id: account.subaccountId });
	};
	client.fetch2 = redacted(client.fetch2.bind(exchange));
	for (const name of PRIVATE_STREAMS) {
		const watch = client[name];
		if (watch) {
			client[name] = redacted(watch.bind(exchange));
		}
	}
	Object.assign(client.has, {
		withdraw: false,
		transfer: false,
		fetchDeposits: false,
		fetchWithdrawals: false,
		fetchTransfers: false,
		editOrder: false,
	});
}

function redactError(
	error: unknown,
	redact: (text: string) => string,
	depth = 0,
): unknown {
	if (typeof error === "string") {
		return redact(error);
	}
	if (!(error instanceof Error)) {
		return error;
	}
	error.message = redact(error.message);
	if (error.stack) {
		error.stack = redact(error.stack);
	}
	if (error.cause !== undefined) {
		error.cause =
			depth < 4 ? redactError(error.cause, redact, depth + 1) : undefined;
	}
	return error;
}
