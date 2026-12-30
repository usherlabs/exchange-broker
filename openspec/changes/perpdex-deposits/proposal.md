## Why
CCXT lists 15 perpetual DEXs that take deposits from an EVM wallet, and has no usable way to deposit to any of them. The broker prepares deposits for two, Hyperliquid and Lighter. Each has its own branch in the handlers, and nothing tells an operator which venues have been tried with real funds.

## What Changes
- Each deposit venue is one entry in a registry: how it parses a request, prepares the steps and confirms the credit. The handlers no longer name a venue.
- One shared test holds every venue to the same rules.
- Each venue has a status. The README shows it, and a prepared deposit warns while its venue is not tested.
- The remaining venues are added in waves, simplest first. Not every one can be tested now, so a venue can ship as built and not tested.
- `venue-deposit/v1` gains `credit.nativeFeeAtoms`, before any release carries the format, because some venues charge a fee in the chain's own coin.

## Impact
`PrepareDeposit` and `Deposit`, the README and tests. Callers must accept the added field. Trading is not part of this change: a venue whose deposits work may still not be tradable through the broker.
