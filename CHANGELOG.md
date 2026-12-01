# Changelog

## Unreleased

- Upgrade CCXT from 4.5.85 to 4.5.94. Requests for Binance, MEXC, OKX, Bybit and
  Hyperliquid are compared offline with the previous release. OKX streams now use
  port 443 instead of 8443.
- **BREAKING:** CoinEx is no longer supported; CCXT removed it after the exchange
  announced its shutdown.
- `Call` accepts `withdraw` in CCXT's current form (`code, amount, address, params`)
  and still accepts the earlier form with a tag before params.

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
