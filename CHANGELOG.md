# Changelog

## Unreleased

- **Breaking:** remove the Verity prover integration.
  - Package: `CEXBroker` no longer accepts `useVerity` and `verityProverUrl`.
  - CLI: `--verityProverUrl` is gone. A start command that still passes it fails
    with an unknown option, so remove it first.
  - gRPC: `ActionResponse.proof` is gone. Its number (2) and name are reserved, so
    a client with the old contract still decodes answers and reads an empty value.
    The metadata `verity-t-redacted` and `verity-proof-timeout` has no effect.
  - Batch: a child's `response` holds only `result`. A client that validates
    answers with `BatchResponseEnvelopeSchema` of an earlier version refuses them;
    upgrade it together with the broker.
- Add `PrepareDeposit` (19). It returns one deposit as a venue-agnostic
  `venue-deposit/v1` plan of EVM steps: at most one exact approval, then one
  transfer or contract call, with the expected credit, fee and preconditions. It
  covers all four Hyperliquid methods from EVM chains; the broker signs nothing.
  `FetchDepositAddresses` stays for simple transfers to an address. While a
  deposit method has not been tried with real funds, the answer warns of it.
  `credit.nativeFeeAtoms` states what the call spends in the chain's coin beyond
  the asset, or `null`; callers must accept the field.
- Add `CEX_BROKER_<EXCHANGE>_WALLET_ADDRESS` (and `_1`, `_2`, … for secondary
  accounts): the public wallet address that a deposit is credited to, where
  `API_KEY` is not that address. `PrepareDeposit` and a venue's `Deposit` now
  refuse credentials from request metadata.
- A Derive account is no longer refused `PrepareDeposit` and `Deposit`.
- Add deposits for Nado, Polymarket, Pacifica, Aster, Derive, ModeTrade,
  WOOFi Pro, Paradex, Hibachi and Extended to `PrepareDeposit` and `Deposit`.
  Each is built, not tested: no deposit has been signed. Only deposits are
  covered. See the README for the setup and limits of each venue.
- Add `deposit_amount_above_maximum` and give
  `deposit_address_mismatch` its gRPC status.
- An exchange without a CCXT streaming class, such as Hibachi, can be
  configured; its streams are not supported.
  `CEX_BROKER_<EXCHANGE>_ACCOUNT_ID` sets an account's id.
- Add Lighter deposits to `PrepareDeposit`, on Ethereum and Sepolia: a
  `ZkLighter.deposit` call with an exact approval, or native ETH. `Deposit`
  confirms the credit from Lighter's public deposit history.
  `CEX_BROKER_LIGHTER_API_KEY` is now the account's L1 wallet address.
- Add deposits to Hyperliquid, on mainnet and testnet. `FetchDepositAddresses`
  returns the deposit method for a symbol and a network: `cctp-hypercore` for USDC
  from any chain Circle supports, `core-deposit-wallet` for USDC on HyperEVM,
  `hyperevm-linked` for every token Hyperliquid links to HyperEVM, and `unit` for
  the native assets Unit accepts, such as BTC. The broker keeps no token list. What
  the services do not accept fails with `deposit_method_unsupported`, and
  `ValidateAction` applies the same checks.
- `Deposit` on Hyperliquid reports `credited` only when its ledger holds exactly
  one matching entry. The request must name the network in `params`, and a CCTP
  deposit needs `since`. Deposits through Hyperliquid's Arbitrum bridge are still
  confirmed, now by their hash in the ledger instead of by CCXT's deposit lookup.
  Hyperliquid is read through CCXT's info request, which signs nothing. Other
  exchanges behave as before.

## 0.5.3

- Public subscriptions without API keys now share one loaded market list per
  exchange instead of each loading its own. The list is checked again when a new
  subscription finds it more than five minutes old.
- A public `ORDERBOOK` subscriber that falls behind now skips to the newest book
  instead of being dropped with `Public market-data subscriber fell behind`.
  Other feeds still deliver every message and keep the 16-frame limit.

## 0.5.2

- The broker refuses to start when it cannot listen on its gRPC address, for example
  when the port is in use. It used to log the error and keep running without a
  server. A restart after a policy reload that leaves no server stops the broker,
  and the command exits with a failure status. A reload that fails while the old
  server is still running is logged and the server keeps running.
- `CEXBroker` honours the `port` option when the policy is passed as an object. It
  used to listen on 8086.

## 0.5.1

- **BREAKING for a configured Derive account:** it is the owner's address, a session
  key and a subaccount. The owner's key is refused, and `Call`, deposits,
  withdrawals, transfers and caller-supplied credentials are not available on it.
- Add option and perpetual orders on Derive: `CreateOrder`, `CancelOrder`,
  `ValidateAction`, and lookup by order id or client order id. Tested on Derive
  testnet.
- The broker exits when it refuses to start. It used to print the error and keep
  running.
- `GetPerpConfigState` returns only position values the exchange reported. CCXT no
  longer fills in missing ones, as it did in 0.4.0 and 0.5.0.

## 0.5.0

- **BREAKING:** the npm package is renamed from `@usherlabs/cex-broker` to
  `@fiet/exchange-broker`. The command, class, protobuf package, image and
  environment variable names are unchanged.
- State the credential boundary in the README: accounts the operator owns, where
  the credential alone can act, and never a wallet's owner key.

## 0.4.0

- Upgrade CCXT from 4.5.85 to 4.5.94. Requests for Binance, MEXC, OKX, Bybit and
  Hyperliquid are compared offline with the previous release. OKX streams now use
  port 443 instead of 8443.
- **BREAKING:** CoinEx is no longer supported; CCXT removed it after the exchange
  announced its shutdown.
- `Call` accepts `withdraw` in CCXT's current form (`code, amount, address, params`)
  and still accepts the earlier form with a tag before params.
- Recorded after release: CCXT now fills in position fields a venue leaves out, so
  `GetPerpConfigState` may return estimates (for example `liquidationPrice`) in
  0.4.0 and 0.5.0.
- Recorded after release: withdrawing TRX on its own network must name `TRC20`,
  not `TRX`. Withdrawals of memo currencies such as XRP and TON without `tag` in
  `params` are refused before sending.

## 0.3.6

- Add optional limit-order time in force (GTC, IOC, FOK, and post-only) on
  supporting exchange markets without changing legacy order behavior.
- Look up order details by native client order ID where supported, with a
  stable refusal on unsupported routes instead of scanning history.
- Add read-only validation for order, withdrawal, and deposit-address
  requests, returning applied checks and refusal reasons or normalized values.

- Set the gRPC bind host with `--bind-host` or `CEX_BROKER_GRPC_BIND_HOST`.
  The default remains `0.0.0.0`. The IP allowlist is unchanged.

## 0.3.5

- Add explicit unary RPC and public-market-stream-only mode. Full behavior remains
  the default; configured accounts require no archive settings in the new mode.
- Return gRPC `NOT_FOUND` for MEXC's missing-order reply on `GetOrderDetails`.
