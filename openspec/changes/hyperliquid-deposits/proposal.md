## Why
The broker can trade on Hyperliquid but cannot help fund it. Hyperliquid has no deposit address, so `FetchDepositAddresses` fails, and `Deposit` cannot find a
credit that arrived through Circle, because the venue records it as a `send` entry.

## What Changes
- `FetchDepositAddresses` for Hyperliquid returns a structured deposit method instead of an address.
- In sandbox mode, `Deposit` confirms a Hyperliquid credit made by that method. Its mainnet lookup does not change.

## Impact
Two handlers, validation, the README and tests. Other exchanges do not change. Testnet (sandbox mode) only.
