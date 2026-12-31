# Exchange Broker

A gRPC service that gives one interface to the exchanges [CCXT](https://github.com/ccxt/ccxt) supports, for accounts the broker's operator owns. Exchanges that accept an API key and exchanges that accept a delegated trading key use the same interface. Built with TypeScript, Bun, and designed for reliable trading operations with policy enforcement, and real-time streaming.

## 🚀 Features

- **Multi-Exchange Support**: Unified API to any exchange supported by [CCXT](https://github.com/ccxt/ccxt) (100+ exchanges)
- **gRPC Interface**: High-performance RPC communication with type safety
- **Real-time Streaming**: Live orderbook, trades, ticker, OHLCV, balance, and order updates
- **Policy Enforcement**: Configurable trading and withdrawal limits with real-time policy updates
- **IP Authentication**: Security through IP whitelisting
- **Secondary Broker Support**: Multiple API keys per exchange for load balancing and redundancy
- **Real-time Policy Updates**: Hot-reload policy changes without server restart
- **Type Safety**: Full TypeScript support with generated protobuf types
- **Comprehensive Logging**: Built-in logging with tslog
- **CLI Support**: Command-line interface for easy management
- **Deposit Address Management**: Fetch deposit addresses for supported networks
- **Deposit Preparation**: Turn a deposit that needs more than a transfer to an address into one plan of EVM steps for a wallet
- **Advanced Order Management**: Create, fetch, and cancel orders with full details

## Scope and credential boundary

The broker places and reads orders, balances and market data on exchange accounts. It may hold a credential only if both of these are true:

1. **The operator owns the account** the credential acts on.
2. **The credential alone can act** on that account.

It must not hold a wallet's owner key.

| Credential | Operator owns the account | Acts alone | Belongs in the broker |
| --- | --- | --- | --- |
| Exchange API key and secret (for example Binance, MEXC) | Yes | Yes | Yes |
| Delegated trading key for a wallet-based exchange (for example a Derive session key) | Yes | Yes | Yes |
| DEX aggregator API key shared by a business across its customers | No | No | No. It returns quotes or transactions that a wallet still has to sign |
| A wallet's owner key | Yes | Yes | No. It stays in the wallet |

A DEX aggregator key that a customer owns also stays out, because the wallet still signs.

- **One operator per broker.** The broker does not separate tenants; callers share its configured accounts.
- **Canonical CCXT.** The broker uses the published `ccxt` release. A fork is considered only for an exchange the canonical release cannot serve.
- **What is not enforced.** The broker cannot tell every owner key from a delegated key, so the operator is responsible for following the boundary.

## Layer boundary

| Layer | Owns | Does not do |
| --- | --- | --- |
| **CCXT** (published release) | Standard exchange REST and WebSocket operations, where it works faithfully | Exchange details that it lacks, breaks or leaves out |
| **Exchange Broker** | Every such detail: per-exchange deposit discovery and preparation (ABIs, deposit contracts, minimums, guards against lost funds, compliance signatures), confirmation of arrival, internal transfers after a deposit, policy, and the operator's account credentials. It offers one venue-agnostic gRPC contract | Hold a user wallet's owner key, sign or broadcast a user wallet's transaction, or make callers handle venue-specific deposit shapes |
| **Callers** (client applications and wallet review hosts) | Simulation, allowlist and limit checks, human review, the wallet's signature, and asking the broker's `Deposit` for the off-chain credit | Keep venue-specific deposit code, exchange API clients or exchange keys |

Two actions tell a caller how to deposit:

- `FetchDepositAddresses` (7) is narrow. Use it when a deposit is a simple transfer to an address.
- `PrepareDeposit` (19) works in tandem with it. Use it when a deposit needs more than that: an approval, a contract call, a hook, a fee, a minimum or another precondition. It returns one venue-agnostic [`venue-deposit/v1`](#prepare-a-deposit) plan of EVM steps.

Several perpetual exchanges that CCXT cannot deposit to are behind `PrepareDeposit`, and others can plug into the same contract; see [their status](#perpetual-dex-deposit-status).

## 📋 Prerequisites

- [Bun](https://bun.sh) (v1.2.17 or higher)
- API keys for supported exchanges (e.g., Binance, Bybit, etc.)

## Service architecture

See [SERVICES_ARCHITECTURE.md](SERVICES_ARCHITECTURE.md) for the authoritative boundaries between the full broker, operator market-data collector, archive-forwarder, research viewer, offline tools, and externally owned systems.

## 🛠️ Installation

1. **Clone the repository:**

   ```bash
   git clone <repository-url>
   cd exchange-broker
   ```

2. **Install dependencies:**

   ```bash
   bun install
   ```

3. **Generate protobuf types:**

   ```bash
   bun run proto-gen
   ```

### Typed npm package

The package is `@fiet/exchange-broker`, formerly `@usherlabs/cex-broker`.
The `cex-broker` command, the `CEXBroker` class, the protobuf package, image names
and `CEX_BROKER_` environment variables keep their names. ESM consumers can import the default `CEXBroker`,
`PolicyConfig`, canonical `Action`, batch request/response schemas and types,
batch limits, venue-evidence schemas/types, and protobuf request/response types
from `@fiet/exchange-broker`. See [typed package verification](docs/typed-package.md)
for the public assets, strict consumer checks, provenance, and release procedure.

## ⚙️ Configuration

### Unary RPC and public market streams only

Use `--unary-market-only` to retain configured exchange credentials and unary
RPC access without background account supervision, travel-rule deposit
reconciliation, or archival. Public ORDERBOOK, TICKER, TRADES and OHLCV
subscriptions remain available. BALANCE and ORDERS subscriptions return gRPC
`UNIMPLEMENTED`. This mode does not make unary RPC read-only: financial actions
still depend on the existing policy and caller authority.

```bash
bun run start-broker --policy policy/policy.json --unary-market-only
```

Library callers can pass `{ unaryMarketOnly: true }` as the constructor's third
argument. The default is `false`, preserving full broker behavior and its archive
requirements for configured accounts. The explicit mode ignores archive
configuration, including archive exports; it does not require a forwarder,
stream-health state or dead-letter journal. Do not select it for consumers that
require account streams, automatic deposit reconciliation or archive evidence.

### Environment Variables

The broker loads configuration from environment variables with the `CEX_BROKER_` prefix:

```env
# Server Configuration
PORT_NUM=8086

# Primary Exchange API Keys (format: CEX_BROKER_<EXCHANGE>_API_KEY/SECRET)
CEX_BROKER_BINANCE_API_KEY=your_binance_api_key
CEX_BROKER_BINANCE_API_SECRET=your_binance_api_secret
CEX_BROKER_BYBIT_API_KEY=your_bybit_api_key
CEX_BROKER_BYBIT_API_SECRET=your_bybit_api_secret
CEX_BROKER_KRAKEN_API_KEY=your_kraken_api_key
CEX_BROKER_KRAKEN_API_SECRET=your_kraken_api_secret

# Secondary Exchange API Keys (for load balancing and redundancy)
CEX_BROKER_BINANCE_API_KEY_1=your_secondary_binance_api_key
CEX_BROKER_BINANCE_API_SECRET_1=your_secondary_binance_api_secret
CEX_BROKER_BINANCE_API_KEY_2=your_tertiary_binance_api_key
CEX_BROKER_BINANCE_API_SECRET_2=your_tertiary_binance_api_secret

# Optional: an account's public wallet address, for deposits; see "The account's wallet address"
# CEX_BROKER_<EXCHANGE>_WALLET_ADDRESS=0x...

# OpenTelemetry Metrics (Optional)
# Send metrics via OTLP to a collector
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
OTEL_SERVICE_NAME=cex-broker
# Or use CEX_BROKER_OTEL_* (default port 4318). Legacy: CEX_BROKER_CLICKHOUSE_* also supported.
# CEX_BROKER_OTEL_HOST=otel-collector
# CEX_BROKER_OTEL_PORT=4318
# CEX_BROKER_OTEL_PROTOCOL=http
```

**Note**: Only configure API keys for exchanges you plan to use. The system will automatically detect and initialize configured exchanges.

### Log level

`LOG_LEVEL` sets the lowest level the broker logs. It has no `CEX_BROKER_` prefix.

```env
# trace, debug, info, warn, error or fatal (default: info)
LOG_LEVEL=info
```

The accepted levels, from most to least verbose, are `trace`, `debug`, `info`, `warn`, `error` and `fatal`, in any letter case. The default is `info`, which also applies when the value is empty. An unknown value means `info` too, and the broker logs one warning that names the value and the accepted levels.

### Research / Backtest (ClickHouse Path B)

Archive subscribe streams (OHLCV, orderbook, trades, ticker) to ClickHouse via the **archive forwarder**, visualize candles in the browser, run Python backtests, and optionally feed Hummingbot from the same warehouse.

- **Overview:** [research/README.md](research/README.md)
- **Full guide:** [docs/research-backtest.md](docs/research-backtest.md)

Quick start:

```bash
docker network create fiet-sandbox || true
docker compose -f docker/clickhouse-research.compose.yml up -d
bun run start-archive-forwarder   # if not using compose forwarder service
SYMBOLS=BTC/USDT,BNB/USDT,DOGE/USDT bun run start-archive-watch
CLICKHOUSE_PORT=8123 bun run start-candle-viewer   # http://localhost:8091
```

Dev watchers: `dev:candle-viewer`, `dev:archive-forwarder`, `dev:archive-watch` (see [research/README.md](research/README.md)).

Maker `hb_runtime` delivery uses the forwarder's durable strategy-only SQLite
acceptance boundary. See [docs/archive-forwarder-durable-acceptance.md](docs/archive-forwarder-durable-acceptance.md)
for the wire versions, fixed quota/retention, retry ownership, health semantics,
and required production volume.

Key env vars: `CEX_BROKER_ARCHIVE_ENABLED=true`, `CEX_BROKER_ARCHIVE_FORWARDER_URL`, `CEX_BROKER_ARCHIVE_DEAD_LETTER_PATH`, and `CEX_BROKER_DEPLOYMENT_ID`. The archive is disabled for every enable value except the exact string `true`. Production durability requires the dead-letter file to reside on persistent writable storage or a mounted volume; a container-local ephemeral path is not durable.

Canonical replay capture adds deployment-owned archive roles, capture bundles, four-feed collector configuration, deterministic checksums, conflict-blocking replay views, and mandatory legacy-to-canonical table migration before canonical-only deployment. Credential resolution remains environment-loaded broker first, request metadata second, and supported public fallback last. See [docs/canonical-market-data-replay.md](docs/canonical-market-data-replay.md) for the complete deployment and cutover contract.

#### Wallet-authenticated exchanges

Some exchanges (for example Hyperliquid and Derive) authenticate with an on-chain wallet instead of exchange-issued API keys. The broker keeps the same `API_KEY` / `API_SECRET` interface and maps credentials internally based on each exchange's CCXT `requiredCredentials`:

- `CEX_BROKER_<EXCHANGE>_API_KEY` → wallet address (`0x…`)
- `CEX_BROKER_<EXCHANGE>_API_SECRET` → private key of a delegated trading key (`0x…` hex), not the wallet's owner key

Example:

```env
CEX_BROKER_HYPERLIQUID_API_KEY=0x1234567890abcdef1234567890abcdef12345678
CEX_BROKER_HYPERLIQUID_API_SECRET=0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890
```

gRPC metadata uses the same parity interface: `api-key` carries the wallet address and `api-secret` carries the private key. Such credentials cannot prepare or confirm a deposit; see [the account's wallet address](#the-accounts-wallet-address).

Detection is automatic from CCXT `requiredCredentials`. A `dex: true` flag does not imply wallet auth; exchanges such as WOOFi Pro and Modetrade still use API keys.

Lighter is different: `API_KEY` is the L1 wallet address and `API_SECRET` is not used; see [Lighter deposits](#lighter-deposits).

Create the delegated key at the exchange, restricted to trading where the exchange allows it. If an exchange offers no delegated key, do not configure a wallet's owner key for it; see [Scope and credential boundary](#scope-and-credential-boundary). A Derive account always uses a session key; see [Derive accounts and contract orders](#derive-accounts-and-contract-orders).

Treat `API_SECRET` values for wallet exchanges as signing keys with the same operational security as API secrets.

CCXT adds its own builder fee to Hyperliquid orders by default. The broker sets that fee to zero for every Hyperliquid account. With a wallet's owner key, CCXT may still attach its builder address to orders, at no charge.

#### The account's wallet address

A deposit is credited to the wallet address of a configured account. A request, its payload and its metadata cannot set or replace it, so `PrepareDeposit` and a venue's `Deposit` refuse credentials that came with the request.

- Where `API_KEY` already is the wallet address (the wallet-authenticated exchanges above, and Lighter), nothing more is needed. A different `WALLET_ADDRESS` for such an account fails at start.
- Where `API_KEY` is not the address, set the account's public wallet address. It never stands in for the API key or secret, and the account still needs both. The broker does not give it to CCXT, so it changes nothing about trading.

```env
CEX_BROKER_<EXCHANGE>_WALLET_ADDRESS=0x1234567890abcdef1234567890abcdef12345678
# Secondary account 1
CEX_BROKER_<EXCHANGE>_WALLET_ADDRESS_1=0xabcdefabcdefabcdefabcdefabcdefabcdefabcd
```

#### Spot vs perp (`marketType`)

The broker **defaults to spot everywhere** unless a request explicitly opts into perps/futures. This overrides exchange-level CCXT defaults (for example Hyperliquid's internal `defaultType: swap`).

Pass `marketType` in action payloads (string map) or subscribe `options`:

| `marketType` | Meaning |
| -------------- | --------- |
| omitted / `spot` | Spot markets and spot balances |
| `swap` or `perp` | Perpetuals (resolves symbols like `ETH/USDC:USDC` on Hyperliquid) |
| `future` | Dated futures where supported |

Examples:

```json
// CreateOrder payload
{
  "fromToken": "ETH",
  "toToken": "USDC",
  "amount": "1",
  "price": "2500",
  "marketType": "swap",
  "params": { "slippage": "0.05" }
}
```

```json
// FetchBalances payload
{ "marketType": "swap", "balanceType": "total" }
```

Policy markets support optional suffixes:

- `HYPERLIQUID:ETH/USDC@swap` — perp only
- `HYPERLIQUID:ETH/USDC@spot` — spot only
- `HYPERLIQUID:ETH/USDC:USDC` — explicit unified perp symbol
- `BINANCEUSDM:ETH/USDT` — use the futures exchange id directly

For split futures exchanges (`binanceusdm`, `krakenfutures`, `kucoinfutures`), register the futures `cex` id separately. Fund movement between spot and futures wallets uses `Action.Call` or exchange-specific transfer actions.

#### Exact order quantity and passive submission outcomes

`CreateOrder` still requires `amount`, `fromToken`, `toToken`, and `price`.
Send optional `amountBase` to place an exact base quantity on either side:

```json
{
  "orderType": "limit",
  "fromToken": "USDT",
  "toToken": "BTC",
  "amount": "1",
  "amountBase": "0.000100000000000001",
  "price": "25000.000000000001",
  "clientOrderId": "order123",
  "orderIntent": "passive_only"
}
```

With `amountBase`, the broker passes its decimal string to CCXT unchanged and
preserves a decimal-string `price`. Both strings must be positive plain decimals
(digits, optionally a decimal point followed by digits); signs, whitespace,
exponents, and zero are invalid. CCXT still applies the venue's precision and
order rules. The required legacy `amount` must pass schema validation but is
ignored for execution and policy limits. Market and direction allow-lists still
apply. Directional limits compare exact base quantity on a sell, or exact
`amountBase × price` on a buy, against the decimal text of numeric policy bounds.
See [order policy](POLICY.md#order-rulelimits).

Without `amountBase`, the existing numeric behavior is unchanged: a sell uses
`amount`, a buy uses `amount / price`, and limits compare `amount`. Request
quantity/notional telemetry remains numeric and approximate; it is not an exact
accounting record.

For `orderIntent: "passive_only"`, successful placement adds
`passivePlacementOutcome: "accepted_passive"` to the JSON result. Errors carry
stable message prefixes:

| Prefix | Meaning |
| --- | --- |
| `passive_order_would_cross` | Explicit venue refusal because the order would take liquidity |
| `passive_order_rejected` | Explicit post-only rejection |
| `passive_order_unsupported` | Post-only is unsupported |
| `passive_order_unknown` | Timeout, network failure, or unrecognized submission error; acceptance is unknown |

On `passive_order_unknown`, look up the order before considering another create.
Do not treat a missing response as rejection or automatically re-place the order.
Authentication and insufficient-funds errors retain their own stable prefixes.

#### Time in force and order lookup

Limit orders accept an optional `timeInForce`: `GTC` (good till canceled),
`IOC` (immediate or cancel), `FOK` (fill or kill), or `PO` (post only).
The selected exchange and market must advertise the mode. For example, to
request a limit IOC, include `"orderType": "limit", "timeInForce": "IOC"`
in the usual CreateOrder payload. `PO` uses CCXT's post-only flag and shares
its passive-placement outcomes. Do not combine first-class time in force with
conflicting options in `params`. Invalid or unsupported combinations return
`INVALID_ARGUMENT`. Omitting the field preserves existing behavior.

`GetOrderDetails` accepts exactly one of `orderId` and `clientOrderId`. Use
the market symbol for exchanges that require it. If the exchange has no native
client-ID lookup for that route, the broker returns `FAILED_PRECONDITION`
with `client_order_lookup_unsupported`; it never scans order history.

#### Validate before acting

Use `Action.ValidateAction` (18) with the same exchange and account metadata
as execution. Leave the outer symbol empty and set `payload.request` to a
JSON-encoded object with the inner action, symbol, and string-valued payload:

```ts
const payload = {
  request: JSON.stringify({
    action: Action.CreateOrder,
    symbol: "BTC/USDT",
    payload: {
      fromToken: "BTC", toToken: "USDT", orderType: "limit",
      amount: "0.01", price: "30000", timeInForce: "IOC",
    },
  }),
};
```

Supported inner actions are `CreateOrder`, `Withdraw`, and
`FetchDepositAddresses`. The result is a `cex-broker-action-validation/v1`
JSON document with the checks applied, a `valid` flag, and either normalized
values or refusal reasons. Validation uses broker policy and available venue
metadata without placing an order, withdrawing funds, or fetching or creating a
deposit address. It does not test account balances, fill probability, or venue
acceptance and is not a reservation. Arbitrary venue parameters are not echoed
or fully validated.

#### Hyperliquid deposits

Hyperliquid has no deposit address of its own. `FetchDepositAddresses` answers with the deposit method for a symbol and a network, and `Deposit` confirms the credit from Hyperliquid's ledger. The broker keeps no list of tokens: Hyperliquid, Circle and Unit say what they accept. The broker sends no deposit. An account in sandbox mode uses the testnets of all three.

| Symbol and `chain` | `method` | What to do | Credited balance |
| --- | --- | --- | --- |
| `USDC` from a CCTP network | `cctp-hypercore` | Burn through Circle's CCTP | perps or spot |
| `USDC` on `HYPEREVM` | `core-deposit-wallet` | Call Circle's `CoreDepositWallet` | perps or spot |
| Any other linked token on `HYPEREVM`, and `HYPE` | `hyperevm-linked` | Transfer to the token's system address | spot |
| An asset that Unit accepts, on its own chain, such as `BTC` on `BITCOIN` | `unit` | Send to the returned `address` | spot |

`params` may hold `balance`: `perps` or `spot`. For USDC the default is `perps`. Every method holds:

- `account`: the configured account's wallet address (`API_KEY`), which is the only account credited. It is not the address of the key that signs for it.
- `accountKnown`: `false` when Hyperliquid does not know the account. For `cctp-hypercore` it is always about mainnet, because Circle's testnet deposits also need the account to exist there. Hyperliquid charges a new account a one-time activation fee.
- `observedAt`: the time of the answer.

A symbol, network or parameter that is not accepted fails with `deposit_method_unsupported`. The [deposit policy](#policy-configuration) applies to the `chain` and the symbol. `ValidateAction` applies the same checks; for `HYPEREVM` and Unit it reads whether the asset is accepted. When a source cannot be read or gives an unexpected answer the action fails; there is no default. Hyperliquid is read through the account's own CCXT exchange, without a signed request.

**`cctp-hypercore`.** USDC is burned on the source chain with `depositForBurnWithHook`, sent to Circle's HyperCore forwarder, and the hook data names the account. Never send USDC to the forwarder or to another address in this method: it would be lost.

```json
{
  "method": "cctp-hypercore",
  "sourceChain": "eip155:11155111",
  "destinationDomain": 19,
  "token": "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",
  "tokenMessenger": "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa",
  "forwarder": "0x02e39ecb8368b41bf68ff99ff351ac9864e5e2a2",
  "account": "0x<40 lowercase hex>",
  "balance": "perps",
  "minFinalityThreshold": 1000,
  "fee": { "minimumBps": "1", "forwardAtoms": "253800" },
  "accountKnown": true,
  "observedAt": "2026-12-29T00:00:00.000Z"
}
```

- `fee` is Circle's current fee for finality threshold 1000. `minimumBps` is in basis points of the burned amount. `forwardAtoms` is the highest forwarding fee, in millionths of a USDC.
- Hexadecimal addresses are lowercase. `token` and `tokenMessenger` are in the source chain's own form.
- Mainnet networks: `ETHEREUM`, `AVALANCHE`, `OPTIMISM`, `ARBITRUM`, `SOLANA`, `BASE`, `POLYGON`, `SUI`, `APTOS`, `UNICHAIN`, `LINEA`, `CODEX`, `SONIC`, `WORLDCHAIN`, `MONAD`, `SEI`, `XDC`, `INK`, `PLUME`, `STARKNET`, `ARC`, `STELLAR`, `EDGE`, `INJECTIVE`, `MORPH`, `PHAROS`, `CRONOS`, `PLASMA`, `XLAYER`.
- Testnet networks: `SEPOLIA`, `AVALANCHE_FUJI`, `OPTIMISM_SEPOLIA`, `ARBITRUM_SEPOLIA`, `SOLANA_DEVNET`, `BASE_SEPOLIA`, `POLYGON_AMOY`, `APTOS_TESTNET`, `UNICHAIN_SEPOLIA`, `LINEA_SEPOLIA`, `CODEX_TESTNET`, `SONIC_TESTNET`, `WORLDCHAIN_SEPOLIA`, `MONAD_TESTNET`, `SEI_TESTNET`, `XDC_APOTHEM`, `INK_TESTNET`, `PLUME_TESTNET`, `STARKNET_SEPOLIA`, `ARC_TESTNET`, `STELLAR_TESTNET`, `EDGE_TESTNET`, `INJECTIVE_TESTNET`, `MORPH_HOODI`, `PHAROS_TESTNET`, `CRONOS_TESTNET`, `PLASMA_TESTNET`, `XLAYER_TESTNET`.

**`core-deposit-wallet`.** The account approves `depositWallet` to spend `token`, then calls `deposit(amount, destinationDex)` on it. USDC transferred directly to `depositWallet` is lost.

```json
{
  "method": "core-deposit-wallet",
  "sourceChain": "eip155:999",
  "token": "0xb88339cb7199b77e23db6e890353e22632ba630f",
  "decimals": 6,
  "depositWallet": "0x6b9e773128f453f5c2c60935ee2de2cbc5390a24",
  "destinationDex": 0,
  "account": "0x<40 lowercase hex>",
  "balance": "perps",
  "accountKnown": true,
  "observedAt": "2026-12-29T00:00:00.000Z"
}
```

**`hyperevm-linked`.** An ERC-20 transfer of `token` to `systemAddress` on HyperEVM credits the address that the transfer comes from, so it must come from `sender`, the configured account.

```json
{
  "method": "hyperevm-linked",
  "sourceChain": "eip155:999",
  "token": "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb",
  "decimals": 6,
  "systemAddress": "0x200000000000000000000000000000000000010c",
  "hyperliquidToken": "USDT0:0x25faedc3f054130dbb4e4203aca63567",
  "creditDecimals": 6,
  "sender": "0x<40 lowercase hex>",
  "account": "0x<40 lowercase hex>",
  "balance": "spot",
  "accountKnown": true,
  "observedAt": "2026-12-29T00:00:00.000Z"
}
```

- `token` is `null` for `HYPE`, HyperEVM's native coin: send it as the transaction's value.
- Hyperliquid burns any part of the amount beyond `creditDecimals` decimals.
- Hyperliquid does not check that a linked contract is a sound ERC-20, and neither does the broker. Use the deposit policy to choose tokens.
- When several tokens have the same name, the action refuses and lists them. Name one as `NAME:tokenId`.

**`unit`.** Unit gives the account a permanent address on the asset's own chain. The broker returns it only when at least two of Unit's three guardians signed it for this account.

```json
{
  "method": "unit",
  "environment": "mainnet",
  "sourceChain": "bitcoin",
  "asset": "BTC",
  "decimals": 8,
  "address": "bc1p...",
  "minimum": "0.00025",
  "fee": { "estimate": "0.0000334", "eta": "31m" },
  "hyperliquidToken": "UBTC:0x8f254b963e8468305d409b33aa137c67",
  "account": "0x<40 lowercase hex>",
  "balance": "spot",
  "accountKnown": true,
  "observedAt": "2026-12-29T00:00:00.000Z"
}
```

- A deposit below `minimum` is lost. `minimum` is what Unit's API reports; Unit's documentation publishes higher minimums for some assets, so stay well above it.
- Send only `asset`, only on `sourceChain`, and only in the same `environment`: on testnet, `ethereum` is Sepolia and `bitcoin` is Signet.
- `fee.estimate` is in the source chain's own coin, also for a token such as `PUMP`.
- `chain` is Unit's name for the chain, such as `BITCOIN`, `ETHEREUM`, `SOLANA` or `ZCASH`.

**Confirm the credit.** Call `Deposit` with the same symbol and these fields:

| Field | Meaning |
| --- | --- |
| `recipientAddress` | The `account` from the deposit method |
| `amount` | The amount sent on the source chain, before fees |
| `transactionHash` | The hash of the source transaction |
| `params` | Required. `network` is the `chain` the deposit was sent on |
| `since` | Required for a `cctp-hypercore` burn only. The time of the source transaction's block, in milliseconds. An earlier time can match an earlier deposit of the same amount |

| `status` | Meaning |
| --- | --- |
| `credited` | Exactly one Hyperliquid ledger entry matches. `observedAmount` is the credited amount, after fees, and `expectedAmount` is the amount sent |
| `pending` | The source knows the transaction, and the credit is not confirmed. `reason` says why, for example when two ledger entries could match |
| `not_found` | The source (Circle, Arbitrum, HyperEVM or Unit) does not know the transaction |

**Hyperliquid's Arbitrum bridge.** Hyperliquid still credits USDC sent to its own bridge on Arbitrum, which it calls deprecated. `FetchDepositAddresses` answers with `cctp-hypercore`, which Hyperliquid prefers, but `Deposit` for `USDC` on `ARBITRUM` (`ARBITRUM_SEPOLIA` on testnet) confirms both. The broker reads the transaction on Arbitrum: a USDC transfer to the bridge is a bridge deposit, credited to the address that the transfer comes from. A transaction that is both a bridge deposit and a CCTP burn is `pending`. The bridge does not credit less than 5 USDC; such a deposit is lost and stays `pending`. The testnet bridge takes its own test USDC, not Circle's.

A wrong account or amount fails with `deposit_address_mismatch` or `deposit_amount_mismatch`. A transfer that Circle or Unit calls complete is not a credit; only Hyperliquid's ledger is. A Unit deposit is matched by Unit's own Hyperliquid transfer. In the other methods, two deposits of the same amount made close together cannot be told apart: while only one is in the ledger, it matches either transaction. Deposits through Hyperliquid's Arbitrum bridge are matched by their hash.

#### Prepare a deposit

`PrepareDeposit` (19) returns the steps of one deposit in the same shape for every venue. The broker signs and sends nothing on chain: a wallet reviews, signs and sends the steps. The broker only reads, except that for Derive it registers the deposit address with Derive. The venues that are *Built* or *Tested* in [their status](#perpetual-dex-deposit-status) are supported; another exchange fails with `deposit_method_unsupported`.

```typescript
const prepareDepositRequest = {
  action: 19, // PrepareDeposit
  payload: {
    chain: "SEPOLIA",
    amountAtoms: "10000000",
    maxFeeAtoms: "255000",
    params: JSON.stringify({ balance: "perps" }),
  },
  cex: "hyperliquid",
  symbol: "USDC",
};
```

| Field | Meaning |
| --- | --- |
| `chain` | The broker network id the deposit is sent on, as in `FetchDepositAddresses` |
| `amountAtoms` | The amount to spend, as a positive integer in the asset's smallest unit |
| `maxFeeAtoms` | Optional. The highest fee to accept, in the same unit |
| `params` | Optional JSON of strings. Hyperliquid, Lighter and Aster accept `balance` |

The result is one `venue-deposit/v1` document. `PreparedDepositSchema` in the package validates it strictly.

```json
{
  "schemaVersion": "venue-deposit/v1",
  "venue": "hyperliquid",
  "method": "cctp-hypercore",
  "sourceChain": "eip155:11155111",
  "asset": { "address": "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", "symbol": "USDC", "decimals": 6 },
  "amountAtoms": "10000000",
  "kind": "evm-contract-call",
  "to": "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa",
  "approval": {
    "token": "0x<asset.address>",
    "spender": "0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa",
    "amountAtoms": "10000000"
  },
  "call": {
    "signature": "depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
    "args": ["10000000", 19, "0x<32 bytes>", "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", "0x<32 bytes>", "255000", 1000, "0x<56 bytes>"],
    "valueAtoms": "0"
  },
  "credit": {
    "account": "0x<40 lowercase hex>",
    "balance": "perps",
    "estimatedAtoms": "9745000",
    "minimumAtoms": null,
    "estimatedFeeAtoms": "254800",
    "maxFeeAtoms": "255000",
    "nativeFeeAtoms": null
  },
  "preconditions": {
    "accountKnown": true,
    "senderMustMatchAccount": false,
    "requiresBrokerTransfer": false,
    "warnings": [
      "A first deposit can be charged 1 USDC to activate the account.",
      "The transfer cannot be undone once sent.",
      "No deposit prepared for this venue has been confirmed yet; send a small amount first."
    ]
  },
  "observedAt": "2026-12-29T00:00:00.000Z",
  "expiresAt": "2026-12-29T00:05:00.000Z",
  "confirmation": { "action": "Deposit", "params": { "network": "SEPOLIA", "balance": "perps" } }
}
```

- `kind` says what the wallet sends to `to`: `native-transfer` sends `amountAtoms` of the chain's coin, `erc20-transfer` transfers `amountAtoms` of `asset.address`, and `evm-contract-call` makes `call`, after `approval` when there is one. An approval is always for the exact amount.
- Every amount under `credit` is in the spent asset's smallest unit. `null` means that the venue gives no value.
- `maxFeeAtoms` caps the fee on chain for `cctp-hypercore`; without it the current fee is the cap. Unit takes its fee after the transfer, so for its native coin the broker only compares the current estimate, and for an ERC-20, whose fee is in another coin, it compares nothing. The other methods take no fee from the amount.
- `credit.nativeFeeAtoms` is what `call` spends in the chain's coin beyond the asset, in that coin's smallest unit, or `null` when it spends nothing. When it is not `null`, `call.valueAtoms` is that fee, plus `amountAtoms` when the asset is native. When it is `null`, `call.valueAtoms` is `amountAtoms` for a native asset and `0` otherwise. Of the current methods only `orderly-vault` and `starkgate-deposit` can have one; `maxFeeAtoms` does not cap it.
- A method that is not yet *tested* (see [their status](#perpetual-dex-deposit-status)) adds the warning that no such deposit has been confirmed.
- `hyperevm-linked` must be sent from `credit.account`. `estimatedAtoms` leaves out what Hyperliquid burns.
- `accountKnown: false` means that the venue has not seen this account and the deposit opens it. This is normal, and `warnings` then says what the venue does with such a deposit. When a missing account would stop the credit, the action refuses with `deposit_account_unknown` instead, so a caller needs no rule of its own.
- Prepare again after `expiresAt`.
- Only EVM source chains can be prepared, and for Unit only `ETHEREUM`. For the others, `FetchDepositAddresses` still returns the method.
- To confirm the credit, call the `confirmation` action with `confirmation.params` as `params` and the fields under [Hyperliquid deposits](#hyperliquid-deposits), including `since` for `cctp-hypercore`. The sections of the other venues name their fields; none of them needs `since`.

| Error | Status | Meaning |
| --- | --- | --- |
| `deposit_method_unsupported` | `UNIMPLEMENTED` | The venue, asset, network or parameter cannot be prepared |
| `policy_deposit_denied` | `PERMISSION_DENIED` | The [deposit policy](#policy-configuration) refuses it |
| `deposit_account_unknown` | `FAILED_PRECONDITION` | The venue does not know the account, so a deposit may not be credited. For `cctp-hypercore` on testnet, the account must exist on Hyperliquid mainnet |
| `deposit_fee_exceeds_max` | `FAILED_PRECONDITION` | The current fee is above `maxFeeAtoms` |
| `deposit_amount_too_small` | `FAILED_PRECONDITION` | The fee cap or rounding would consume the whole amount, or part of it is finer than the venue takes |
| `deposit_amount_below_minimum` | `FAILED_PRECONDITION` | The amount is below the venue's minimum |
| `deposit_amount_above_maximum` | `FAILED_PRECONDITION` | The amount is above what the venue takes now |
| `deposit_address_mismatch` | `FAILED_PRECONDITION` | The account's credentials are of another wallet or account than the configured one |
| `deposit_observation_unavailable` | `UNIMPLEMENTED` | A venue or chain source could not be read or gave an unexpected answer. The detail is in the broker's log |
| `AuthenticationError` | `UNAUTHENTICATED` | The venue refused the account's credentials, for example because they expired |

`Deposit` answers these codes too. When a venue reports a deposit as failed or rejected, its `status` stays `pending`, with the reason `The venue reports the deposit as failed; check before sending again`: no venue says that this state is final.

#### Perpetual DEX deposit status

*Tested* means that a deposit prepared by the broker was signed, credited and confirmed by `Deposit`. *Built, not tested* means that only recorded or live answers were checked: send a small amount first. A tested venue names the methods that were and were not tried. *Planned* and *Blocked* venues fail with `deposit_method_unsupported`. The plan is in [openspec/changes/perpdex-deposits](openspec/changes/perpdex-deposits/design.md).

| Venue | `cex` | Status | Note |
| --- | --- | --- | --- |
| Hyperliquid | `hyperliquid` | Built, not tested | Live answers and simulation only; no deposit has been signed |
| Lighter | `lighter` | Built, not tested | Live answers only; no deposit has been signed |
| Variational | not in CCXT | Blocked | The venue offers third parties no way to deposit |
| Nado | `nado` | Built, not tested | Live answers only; no deposit has been signed |
| Polymarket | `polymarket` | Built, not tested | Public and on-chain answers only; no deposit has been signed |
| Pacifica | `pacifica` | Built, not tested | Live reads only; no deposit has been signed |
| Aster | `aster` | Built, not tested | Recorded replies only; no deposit has been signed |
| Derive | `derive` | Built, not tested | Live answers only; no deposit has been signed |
| ModeTrade | `modetrade` | Built, not tested | Live reads and call simulation only; no deposit has been signed |
| WOOFi Pro | `woofipro` | Built, not tested | Live reads and call simulation only; no deposit has been signed |
| Paradex | `paradex` | Built, not tested | EVM-wallet accounts only; live public answers checked; no deposit has been signed |
| Hibachi | `hibachi` | Built, not tested | Wallet accounts only; no deposit has been signed |
| Extended | `extended` | Built, not tested | Arc only; public and contract reads checked live, account and history reads not yet seen for a real account; no deposit signed |
| GRVT | `grvt` | Planned |  |
| ApeX | `apex` | Planned |  |
| dYdX | `dydx` | Planned |  |

#### Lighter deposits

`PrepareDeposit` with `cex: "lighter"` prepares one call of `ZkLighter.deposit(_to, _assetIndex, _routeType, _amount)` on Ethereum, with an exact approval for an ERC-20 and native value for ETH. Its `method` is `zklighter-deposit`. `FetchDepositAddresses` has no Lighter method.

- **Account.** `CEX_BROKER_LIGHTER_API_KEY` is the account's L1 wallet address, and the deposit credits its master account. The broker passes no key to CCXT for Lighter and does not use `API_SECRET`, which must still be set for the account to load. Do not put the wallet's owner key there.
- **Request.** `symbol` is an asset that Lighter lists, `chain` is `ETHEREUM` (`SEPOLIA` in sandbox mode) and `params.balance` is `perps` or `spot`. USDC defaults to `perps`, every other asset to `spot`.
- **Perps.** USDC can always go to `perps`. Another asset can only when Lighter lists it as a margin asset and the account has already enabled it as margin, which needs a unified trading account. Otherwise Lighter credits nothing and the deposit waits on Ethereum to be claimed, so the action refuses with `deposit_method_unsupported`. A new account has enabled nothing.
- **Sources.** The contract address, assets, decimals and minimums come from Lighter's public API. The broker then reads the contract on Ethereum: the asset must be registered there as the API says. This checks that the two agree, not that the API is honest, so allowlist the contract before signing.
- **Amounts.** The minimum is the larger of the contract's and the API's. The amount must be a multiple of the contract's tick, such as 10 gwei of ETH.
- **Never transfer a token to the contract.** A plain ERC-20 transfer to it goes to Lighter's treasury.
- `accountKnown: false` means that the deposit opens the account.

`Deposit` takes `recipientAddress` (the account), `amount`, `transactionHash` and `params.network`. It reads Lighter's public deposit history of the account. The status is `credited` only when exactly one entry has the transaction's hash, the asset and the amount, and is `completed`. It is `pending` while the entry is not completed or two entries match. It stays `pending` when Lighter lists the deposit as `claimable`, which means that it did not credit it, although it also lists such a deposit as `completed`. It is `not_found` while the history has no entry of that hash and asset, which includes a transaction that Lighter has not picked up yet. Another amount fails with `deposit_amount_mismatch`, and another account with `deposit_address_mismatch`.

#### Nado deposits

`PrepareDeposit` with `cex: "nado"` prepares `Endpoint.depositCollateral(subaccountName, productId, amount)` on Ink, with an exact approval. Its `method` is `deposit-collateral`.

- **Scope.** Only deposits are covered. Balances, orders and other actions on this exchange are untested and may not work with these settings.
- **Account.** `CEX_BROKER_NADO_API_KEY` is the account's wallet address. `CEX_BROKER_NADO_API_SECRET` must be set, or the account does not load. The deposit does not use it. Never put the wallet's owner key there. The deposit credits the wallet's `default` subaccount, and that wallet must send it.
- **Request.** `chain` is `INK` (`INK_TESTNET`, Ink Sepolia, in sandbox mode). `symbol` is a spot asset that Nado lists, read from its API, for example USDT0, USDC, WETH or KBTC. No parameters.
- **Minimum and fee.** The amount must be worth at least 5 USD at the price in Nado's contract. Near the minimum, the call can revert if the price moves. Nado takes no fee; the sender pays gas. `accountKnown: false` means that the first deposit opens the account.
- **Refused.** Native ETH (send WETH), the NLP vault token, a closed asset, another chain or subaccount, and an amount below the minimum.
- **Never transfer a token to Nado's contracts.** It is not credited. The broker never gives Nado's "direct deposit" address.

`Deposit` takes `recipientAddress` (the account), `amount`, `transactionHash` and `params.network`. Nado's records name no transaction. So the broker pairs the account's deposits of that amount on Ink with Nado's records of it, in order. The status is `credited` only when the transaction shows the deposit's token transfers and one record can be of no other deposit. A record counts only when it was made within ten minutes after the deposit's block, so one that Nado makes later stays `pending`. It is also `pending` while there is no such record, while a record could be of an equal deposit instead, when there are more records than deposits, and when the transaction failed. It is `not_found` while the chain does not have the transaction. Another wallet or Nado's direct deposit address can credit the same subaccount; such a credit of the same amount, after your transaction and before its own credit, reads as yours. A wallet contract's deposit for another subaccount is not told apart either.

**Limits of confirmation without a transaction hash.** Nado's records do not say which deposit they are for. One case cannot be told apart without a hash: a record that comes more than ten minutes late can be read as that of another equal deposit which never gets one. The broker answers `pending` where the number of records shows it, but not in every such case. After a deposit that never gets a record, later equal deposits close to it stay `pending`. Check the credit at Nado when in doubt, and before sending an equal amount again.

**Not tried.** No deposit prepared by the broker has been signed. Confirmation was tried on other users' real deposits, from public data only.

#### Polymarket deposits

`PrepareDeposit` with `cex: "polymarket"` prepares `ExchangeV1.deposit(token, amount, to)` of pUSD on Polygon, with an exact approval. Its `method` is `exchange-v1-deposit`. It is for Polymarket Perps.

- **Scope.** Only deposits are covered. Balances, orders and other actions on this exchange are untested and may not work with these settings.
- **Account.** `CEX_BROKER_POLYMARKET_API_KEY` is a Perps proxy address and `CEX_BROKER_POLYMARKET_API_SECRET` is that proxy's secret. `CEX_BROKER_POLYMARKET_WALLET_ADDRESS` is the owner's wallet address, which is the Perps account. The broker needs no private key. Create the proxy outside the broker. It expires (by default after one week), and then the deposit actions fail until you set a new one.
- **Request.** `symbol` is `pUSD` and `chain` is `POLYGON`. No parameters. Any wallet may send the call; the sender pays gas in POL.
- **Minimum and fee.** The larger of 10 pUSD and the contract's minimum. There is no deposit fee.
- **Refused.** Another asset (also USDC and USDC.e) or chain, sandbox mode, an address with no Perps account, and a wallet address that is not the account of the proxy.
- **Not prepared.** A smart wallet's relayer batch, a permit, wrapping USDC.e and Polymarket's bridge.
- **Never transfer pUSD to the contract.** It is not credited.

`Deposit` takes `recipientAddress` (the account), `amount`, `transactionHash` and `params.network`. It reads the account's deposit records with the proxy credentials. The status is `credited` only when exactly one record names the transaction and the amount, and is `confirmed`. It is `pending` while the record is not confirmed or was removed from the chain, and when two records match. It is `not_found` while Polymarket has no record of the transaction.

**Not tried.** Confirmation has not been tried against a real reply: the deposit records are private.

#### Pacifica deposits

`PrepareDeposit` with `cex: "pacifica"` prepares `PcfaBridge.deposit(asset, amount, recipient, memo)` on Arbitrum, with an exact approval. Its `method` is `pcfa-bridge-deposit`.

- **Scope.** Only deposits are covered. Balances, orders and other actions on this exchange are untested and may not work with these settings.
- **Account.** `CEX_BROKER_PACIFICA_WALLET_ADDRESS` is the EVM account to credit. `CEX_BROKER_PACIFICA_API_KEY` and `CEX_BROKER_PACIFICA_API_SECRET` must be set, or the account does not load. The deposit uses neither. Never put the wallet's owner key there. A Solana account cannot be credited.
- **Request.** `symbol` is `USDC` and `chain` is `ARBITRUM`. In sandbox mode they are `USDP` and `ARBITRUM_SEPOLIA`. No parameters.
- **Minimum and fee.** 10. There is no deposit fee. Pacifica does not credit less than 10, although the contract takes it.
- **Refused.** Less than 10, another asset or chain, a contract wallet as account (an EIP-7702 delegation is allowed), a paused bridge or a closed asset, and an amount above the room left under Pacifica's cap for the account. On mainnet, also an account that Pacifica does not know yet: make its first deposit in Pacifica's app.
- **Never transfer USDC to the bridge.** It is not credited.

`Deposit` takes `recipientAddress` (the account), `amount`, `transactionHash` and `params.network`. Pacifica's history names no transaction. So the broker pairs the account's deposits of that amount through the bridge with Pacifica's deposit entries of it, in order. The status is `credited` only when the transaction deposits the amount for the account and one entry can be of no other deposit. An entry counts only when it was made within ten minutes after the deposit's block. It is `pending` while there is no such entry, while an entry could be of an equal deposit instead, when there are more entries than deposits, while Pacifica holds money of the account back, and when the transaction failed. It is `not_found` while the chain does not have the transaction.

**Limits of confirmation without a transaction hash.** Pacifica's records do not say which deposit they are for. One case cannot be told apart without a hash: a record that comes more than ten minutes late can be read as that of another equal deposit which never gets one. The broker answers `pending` where the number of records shows it, but not in every such case. After a deposit that never gets a record, later equal deposits close to it stay `pending`. Check the credit at Pacifica when in doubt, and before sending an equal amount again.

**Not tried.** No deposit prepared by the broker has been signed. Confirmation was tried on other users' real deposits, from public data only.

#### Aster deposits

`PrepareDeposit` with `cex: "aster"` prepares `AstherusVault.depositFor(currency, forAddress, amount, broker)` on Ethereum, BNB Chain or Arbitrum, with an exact approval for an ERC-20 and native value for the chain's coin. Its `method` is `astherus-vault-deposit`.

- **Scope.** Only deposits are covered. Balances, orders and other actions on this exchange are untested and may not work with these settings.
- **Account.** `CEX_BROKER_ASTER_WALLET_ADDRESS` is the account's wallet address. `CEX_BROKER_ASTER_API_SECRET` is the private key of an API wallet that the account approved on Aster. It is a delegated key, never the wallet's owner key, which is refused. The deposit actions sign Aster's deposit history request with it. `CEX_BROKER_ASTER_API_KEY` must be set, or the account does not load; the deposit does not use it.
- **Request.** `chain` is `ETHEREUM`, `BNB` or `ARBITRUM`. `symbol` is an asset that Aster's public list takes into the balance on that chain. `params.balance` is `perps` (default) or `spot`.
- **Minimum and fee.** The minimum comes from Aster's list. The vault takes no deposit fee; the sender pays gas.
- **Refused.** Sandbox mode (Aster's testnet takes no deposits), Solana, Sui and other chains, any other parameter, an asset that is not listed, a paused vault, a vault that disagrees with the list, and a wallet for which Aster does not answer the signed request.
- **Never transfer a token to the vault.** A plain transfer names no balance, and a token that Aster does not list is lost.

`Deposit` takes `recipientAddress` (the account), `amount`, `transactionHash`, `params.network` and, if you want it checked, `params.balance`. It reads the vault's `Deposit` event of the transaction and Aster's signed deposit history. The amount is the event's, so the precision of Aster's history does not matter. The status is `credited` only when Aster has one record of the transaction, chain, asset and balance, and reports success. It is `pending` while Aster does not report success and when several deposits of one transaction cannot be told apart, also when Aster reports failure; the reason then says to check before sending again. It is `not_found` while the chain does not have the transaction or the history has no record of it. Aster documents no paging, so an old deposit can read as `not_found`.

**Not tried.** Confirmation has not been tried against a real reply of the deposit history, which needs an account's key. It is also not confirmed that Aster refuses that request for a wallet it does not know; the broker's account check rests on it.

#### Derive deposits

`PrepareDeposit` with `cex: "derive"` prepares a plain transfer on Ethereum to the deposit address of the account's subaccount. Its `method` is `deposit-address`. Preparing registers the address with Derive, so that Derive watches it. `FetchDepositAddresses` has no Derive method.

- **Scope.** Only deposits are covered. Balances, orders and other actions on this exchange are untested and may not work with these settings.
- **Account.** The [session-key account](#derive-accounts-and-contract-orders): `CEX_BROKER_DERIVE_API_KEY` is the owner's wallet address, `CEX_BROKER_DERIVE_API_SECRET` is the session key and `CEX_BROKER_DERIVE_SUBACCOUNTID` names an existing subaccount other than 0. The session key is a delegated key, never the wallet's owner key. The deposit actions do not use it.
- **Request.** `chain` is `ETHEREUM` (`SEPOLIA`, Derive's testnet, in sandbox mode). `symbol` is `ETH`, sent as the chain's coin, or an ERC-20 that every Derive risk manager takes, for example USDC, USDT or WBTC. No parameters.
- **Minimum and fee.** At least 11 USD in value: the higher of Derive's documented 10 USD and its API's minimum, plus 10% for price changes. Never send less; Derive may keep a smaller deposit. Derive takes no deposit fee; the sender pays gas. Any wallet may send the transfer.
- **Expiry.** Derive stops watching an unused address after 7 days. Send before the plan expires, and prepare again for each deposit.
- **Refused.** A subaccount that Derive does not list for the wallet, another chain, and an asset that is not listed, has no token on the chain or is not taken by every risk manager. The direct contract call of Derive is not offered.

`Deposit` takes `recipientAddress` (the account), `amount`, `transactionHash` and `params.network`. The status is `credited` only when exactly one of Derive's records names the transaction and the amount, and the exchange has applied it to the subaccount. It is `pending` until then, when two records match, and for a deposit below the minimum. A deposit that Derive moved to another subaccount fails with `deposit_subaccount_mismatch`. It is `not_found` while Derive's public list has no such deposit. That list keeps a deposit for a limited time only, so for an old deposit `not_found` does not show that it was not credited; the answer's `reason` says so. The session key may not read the account's own deposit history, so check it at Derive.

**Not tried.** No deposit prepared by the broker has been signed, and no address was registered by the broker on mainnet.

#### ModeTrade and WOOFi Pro deposits

`PrepareDeposit` with `cex: "modetrade"` or `"woofipro"` prepares `Vault.depositTo(receiver, data)` on the Orderly Vault, with an exact approval for an ERC-20 and native value for the chain's coin. The `method` is `orderly-vault`. Both are brokers on Orderly Network and use the same contracts.

- **Scope.** Only deposits are covered. Balances, orders and other actions on this exchange are untested and may not work with these settings.
- **Account.** For ModeTrade, `CEX_BROKER_MODETRADE_API_KEY` is an Orderly public key registered to the account (with or without `ed25519:`), `CEX_BROKER_MODETRADE_API_SECRET` is its secret, and `CEX_BROKER_MODETRADE_WALLET_ADDRESS` is the account's wallet address. WOOFi Pro uses the same three with `WOOFIPRO`. Register the account and its key with Orderly under that broker first. The Orderly key is a delegated key, never the wallet's owner key. `Deposit` signs the history request with it.
- **Request.** `symbol` is an asset that Orderly's token list names for the chain. No parameters. `chain` is one of `ETHEREUM`, `OPTIMISM`, `BNB`, `SONIC`, `XLAYER`, `SEI`, `ROBINHOOD`, `MANTLE`, `BASE`, `ADI`, `ARBITRUM`, `AVALANCHE` or `BERACHAIN`; WOOFi Pro also takes `POLYGON`. In sandbox mode both use Orderly's testnet, on `SEPOLIA`, `ARBITRUM_SEPOLIA`, `OPTIMISM_SEPOLIA` or `BASE_SEPOLIA`.
- **Minimum and fee.** The minimum is one unit of Orderly's ledger precision for the asset, and the amount must be a multiple of it. Nothing is taken from the amount. The cross-chain message fee is paid in the chain's coin: it is `credit.nativeFeeAtoms` and part of `call.valueAtoms`. It follows gas prices, so prepare again if the call reverts.
- **Refused.** A key that is not a current key of that account, a chain that Orderly does not list for the broker, a paused Vault, a Vault that disagrees with Orderly's API, and Solana. The Vault caps some tokens; the broker does not read the cap, so a deposit above it reverts.
- **Never transfer a token to the Vault.** It is not credited. Orderly's deposit by transfer to a receiver address is not offered.

`Deposit` takes `recipientAddress` (the account), `amount`, `transactionHash`, `params.network` and optionally `since` (milliseconds, the time of the transaction), which shortens the history read. The status is `credited` only when exactly one record of the account's history matches the transaction, chain, asset and amount, and is `COMPLETED`. It is `pending` while the record is not completed and when two match. When Orderly reports `FAILED` it stays `pending`, with the reason to check before sending again, because Orderly does not say that this is final. It is `not_found` while the history has no such record.

**Not tried.** Confirmation has not been tried against a real reply: the history is private.

#### Extended deposits

`PrepareDeposit` with `cex: "extended"` prepares `PerpSettlement.deposit(token, position, amount, salt)` on Arc, with an exact approval. Its `method` is `perp-settlement-deposit`. The position is the sub-account of the configured API key. The broker has not yet seen Extended's account and history answers for a real account, so send a small amount first.

- **Scope.** Only deposits are covered. Balances, orders and other actions on this exchange are untested and may not work with these settings.
- **Account.** `CEX_BROKER_EXTENDED_API_KEY` is an Extended API key. It is sent only to Extended's `/user/` endpoints. `CEX_BROKER_EXTENDED_WALLET_ADDRESS` is the EVM wallet that owns the key's account. `CEX_BROKER_EXTENDED_API_SECRET` must be set, or the account does not load. The deposit does not use it. Never put the wallet's owner key there.
- **Request.** `chain` is `ARC` (chain 5042). `symbol` is USDC, cirBTC, WETH, EURC or XTEN. No parameters.
- **Minimum and fee.** USDC 5, cirBTC 0.00006, WETH 0.002, EURC 5, XTEN 1. The amount must be a multiple of the contract's quantum for the asset. Extended charges no fee. Arc charges gas in USDC.
- **Sender.** Send the call from the account's own wallet. The contract records the sender as the depositor, and only the depositor can reclaim a deposit.
- **Refused.** Sandbox mode, another chain or asset, an account that is not `ACTIVE` or has no passed wallet compatibility check, an API key of another wallet, a paused or closed asset, an amount above the room left under the contract's cap (`deposit_amount_above_maximum`), and any disagreement between Extended's answers and the contract. CCTP and Starknet routes are not prepared.
- **Never transfer a token to the contract**, and never send it on another chain. It may be lost.

`Deposit` takes `recipientAddress` (the account), `amount`, `transactionHash` and `params.network`. The status is `credited` only when the transaction queued that deposit for the account's position and exactly one Extended record names the transaction, asset and amount, and is `COMPLETED`. It is `pending` while the record is not completed and when two records match. When Extended rejected it, the reason says to check before sending again; the depositor can reclaim a rejected deposit from the contract. It is `not_found` while the chain does not have the transaction or Extended has no record of it. A reverted transaction fails with `deposit_transaction_failed`.

**Not tried.** Confirmation has not been tried against real account or history replies.

#### Paradex deposits

`PrepareDeposit` with `cex: "paradex"` prepares `depositWithMessage(USDC, amount, paraclear, [account])` on the StarkGate bridge on Ethereum, with an exact approval and the bridge's message fee in ETH. Its `method` is `starkgate-deposit`. `account` is the Paradex account of the EVM wallet; the plan's first warning names it.

- **Scope.** Only deposits are covered. Balances, orders and other actions on this exchange are untested and may not work with these settings.
- **Account.** `CEX_BROKER_PARADEX_API_KEY` is the wallet's address. `CEX_BROKER_PARADEX_API_SECRET` is a Paradex read-only token of that account, which you create in Paradex's app. Never put a private key there. `Deposit` needs the token; it expires at the time you chose for it. `PrepareDeposit` sends it nowhere.
- **Which wallets.** Only an account that Paradex derives from the wallet address (sign-in with Ethereum) can be verified. **A wallet with an older account, whose Starknet key is derived from a signature, is refused** with `deposit_account_unknown`; most wallets in a sample of the bridge's recent senders had one. So is a wallet that has not signed in to Paradex yet, and one that no longer owns its deployed account.
- **Request.** `symbol` is `USDC` and `chain` is `ETHEREUM` (`SEPOLIA` in sandbox mode). No parameters. Any wallet may send the call.
- **Minimum, maximum and fee.** No minimum is documented. At most 500,000 USDC at once. The message fee is `credit.nativeFeeAtoms` and `call.valueAtoms`; it is not returned.
- **Never transfer USDC to the bridge.** It is not credited.

`Deposit` takes `recipientAddress` (the wallet), `amount`, `transactionHash`, `params.network` and optionally `since`. It checks that the token is of the wallet's account and reads its transfers. The status is `credited` only when exactly one transfer names the transaction and the amount, and is `COMPLETED`. When Paradex reports `FAILED` it stays `pending`, with the reason to check before sending again, because Paradex says a failed deposit can be retried.

**Not tried.** No deposit has been signed. Confirmation has not been tried against a real reply, so it is not confirmed that a read-only token may read transfers or that a transfer names the Ethereum transaction.

#### Hibachi deposits

`PrepareDeposit` with `cex: "hibachi"` prepares `deposit(account, 1, amount, 0)` on Hibachi's contract on Arbitrum, with an exact approval. Its `method` is `hibachi-deposit`.

- **Scope.** Only deposits are covered. Balances, orders and other actions on this exchange are untested and may not work with these settings.
- **Account.** For a wallet account only. `CEX_BROKER_HIBACHI_API_KEY` is its API key and `CEX_BROKER_HIBACHI_ACCOUNT_ID` its account id (`_1`, `_2` and so on for further accounts). `CEX_BROKER_HIBACHI_API_SECRET` is the Hibachi account's own ECDSA private key, and `CEX_BROKER_HIBACHI_WALLET_ADDRESS` is that key's address, which is credited. This is not the key of the wallet that owns the account, but it can authorise withdrawals from the Hibachi account.
- **Proof of the account.** The account's history must hold a completed contract deposit to that address. Make the first deposit in Hibachi's app.
- **Request.** `symbol` is `USDT` and `chain` is `ARBITRUM`. No parameters. No testnet.
- **Minimum and fee.** The amount must exceed twice Hibachi's published deposit fee. Only the last ten completed history entries are tried as proof.
- **Refused.** An inactive, frozen or switched-off contract, another asset or chain, and an exchange-managed account.
- **Other actions.** Balances, orders, transfers and withdrawals fail as not supported. CCXT has no streaming client for Hibachi, so subscriptions fail too.

`Deposit` takes `recipientAddress` (the account), `amount`, `transactionHash` and `params.network`. The status is `credited` only when exactly one entry of the history names the transaction and the amount, and is `completed`, and the transaction is one contract deposit to the account. An entry that is `rejected` or `failed` stays `pending`, with the reason to check before sending again.

**Not tried.** No deposit has been signed. Confirmation has not been tried against a real reply of the history.

#### Derive accounts and contract orders

> Since 0.5.1. Tested on Derive testnet: option and perpetual orders, shorts, reduce-only closes, post-only, a resting order and its cancel, and lookup.

A Derive account is the owner's wallet address, a session key and one subaccount. Create the session key at Derive, limited to order book trading, with a short expiry and an IP allowlist. Never configure the wallet's owner key; the broker refuses to start with it.

Leave out the session key's withdraw and transfer scopes. The broker refuses both itself, but a key with those scopes can move the subaccount's funds when used directly. On testnet, a key without them could still place, cancel and look up orders and read balances and positions, and Derive refused its withdrawals and transfers (`14031`).

```env
CEX_BROKER_DERIVE_API_KEY=0x...        # owner's wallet address
CEX_BROKER_DERIVE_API_SECRET=0x...     # session private key
CEX_BROKER_DERIVE_SUBACCOUNTID=12345
```

The owner, key and subaccount cannot be changed by a request, and caller-supplied credentials are ignored. `Call`, `Withdraw`, `FetchDepositAddresses`, `InternalTransfer` and `SetPerpConfigState` are refused, and so are BALANCE and ORDERS subscriptions. `PrepareDeposit` and `Deposit` are allowed; see [Derive deposits](#derive-deposits). A deposit is credited to the owner's address.

`CreateOrder` on Derive names one option or perpetual in the request's `symbol` (for example `ETH/USDC:USDC-261225-3000-P` or `ETH/USDC:USDC`). Its payload has only these fields:

| Field | Meaning |
| --- | --- |
| `side` | `buy` or `sell`. A sell may open a short |
| `amountBase`, `price` | Decimal strings, on the contract's amount step and tick size. They are refused, not rounded |
| `maxFee` | Most you will pay in fees, in USDC per unit of the base asset. Derive refuses a value below its own minimum (`order_rejected: 11023`); on testnet an ETH option needed about 6, the perpetual less than 1 |
| `timeInForce` | `GTC`, `IOC`, `FOK` or `PO`. A `GTC` or `PO` order ends after 7 days at the latest |
| `clientOrderId` | 1 to 64 characters; use a unique one for each order |
| `reduceOnly` | Optional, `"true"` or `"false"`. Only with `IOC` or `FOK`. A reduce-only order that would grow the position returns `order_outcome_unknown` |

| Result | Meaning |
| --- | --- |
| `order_rejected` | The venue refused the order |
| `order_outcome_unknown` | The order may exist. Look it up; do not resend it |
| `order_not_submitted` | The order was not sent |

An `IOC` or `FOK` order that finds nothing to match is `order_rejected` (`11009`); Derive keeps no order for it.

Look up an order with `GetOrderDetails` and either `orderId`, or `clientOrderId` with `since` (milliseconds, before the order was sent). `order_not_observed` does not mean the order was not placed. `client_order_id_ambiguous` and `order_lookup_incomplete` return no order. On testnet a finished order could be found by `clientOrderId` within 4 seconds, and `GetPerpConfigState` showed a fill after a few seconds.

The broker does not limit leverage, short exposure or premium. Use a dedicated subaccount that holds no more than you accept losing. See [order policy](POLICY.md#contract-orders) for what the policy does.

Set `CEX_BROKER_SANDBOX_MODE=true` for Derive testnet. It applies to every configured exchange.

#### Perp configuration actions

Two capability-gated actions complement `Action.Call`:

| Action | Value | Requires CCXT | Purpose |
| -------- | ------- | --------------- | --------- |
| `GetPerpConfigState` | `14` | `fetchPositions` | Read positions and per-symbol leverage/margin mode |
| `SetPerpConfigState` | `15` | `setLeverage` | Set leverage (and margin mode) for a symbol |
| `FetchMarketRules` | `16` | `loadMarkets` | Read typed spot execution constraints for one pair |
| `Batch` | `17` | Action-specific | Execute an allowlisted sequence of read-only actions |

`GetPerpConfigState` payload: optional `symbol`, optional `params` (JSON). CCXT's estimates for position fields the exchange leaves out, such as `liquidationPrice`, are not returned.

`SetPerpConfigState` payload: `symbol`, `leverage`, optional `marginMode` (`cross` | `isolated`), optional `params`.

Exchanges without the required capability return gRPC `UNIMPLEMENTED`. Use `Action.Call` for other perp operations (`transfer`, `addMargin`, `closePosition`, etc.).

**Metrics (OpenTelemetry)**: Metrics are exported via OTLP. If neither `OTEL_EXPORTER_OTLP_ENDPOINT` nor `CEX_BROKER_OTEL_HOST` (or legacy `CEX_BROKER_CLICKHOUSE_HOST`) is set, metrics are disabled. When enabled, the broker sends metrics to the configured OTLP endpoint (e.g. an OpenTelemetry Collector).

### Policy Configuration

Configure trading policies in `policy/policy.json`.

- **Full reference**: see `POLICY.md` (supported options, matching rules, reload behaviour, and troubleshooting)
- **Example policy**: `policy/policy.json`
- **Treasury corridor example**: `policy/policy.binance-mexc-usdc-bep20.example.json`
  permits only USDC over the normalized BNB/BSC/BEP20 network between Binance
  and MEXC; use explicit ceremony-time overrides for non-default acquired-asset
  transfers.

```json
{
  "withdraw": {
    "rule": [
      {
        "exchange": "BINANCE",
        "network": "BEP20",
        "whitelist": ["0x9d467fa9062b6e9b1a46e26007ad82db116c67cb"]
      },
      {
        "exchange": "BINANCE",
        "network": "ARBITRUM",
        "whitelist": ["0x9d467fa9062b6e9b1a46e26007ad82db116c67cb"]
      }
    ]
  },
  "deposit": {},
  "order": {
    "rule": {
      "markets": [
        "BINANCE:ARB/USDT",
        "BYBIT:ARB/USDC",
        "BINANCE:ETH/USDT",
        "BINANCE:BTC/ETH"
      ],
      "limits": [
        { "from": "USDT", "to": "ETH", "min": 1, "max": 100000 }
      ]
    }
  }
}
```

## 🚀 Usage

### Starting the Server

```bash
# Using the CLI (recommended)
bun run start-broker --policy policy/policy.json --port 8086 --whitelist 127.0.0.1 192.168.1.100

# Development mode
bun run start

# Production build
bun run build
node ./dist/commands/cli.js
```

### CLI Options

```bash
cex-broker --help

Options:
  -p, --policy <path>                    Policy JSON file (required)
  --port <number>                        Port number (default: 8086)
  --bind-host <ip>                       gRPC bind host (default: 0.0.0.0)
  -w, --whitelist <addresses...>         IPv4 address whitelist (space-separated list)
```

### gRPC Bind Host

Set `--bind-host <ip>` or `CEX_BROKER_GRPC_BIND_HOST` to choose the local address on which gRPC listens.
The CLI flag takes precedence over the environment variable.
If neither is set, gRPC listens on all IPv4 interfaces (`0.0.0.0`), as before.
Use `127.0.0.1` for IPv4 loopback only or `::1` for IPv6 loopback only.
Use a bare IP address without brackets, a port, or a zone ID.
An invalid value is rejected at startup.

The bind host sets where gRPC listens.
The IP allowlist (`--whitelist`) controls which client addresses may make RPCs on that listener.
Changing the bind host does not change the IP allowlist.

### Available Scripts

```bash
# Start the server
bun run start

# Start broker server (development)
bun run start-broker

# Build for production
bun run build
bun run build:ts

# Run tests
bun test

# Generate protobuf types
bun run proto-gen

# Format code
bun run format

# Lint code
bun run lint
bun run lint:fix

# Check code (format + lint)
bun run check
bun run check:fix
```

## 📡 API Reference

The service exposes a gRPC interface with two main methods:

### ExecuteAction

Execute trading operations on supported exchanges.

**Request:**

```protobuf
message ActionRequest {
  Action action = 1;                        // The action to perform
  map<string, string> payload = 2;          // Parameters for the action
  string cex = 3;                           // CEX identifier (e.g., "binance", "bybit")
  string symbol = 4;                        // Trading pair symbol if needed
}
```

**Response:**

```protobuf
message ActionResponse {
  string result = 1;                        // JSON string of the result data
  reserved 2;                               // A field of earlier versions
  reserved "proof";
}
```

**Available Actions:**

- `NoAction` (0): No operation
- `Deposit` (1): Confirm deposit transaction. See [Hyperliquid deposits](#hyperliquid-deposits) and the section of each venue after [Perpetual DEX deposit status](#perpetual-dex-deposit-status).
- `Withdraw` (2): Withdraw funds
- `CreateOrder` (3): Create a new order
- `GetOrderDetails` (4): Get order information
- `CancelOrder` (5): Cancel an existing order
- `FetchBalances` (6): Get account balances. Supports `balanceType`: "free", "used", "total" (defaults to "total").
- `FetchDepositAddresses` (7): Get deposit addresses for a token/network. For Hyperliquid it returns a deposit method, not an address.
- `FetchTicker` (8): Get ticker information
- `FetchCurrency` (9): Get `cex-transfer-network-evidence/v1` for one asset and required network.
- `Call` (10): Generic method invocation on the underlying broker instance. Provide `functionName`, optional `args` array, and optional `params` object. This action is not batchable.
- `FetchAccountId` (11): Get the selected account identifier.
- `FetchFees` (12): Get authenticated `cex-trading-fee-evidence/v1` for one slash-delimited spot pair.
- `InternalTransfer` (13): Transfer between configured exchange accounts.
- `GetPerpConfigState` (14): Read positions and leverage/margin configuration.
- `SetPerpConfigState` (15): Change leverage/margin configuration.
- `FetchMarketRules` (16): Get `cex-market-rule-evidence/v1` for one active spot pair.
- `Batch` (17): Execute up to 32 registry-approved read-only child actions sequentially, with a 256 KiB encoded request limit.
- `ValidateAction` (18): Check an order, withdrawal or deposit-address request without acting on it.
- `PrepareDeposit` (19): Get the `venue-deposit/v1` steps of a deposit that needs more than a simple transfer. See [Prepare a deposit](#prepare-a-deposit).

#### Order Book Call Methods

`Call` also supports broker-defined order-book methods for HB strategy compatibility. These methods use the `method` payload field and return JSON in `ActionResponse.result`.

```typescript
// Discover order-book capability
const capabilityRequest = {
  action: 10, // Call
  cex: "mexc",
  symbol: "ARB/USDT",
  payload: {
    method: "fetch_order_book_capability",
    depthLimit: "100",
    constructionMode: "sampled_top_n_snapshot"
  }
};

// Fetch current top-N order-book snapshot
const snapshotRequest = {
  action: 10, // Call
  cex: "binance",
  symbol: "BTC/USDT",
  payload: {
    method: "fetch_order_book_snapshot",
    depthLimit: "100"
  }
};

// Request historical sampled snapshots
const historicalRequest = {
  action: 10, // Call
  cex: "mexc",
  symbol: "ARB/USDT",
  payload: {
    method: "fetch_historical_order_book_snapshots",
    start: "2026-06-02T00:00:00Z",
    end: "2026-06-02T00:01:00Z",
    cadence: "1s",
    depthLimit: "100",
    constructionMode: "sampled_top_n_snapshot"
  }
};
```

Current snapshot responses include top-level `bids` and `asks` arrays plus metadata:

```json
{
  "bids": [[100.0, 1.0]],
  "asks": [[101.0, 2.0]],
  "timestamp": 1760000000000,
  "receivedTimestamp": 1760000000100,
  "exchange": "binance",
  "symbol": "BTC/USDT",
  "sequence": 123,
  "depthLimit": 100
}
```

If historical sampled top-N depth is unavailable, the broker returns a typed unsupported result instead of a gRPC transport failure:

```json
{
  "exchange": "mexc",
  "symbol": "ARB/USDT",
  "unsupported": true,
  "unsupportedReason": "historical_order_book_provider_unsupported"
}
```

Capability responses are conservative: current snapshot and live stream support reflect available broker/provider methods, historical sampled top-N support is only true when implemented for the requested parameters, and exact L2 reconstruction remains false until a validated snapshot-plus-delta reconstruction path exists.

**Example Usage:**

```typescript
// Fetch total balances (default)
const totalBalancesRequest = {
  action: 6, // FetchBalances
  payload: { type: "spot" }, // default is spot if omitted
  cex: "binance"
};

// Fetch free balances
const freeBalancesRequest = {
  action: 6, // FetchBalances
  payload: { balanceType: "free", type: "spot" },
  cex: "binance"
};

// Fetch used balances
const usedBalancesRequest = {
  action: 6, // FetchBalances
  payload: { balanceType: "used", type: "spot" },
  cex: "binance"
};

// Create order
const orderRequest = {
  action: 3, // CreateOrder
  payload: {
    orderType: "limit",
    amount: "0.001",
    fromToken: "BTC",
    toToken: "USDT",
    price: "50000"
  },
  cex: "binance",
  symbol: "BTC/USDT"
};

// Fetch deposit addresses
const depositAddressRequest = {
  action: 7, // FetchDepositAddresses
  payload: {
    chain: "BEP20"
  },
  cex: "binance",
  symbol: "USDT"
};

// Fetch one transfer-network fact (breaking hard-cut contract)
const fetchCurrencyRequest = {
  action: 9, // FetchCurrency
  payload: { network: "BEP20" },
  cex: "mexc",
  symbol: "USDC"
};

// Fetch authenticated account commission for one pair
const fetchFeesRequest = {
  action: 12, // FetchFees
  payload: {},
  cex: "mexc",
  symbol: "ARB/USDC"
};

// Fetch typed market rules for one pair
const fetchMarketRulesRequest = {
  action: 16, // FetchMarketRules
  payload: {},
  cex: "mexc",
  symbol: "ARB/USDC"
};

// Batch independent read-only actions. `requests` is a JSON string because
// ActionRequest.payload remains map<string, string>.
const batchRequest = {
  action: 17, // Batch
  cex: "mexc",
  symbol: "",
  payload: {
    requests: JSON.stringify([
      { id: "fees", action: 12, symbol: "ARB/USDC", payload: {} },
      { id: "rules", action: 16, symbol: "ARB/USDC", payload: {} },
      {
        id: "network",
        action: 9,
        symbol: "USDC",
        payload: { network: "BEP20" }
      }
    ])
  }
};
```

#### Read-only batch and venue evidence contracts

`Batch` inherits the outer exchange and credential/account selection. Children
cannot override routing. The v1 batchable set is `FetchBalances`, `FetchTicker`,
`FetchCurrency`, `FetchAccountId`, `FetchFees`, `GetPerpConfigState`, and
`FetchMarketRules`. `Call`, order/transfer actions, deposit discovery,
configuration writes, nested batches, batches over 32 children, and encoded
`payload.requests` values over 256 KiB are rejected before any child runs.
Structurally invalid batches return gRPC `INVALID_ARGUMENT`; runtime child
failures remain in an outer-`OK` `cex-broker-action-batch/v1` envelope with the
same gRPC status as the corresponding unary call.

`FetchFees` no longer accepts token-only symbols, `includeAllFees`, or
`includeFundingFees`. It uses authenticated `fetchTradingFee` and never treats
`loadMarkets`, market maker/taker defaults, or `broker.fees` as account
commission. `FetchCurrency` requires one network and no longer returns an
unscoped raw currency object.
Its `withdrawalPrecision` is the selected network's observed precision in
decimal places, or `null` when unavailable or unsupported. The broker normalizes
non-negative integer counts and exact power-of-ten increments; it never substitutes
currency-level precision. This observation supports precision-change warnings,
not automatic changes to an operator's configured withdrawal precision.

These facts have distinct authority:

- account commission is the selected account's current maker/taker schedule;
- realized fill commission belongs to executed trade/fill records;
- transfer-network fees are inventory-movement costs;
- Maker DEX venue-fee revenue is protocol liquidity-provider revenue.

Each successful evidence result has its own observation timestamp and canonical
source digest. The broker does not fabricate historical effective intervals or
coerce observed pair values to an expected fee profile.

A batch response preserves each action-specific JSON result string:

```json
{
  "schemaVersion": "cex-broker-action-batch/v1",
  "responses": [
    {
      "id": "fees",
      "action": 12,
      "symbol": "ARB/USDC",
      "response": {
        "result": "{\"schemaVersion\":\"cex-trading-fee-evidence/v1\"}"
      },
      "error": null
    }
  ]
}
```

### Subscribe (Streaming)

Real-time streaming of market data and account updates.

**Request:**

```protobuf
message SubscribeRequest {
  string cex = 1;                          // CEX identifier
  string symbol = 2;                        // Trading pair symbol
  SubscriptionType type = 3;                // Type of subscription
  map<string, string> options = 4;          // Additional options (e.g., timeframe)
}
```

**Response Stream:**

```protobuf
message SubscribeResponse {
  string data = 1;                         // JSON string of the streaming data
  int64 timestamp = 2;                     // Unix timestamp
  string symbol = 3;                       // Trading pair symbol
  SubscriptionType type = 4;               // Type of subscription
}
```

**Available Subscription Types:**

- `NO_ACTION` (0): Compatibility default; resolved to `ORDERBOOK`
- `ORDERBOOK` (1): Real-time order book updates
- `TRADES` (2): Live trade feed
- `TICKER` (3): Ticker information updates
- `OHLCV` (4): Candlestick data (configurable timeframe)
- `BALANCE` (5): Account balance updates
- `ORDERS` (6): Order status updates

For backward compatibility, omitted, `NO_ACTION`, or invalid subscription type values are resolved to `ORDERBOOK`.

For Binance spot account streams, `BALANCE` and `ORDERS` use Binance's WebSocket API user-data subscription (`userDataStream.subscribe.signature`). They use the broker account selected by request metadata and do not rely on the retired Spot listenKey REST lifecycle.

**Example Usage:**

```typescript
// Subscribe to orderbook updates
const orderbookRequest = {
  cex: "binance",
  symbol: "BTC/USDT",
  type: 1, // ORDERBOOK
  options: {
    depthLimit: "100"
  }
};

// Subscribe to OHLCV with custom timeframe
const ohlcvRequest = {
  cex: "binance",
  symbol: "BTC/USDT",
  type: 4, // OHLCV
  options: {
    timeframe: "1h"
  }
};
```

## 🔒 Security

### IP Authentication

All API calls require IP authentication. Configure allowed IPs via CLI or broker initialization:

```bash
# Via CLI
cex-broker --policy policy.json --whitelist 127.0.0.1 192.168.1.100

# Via code
const config = {
  port: 8086,
  whitelistIps: [
    "127.0.0.1", // localhost
    "::1",       // IPv6 localhost
    "192.168.1.100", // Your allowed IP
  ]
};
```

### Secondary Broker Support

For high-availability, load balancing and compartmentalized capital management, **you can configure multiple API keys per exchange**:

```env
# Primary keys
CEX_BROKER_BINANCE_API_KEY=primary_key
CEX_BROKER_BINANCE_API_SECRET=primary_secret

# Secondary keys (numbered)
CEX_BROKER_BINANCE_API_KEY_1=secondary_key_1
CEX_BROKER_BINANCE_API_SECRET_1=secondary_secret_1
CEX_BROKER_BINANCE_API_KEY_2=secondary_key_2
CEX_BROKER_BINANCE_API_SECRET_2=secondary_secret_2
```

To use secondary brokers, include the `use-secondary-key` metadata in your gRPC calls:

```typescript
const metadata = new grpc.Metadata();
metadata.set('use-secondary-key', '1'); // Use secondary broker 1
metadata.set('use-secondary-key', '2'); // Use secondary broker 2
```

### Routed Withdraws Via Master

The broker can now orchestrate a routed withdraw for exchanges that require:

1. moving funds from a sub-account to a master account
2. executing the external withdraw from the master account

Current support:

- `binance`: supported
- other exchanges: not yet supported; the broker falls back to a normal direct withdraw

#### Configurer guide

From the operator's perspective, the simplest setup is:

1. configure the master account as the primary account for that exchange
2. configure each sub-account as a numbered secondary account
3. keep using normal withdraw policy rules in `policy.json`
4. set routed-withdraw fields in the request payload when you want this behavior

Minimal Binance example:

```env
# Master account
CEX_BROKER_BINANCE_API_KEY=master_key
CEX_BROKER_BINANCE_API_SECRET=master_secret

# Optional but recommended for clarity
CEX_BROKER_BINANCE_ROLE=master

# Sub-account used as the source of funds
CEX_BROKER_BINANCE_API_KEY_1=subaccount_key_1
CEX_BROKER_BINANCE_API_SECRET_1=subaccount_secret_1

# Optional but recommended for clarity
CEX_BROKER_BINANCE_ROLE_1=subaccount
```

Example withdraw payload:

```json
{
  "recipientAddress": "0x1234...",
  "amount": "25",
  "chain": "ARBITRUM",
  "routeViaMaster": "true",
  "sourceAccount": "secondary:1",
  "masterAccount": "primary"
}
```

Recommended operational model:

- make `primary` the exchange master account
- use `secondary:N` for sub-accounts that hold funds or trade independently
- only set `routeViaMaster=true` when the exchange requires master-executed withdrawals

#### Meaning of `sourceAccount` and `masterAccount`

- `sourceAccount`: the account that currently holds the funds
- `masterAccount`: the account that should perform the final external withdraw

Accepted selector values:

- `primary`
- `secondary:1`, `secondary:2`, ...
- `current` for `sourceAccount`, which means "whatever account was selected by metadata or by default"

#### Purpose of `role`, `uid`, `email`, and `subAccountId`

These fields are **not all required today**, and for the current Binance implementation they are mostly future-proofing rather than something you must configure immediately.

- `role`: broker-level intent. This is the useful one today. It marks an account as `master` or `subaccount` and makes configuration easier to audit.
- `email`: exchange-specific sub-account identifier. Some exchanges identify sub-accounts by email rather than by API key relationship.
- `subAccountId`: exchange-specific sub-account identifier used by APIs that require an explicit account id.
- `uid`: exchange-specific account/user identifier required by some transfer APIs.

If you enforce the convention that **primary is always the master account**, then yes, `uid`, `email`, and `subAccountId` are redundant for the current Binance flow.

They still exist for two reasons:

- to support future exchange adapters where API keys alone are not enough to identify the transfer source or destination
- to make the broker config model stable now instead of redesigning it later per exchange

Practical rule:

- for Binance today, configure `primary` as master and `secondary:N` as sub-accounts; `role` is optional but recommended
- you do not need `uid`, `email`, or `subAccountId` unless a future exchange adapter requires them

#### Does deposit require the same setup?

Usually no.

Deposits are different from withdrawals:

- withdrawals may require a master account to authorize the external transfer
- deposits usually just require fetching the deposit address for the account or sub-account you want to receive funds

So the normal approach is:

- deposit directly to the intended target account or sub-account
- only do an internal transfer afterward if funds landed in the wrong internal account for your workflow

### API Key Management

- Store API keys securely in environment variables
- Use read-only API keys when possible
- Regularly rotate API keys
- Monitor API usage and set appropriate rate limits
- Use secondary brokers for redundancy and load distribution

## 📊 OpenTelemetry Metrics

The broker exports metrics via **OpenTelemetry (OTLP)** for monitoring and analytics. Metrics are collected for:

- **ExecuteAction requests**: Request counts, success/failure rates, latency histograms
- **Subscribe streams**: Subscription counts, duration, error rates
- **Action-specific metrics**: Tagged by action type, CEX, and symbol

### Metrics (OTLP)

The following metrics are exported as OTLP counters and histograms:

- `execute_action_requests_total` (counter): Total ExecuteAction requests
- `execute_action_success_total` (counter): Successful ExecuteAction requests
- `execute_action_errors_total` (counter): Failed ExecuteAction requests
- `execute_action_duration_ms` (histogram): ExecuteAction latency
- `cex_market_action_executions_total` (counter): CreateOrder/GetOrderDetails execution telemetry events, tagged by action, exchange, account label, symbol, side, order type, status, and result
- `cex_market_action_requested_quantity` (histogram): Requested base quantity when known
- `cex_market_action_requested_notional` (histogram): Requested notional from payload amount * price when known
- `cex_market_action_executed_base_quantity` (histogram): Executed base quantity reported by the exchange
- `cex_market_action_executed_quote_quantity` (histogram): Executed quote quantity/cost reported by the exchange
- `cex_market_action_average_execution_price` (histogram): Exchange-reported or derived average execution price
- `cex_market_action_filled_amount` (histogram): Filled amount reported by the exchange
- `cex_market_action_remaining_amount` (histogram): Remaining amount reported by the exchange
- `cex_market_action_fee_amount` (histogram): Fee amount when provided by the exchange
- `cex_market_action_fee_rate` (histogram): Fee rate when provided by the exchange
- `subscribe_requests_total` (counter): Total Subscribe requests
- `subscribe_errors_total` (counter): Failed Subscribe requests
- `subscribe_duration_ms` (histogram): Subscribe stream duration

General request metrics include attributes such as `action`, `cex`, `symbol`, `error_type`, and `service`. Market-action execution metrics intentionally use low-cardinality attributes only: `action`, `cex`, `account`, `symbol`, `side`, `order_type`, `status`, `result`, and `service`.

### Market Action Accounting Telemetry

Every successful `CreateOrder` response, successful `GetOrderDetails` response, rejected order response, and failed create-order attempt emits a structured log event named `cex_market_action_execution`. The event includes the low-cardinality metric attributes above plus join identifiers and accounting values:

- Join identifiers: `orderId`, `clientOrderId`, `idempotencyId`, `makerActionId`
- Execution values: requested quantity/notional, executed base quantity, executed quote quantity/cost, average execution price, filled amount, remaining amount, fee amount, fee currency, fee rate
- Timing: exchange timestamp when present and broker observed timestamp

Use metrics for aggregations and alerts. For the durable execution audit trail, the broker archives every order lifecycle event to `broker_execution.order_events` (and pre-order top-of-book to `broker_execution.market_metadata_snapshots`) through the **archive forwarder** — the same HTTP `/archive` → ClickHouse path used for `market_data.*`. Set `CEX_BROKER_ARCHIVE_ENABLED=true`, an explicit HTTP(S) `CEX_BROKER_ARCHIVE_FORWARDER_URL`, and a writable durable JSONL path in `CEX_BROKER_ARCHIVE_DEAD_LETTER_PATH`; startup fails if either required sink configuration is missing or invalid. In production, that path must be on persistent writable storage or a mounted volume rather than the container's ephemeral filesystem. Queue shedding, rows that remain undeliverable during shutdown, and batches the forwarder rejected on every attempt are written to that loss journal with their original `{table,row}` payload before being discarded. Replay them with `bun run archive:loss:replay --journal <path>`, which re-posts through the forwarder and reports a per-entry verdict; it is idempotent across reruns, never modifies the journal, and only archives it once every entry is terminal and the operator asserts `--broker-stopped`. When the journal lives on an encrypted enclave mount (SGX deployments), its host-side bytes are sealed ciphertext the replay tool cannot read; set `CEX_BROKER_ARCHIVE_DEAD_LETTER_EXPORT_PATH` to a path on a plain (untrusted) mount and the broker exports a boot-time plaintext snapshot of the journal there, with an adjacent `.sha256` receipt whose digest is also logged from inside the enclave for integrity comparison. The export and receipt are published as a durable pair. A completed pair is left untouched; an export with a missing or malformed receipt fails startup instead of being silently reused. Remove both files to request a fresh snapshot. Setting `CEX_BROKER_ARCHIVE_OTEL_LOGS_ENABLED=true` additionally mirrors execution rows to OTel logs for observability, but OTel is never the archive sink of record. Analysts join Maker action rows to `broker_execution.order_events` using `maker_action_id`, `idempotency_id`, `client_order_id`, or the exchange `order_id`, then compare Maker propAMM execution price against `average_execution_price` and fees. Failed CreateOrder rows keep bounded exchange error detail in `error_message`; their telemetry-shaped `payload_json`, metrics, and ordinary telemetry logs remain redacted. The broker does not emit raw exchange payloads, API keys, secrets, or credentials in telemetry fields.

### User-stream health archive contract

`broker_stream_health.snapshots` is a dedicated, source-authoritative archive path for the configured-account user-stream registry. The publisher must emit every active stream for one registry revision in one batch; retired entries may remain as explicit lifecycle evidence. The forwarder verifies total and active counts, unique normalized stream identities, and one recomputed `batch_id` before making one ClickHouse write. It records connection state, authentication and received-event watermarks, counters, and explicit failure kinds; a quiet event-driven stream is represented by `last_received_at = NULL`, not by missing health data. Failure reasons are bounded diagnostics and are redacted before storage; state, failure kind, and traffic mode remain the machine-readable fields.

The archive forwarder must be a single active deployment for this table. Replays are accepted only when the whole batch is already present with the same canonical hashes. A partial batch, a same-id different payload, or more than one existing hash for an ID is persisted to `broker_stream_health.replay_conflicts` and the candidate batch is rejected. Readers must deduplicate exact race duplicates by `(snapshot_id, payload_sha256)` and treat more than one hash for one `snapshot_id` as an integrity incident rather than selecting a winner. Neither health table has a TTL.

### Telemetry Test Harness

Order telemetry tests use `test/order-telemetry-fixtures.ts` to run the real gRPC server with mocked CCXT exchanges. The fixture can simulate create-order responses, order-detail responses, partial fills, rejected orders, failed create-order calls, and fee/no-fee exchange payloads without live credentials.

Run only the focused telemetry suite:

```bash
bun test test/order-telemetry.test.ts
```

To extend coverage for another exchange response shape, add a mocked CCXT order object to `createOrderExchangeFixture` usage in `test/order-telemetry.test.ts` and assert the captured `CapturingOtelMetrics` calls.

### Setting Up Metrics

1. **Run an OTLP receiver** (e.g. [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/)):
   - Default endpoint: `http://localhost:4318/v1/metrics`
   - To store in ClickHouse or other backends, use the appropriate exporter in the collector pipeline (e.g. [ClickHouse exporter](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/exporter/clickhouseexporter)).

2. **Configure the broker**:
   - Set `OTEL_EXPORTER_OTLP_ENDPOINT` (e.g. `http://localhost:4318`) or use `CEX_BROKER_OTEL_HOST` (and optional `CEX_BROKER_OTEL_PORT`, `CEX_BROKER_OTEL_PROTOCOL`). Legacy `CEX_BROKER_CLICKHOUSE_*` env vars are also supported.

3. Metrics are pushed periodically to the configured endpoint; no database schema is created by the broker (handled by the collector/backend).

## 🏗️ Architecture

### Project Structure

```
exchange-broker/
├── src/                    # Source code
│   ├── cli.ts             # CLI entry point
│   ├── client.dev.ts      # Development client
│   ├── commands/          # CLI commands
│   │   └── start-broker.ts # Broker startup command
│   ├── handlers/          # RPC dispatch (execute-action, subscribe)
│   ├── helpers/           # Domain utilities (shared/, grpc/, order-book, …)
│   │   ├── index.ts       # Broker pool and policy helpers
│   │   ├── shared/        # Cross-cutting guards and errors
│   │   ├── grpc/          # Payload validation and status mapping
│   │   └── logger.ts      # Logging configuration
│   ├── index.ts           # Main broker class
│   ├── proto/             # Service definition (types are generated here)
│   │   └── node.proto
│   ├── server.ts          # gRPC wiring only (delegates to handlers/)
│   └── types.ts           # TypeScript type definitions
├── policy/                # Policy configuration
│   └── policy.json        # Trading and withdrawal rules
├── scripts/               # Build scripts
│   └── patch-protobufjs.js # Protobuf patching script
├── test/                  # Test files
├── patches/               # Dependency patches
├── examples/              # Example usage
│   └── kraken-orderbook-demo.ts
├── build.ts               # Build configuration
├── proto-gen.sh           # Proto generation script
├── test-setup.ts          # Test setup
├── tsconfig.json          # TypeScript configuration
├── biome.json             # Code formatting/linting
├── bunfig.toml            # Bun configuration
└── package.json           # Dependencies and scripts
```

### Core Components

- **CEXBroker**: Main broker class that manages exchange connections and policy enforcement
- **Policy System**: Real-time policy validation and enforcement
- **gRPC Server**: High-performance RPC interface with streaming support
- **CCXT Integration**: Unified access to 100+ cryptocurrency exchanges
- **Secondary Broker Management**: Load balancing and redundancy support

## 🧪 Development

### Adding New Exchanges

The broker automatically supports all exchanges available in CCXT. To add a new exchange:

1. Add your API credentials to environment variables:

   ```env
   CEX_BROKER_<EXCHANGE>_API_KEY=your_api_key
   CEX_BROKER_<EXCHANGE>_API_SECRET=your_api_secret
   ```

2. Update policy configuration if needed for the new exchange

3. The broker will automatically detect and initialize the exchange

### Using Secondary Brokers

Secondary brokers provide redundancy and load balancing:

1. Configure secondary API keys:

   ```env
   CEX_BROKER_BINANCE_API_KEY_1=secondary_key_1
   CEX_BROKER_BINANCE_API_SECRET_1=secondary_secret_1
   ```

2. Use secondary brokers in your gRPC calls:

   ```typescript
   const metadata = new grpc.Metadata();
   metadata.set('use-secondary-key', '1'); // Use secondary broker
   ```

### Querying Supported Networks

To understand which networks each exchange supports for deposits and withdrawals, you can query the exchange's currency information:

```typescript
import ccxt from 'ccxt';

// Initialize the exchange (no API keys needed for public data)
const exchange = new ccxt.binance(); // or any other exchange like ccxt.bybit()

// Fetch all currencies and their network information
const currencies = await exchange.fetchCurrencies();

// Example: Check USDT networks on Binance
const usdtInfo = currencies['USDT'];
console.log("USDT Networks on Binance:");
console.log(usdtInfo?.networks);

// Example output:
// {
//   'BEP20': {id: 'BSC', network: 'BSC', active: true, deposit: true, withdraw: true, fee: 1.0},
//   'ETH': {id: 'ETH', network: 'ETH', active: true, deposit: true, withdraw: true, fee: 15.0},
//   'TRC20': {id: 'TRX', network: 'TRX', active: true, deposit: true, withdraw: true, fee: 1.0}
// }

// Check all available currencies
for (const [currency, info] of Object.entries(currencies)) {
  if ('networks' in info) {
    console.log(`\n${currency} networks:`);
    for (const [network, networkInfo] of Object.entries(info.networks)) {
      console.log(`  ${network}:`, networkInfo);
    }
  }
}
```

**Common Network Identifiers:**

- `BEP20` / `BSC`: Binance Smart Chain
- `ETH` / `ERC20`: Ethereum
- `TRC20`: Tron
- `ARBITRUM`: Arbitrum One
- `POLYGON`: Polygon
- `AVALANCHE`: Avalanche C-Chain
- `OPTIMISM`: Optimism

**Using this information in your policy:**

```json
{
  "withdraw": {
    "rule": [
      {
        "exchange": "BINANCE",
        "network": "BEP20",
        "whitelist": ["0x9d467fa9062b6e9b1a46e26007ad82db116c67cb"]
      },
      {
        "exchange": "BINANCE",
        "network": "ARBITRUM",
        "whitelist": ["0x9d467fa9062b6e9b1a46e26007ad82db116c67cb"]
      }
    ]
  }
}
```

### Testing

```bash
# Run all tests
bun test

# Run tests with watch mode
bun test --watch

# Run tests with coverage
bun test --coverage
```

### Code Quality

```bash
# Format code
bun run format

# Lint code
bun run lint

# Check code (format + lint)
bun run check
```

## 📦 Dependencies

### Core Dependencies

- `@opentelemetry/*`: OpenTelemetry API, SDK metrics, OTLP HTTP exporter for metrics
- `@grpc/grpc-js`: gRPC server implementation
- `@grpc/proto-loader`: Protocol buffer loading
- `ccxt`: Exchange connectivity (REST and WebSocket)
- `commander`: CLI framework
- `joi`: Configuration validation
- `tslog`: TypeScript logging

### Development Dependencies

- `@biomejs/biome`: Code formatting and linting
- `@types/bun`: Bun type definitions
- `dts-bundle-generator`: Explicit, source-relative TypeScript declaration bundles
- `bun-types`: Additional Bun types
- `husky`: Git hooks

## 🤝 Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Make your changes
4. Add tests for new functionality
5. Ensure all tests pass (`bun test`)
6. Run code quality checks (`bun run check`)
7. Commit your changes (`git commit -m 'Add amazing feature'`)
8. Push to the branch (`git push origin feature/amazing-feature`)
9. Open a Pull Request

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 🆘 Support

For issues and questions:

- Open an issue on the repository
- Contact the development team
- Check the [CCXT documentation](https://docs.ccxt.com/) for exchange-specific information

## 🙏 Acknowledgments

- [CCXT](https://github.com/ccxt/ccxt) for providing unified access to cryptocurrency exchanges
- [Bun](https://bun.sh) for the fast JavaScript runtime
- [gRPC](https://grpc.io/) for high-performance RPC communication

---

**Built with ❤️ by Usher Labs**
