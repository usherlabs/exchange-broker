## Why
The broker can trade on Hyperliquid but cannot help fund it. Hyperliquid has no deposit address of its own, so `FetchDepositAddresses` fails, and `Deposit` cannot find a
credit that arrived through Circle, HyperEVM or Unit.

## What Changes
- `FetchDepositAddresses` for Hyperliquid returns the deposit method for an asset and a network, on mainnet and testnet.
- `Deposit` confirms a credit made by any of these methods from Hyperliquid's ledger. This replaces the CCXT lookup.
- The broker accepts what Hyperliquid, Circle and Unit accept. It holds no token list.

## Impact
Two handlers, validation, the README and tests. Other exchanges do not change. `Deposit` on Hyperliquid must name its network.
