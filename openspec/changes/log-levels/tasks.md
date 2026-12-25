## 1. Log levels
- [x] 1.1 `LOG_LEVEL` selects any of the six levels in any letter case, unset or empty means `info`, and tests prove it
- [x] 1.2 An unknown `LOG_LEVEL` logs one warning that names the value and the accepted levels, then uses `info`, and a test proves it
- [x] 1.3 The README and `.env.sample` list the accepted levels and the default

## 2. Missing-order helper
- [x] 2.1 `test/order-not-found.test.ts` covers ccxt `OrderNotFound`, the MEXC missing-order reply, other MEXC codes and messages, malformed MEXC replies, and the MEXC reply on another exchange
