## Context

The design decisions are those of the archived change `2026-12-01-add-derive-contract-orders` (decisions 2 to 12). This document records how they were implemented and what differs.

## Decisions

1. **Containment is in the client.** The account's client refuses, where it signs, any private endpoint outside eight trading and read endpoints, and any request that names another owner, signer or subaccount. Handlers also refuse early, but a handler that is added later cannot bypass it. Dispatch uses an allowlist of actions, so `Deposit` and `FetchDepositAddresses` are refused too.
2. **Caller credentials never build a Derive client**, with or without a configured account. A selector that does not exactly name an account is not replaced by the primary one.
3. **No account streams.** CCXT's Derive order stream returns raw orders with their signatures and keeps a stale fee, so BALANCE and ORDERS subscriptions are refused. Public feeds are unchanged.
4. **No proof service.** A Verity proof would send the login headers to the prover, and a session key's login stays valid until the key expires. Derive requests are never proved.
5. **Referral code.** CCXT adds its own code to each order. It is not part of the signed order and is removed, so no attribution is sent.
6. **Signature expiry.** 600 seconds for IOC and FOK, 7 days for GTC and post-only. A resting order ends when its signature expires. Derive's minimum is 300 seconds; its maximum is not known, so testnet decides.
7. **Rejections are a listed set of venue codes.** Everything else after submission starts is `order_outcome_unknown`, including 9000, 9001, -32603, a used nonce, self-crossing, a rate limit, and a reply that does not carry the order id and client order id. An attempt that fails before the order request is signed is `order_not_submitted`.
8. **Results are read from the venue's own order**, not CCXT's parsed one. Amounts are decimal strings. `cost` is the filled amount times the venue's average price, and is left out without a fill.
9. **Lookup is capped** at 20 pages of 500 orders. A capped or malformed scan is incomplete even when one order matched, because a second match was not excluded.
10. **Markets.** An order is refused for its symbol, steps or status only on markets at most 10 seconds old. A failed load refuses nothing: the order is `order_not_submitted`. CCXT's `loadMarkets(true)` is avoided because a failed load would be replayed to every later call on the shared client.
11. **No market snapshot** is archived with these orders, because CCXT has no unary order book for Derive.
12. **Modules.** Decision 12 named one helper; the account, the orders and the lookup are separate because each is tested alone.

## Risks / Trade-offs

- [Nothing here has met the venue] → testnet, tasks 4.1 to 4.5. Until then the replies in tests are constructed.
- [The signer address is sent in lower case; Derive has an error for addresses that are not checksummed] → testnet.
- [Whether `referral_code` may be absent] → testnet.
- [Pages of history may shift during a scan] → the window's end is fixed before the first page; testnet measures it.
- [No limit on leverage, shorts or premium] → README; dedicated small subaccount; the key's scope and expiry.

## Open Questions

- D6, D7, the signature-expiry range, and the two venue details above.
