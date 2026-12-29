## 1. Deposit instruction
- [x] 1.1 `FetchDepositAddresses` returns the structured Hyperliquid method, with no address, and tests cover perps, spot and each refusal
- [x] 1.2 `ValidateAction` applies the same checks, and the existing deposit policy still applies
- [x] 1.3 The README describes the method and says that Hyperliquid has no deposit address

## 2. Credit confirmation
- [x] 2.1 `Deposit` confirms a Hyperliquid credit as in design decisions 4 and 5, and tests cover credited, pending, not found, two possible matches and each mismatch
- [x] 2.2 Deposits on every other exchange behave as before, and their existing tests are unchanged
