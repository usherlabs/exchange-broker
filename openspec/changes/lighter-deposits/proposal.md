## Why
Lighter is funded through its own contract on Ethereum, which CCXT does not cover. CCXT's deposit history also asks for a private key, and its testnet host no longer answers.

## What Changes
- `PrepareDeposit` returns the `venue-deposit/v1` steps of a `ZkLighter.deposit` call, on mainnet and testnet.
- `Deposit` confirms the credit from Lighter's public deposit history. This replaces the CCXT lookup.
- `CEX_BROKER_LIGHTER_API_KEY` is the account's L1 wallet address.

## Impact
Two handlers, Lighter credentials, the README and tests. The `venue-deposit/v1` shape does not change.
