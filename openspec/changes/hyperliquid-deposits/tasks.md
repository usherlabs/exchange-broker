## 1. Deposit methods
- [x] 1.1 `cctp-hypercore` covers every source chain Circle supports, on mainnet and testnet, and the Sepolia answer does not change
- [x] 1.2 `hyperevm-linked` covers every linked token and HYPE, and `core-deposit-wallet` covers USDC
- [x] 1.3 `unit` returns an address only with valid guardian signatures, and reports minimum and fee
- [x] 1.4 `ValidateAction` applies the same checks, and the existing deposit policy still applies
- [x] 1.5 The README describes each method

## 2. Credit confirmation
- [x] 2.1 `Deposit` confirms a credit of each method from the ledger, and tests cover credited, pending, not found, ambiguous matches and each mismatch
- [x] 2.2 `Deposit` confirms Arbitrum bridge deposits, and tests cover credited, pending, mismatches and a CCTP burn on the same network
- [x] 2.3 Deposits on every other exchange behave as before, and their existing tests are unchanged
