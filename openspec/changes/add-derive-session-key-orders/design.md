## Context

The design decisions are those of the archived change `2026-12-01-add-derive-contract-orders` (decisions 2 to 12). This document records how they were implemented and what differs.

## Decisions

1. **Containment is in the client.** The account's client refuses, where it signs, any private endpoint outside eight trading and read endpoints, and any request that names another owner, signer or subaccount. Handlers also refuse early, but a handler that is added later cannot bypass it. Dispatch uses an allowlist of actions, so `Deposit` and `FetchDepositAddresses` are refused too.
2. **Caller credentials never build a Derive client**, with or without a configured account. A selector that does not exactly name an account is not replaced by the primary one.
3. **No account streams.** CCXT's Derive order stream returns raw orders with their signatures and keeps a stale fee, so BALANCE and ORDERS subscriptions are refused. Public feeds are unchanged.
4. **No proof service.** A Verity proof would send the login headers to the prover, and a session key's login stays valid until the key expires. Derive requests are never proved.
5. **Referral code.** CCXT adds its own code to each order. It is not part of the signed order and is removed, so no attribution is sent.
6. **Signature expiry.** 600 seconds for IOC and FOK, 7 days for GTC and post-only. A resting order ends when its signature expires. Derive's minimum is 300 seconds. Testnet accepted both, and also CCXT's default of about 90 days.
7. **Rejections are a listed set of venue codes.** Everything else after submission starts is `order_outcome_unknown`, including 9000, 9001, -32603, a used nonce, self-crossing, a rate limit, and a reply that does not carry the order id and client order id. An attempt that fails before the order request is signed is `order_not_submitted`.
8. **Results are read from the venue's own order**, not CCXT's parsed one. Amounts are decimal strings. `cost` is the filled amount times the venue's average price, and is left out without a fill.
9. **Lookup is capped** at 20 pages of 500 orders. A capped or malformed scan is incomplete even when one order matched, because a second match was not excluded.
10. **Markets.** An order is refused for its symbol, steps or status only on markets at most 10 seconds old. A failed load refuses nothing: the order is `order_not_submitted`. CCXT's `loadMarkets(true)` is avoided because a failed load would be replayed to every later call on the shared client.
11. **No market snapshot** is archived with these orders, because CCXT has no unary order book for Derive.
12. **Modules.** Decision 12 named one helper; the account, the orders and the lookup are separate because each is tested alone.

## Risks / Trade-offs

- [A session key given withdraw or transfer scopes can move funds when used directly] → the client and dispatch refuse both, and the README says to leave those scopes out.
- [Pages of history may shift during a scan] → the window's end is fixed before the first page.
- [No limit on leverage, shorts or premium] → README; dedicated small subaccount; the key's scope and expiry.

## Testnet results (2026-12-02)

- **D6:** the acceptance session key traded: option and perpetual buys, sells to open, reduce-only closes, post-only, a resting order and its cancel, through the broker. That key had every scope but liquidation, session key management and account information, and could withdraw and transfer when used directly. With the withdraw and transfer scopes removed, trading, cancel and reads still worked, and Derive refused withdrawals and transfers with 14031.
- **D7:** a finished order was found by client order id 3.6 seconds after it was sent (not at 2.1 seconds); a cancelled order was in history 12 seconds after the cancel (not at 0.7 seconds). Positions lagged fills by a few seconds.
- A dropped reply was recovered by client order id, and one order existed.
- The signer is accepted in lower case, and an order without `referral_code` is accepted.
- Codes seen: 11008, 11009, 11013 and 11023 as rejections; 11025 (reduce-only would grow the position) is left unknown, because nothing shows it cannot follow a partial match; 14021 refused a request from an address outside the key's IP allowlist, and is now a rejection.
- An immediate order with nothing to match is refused with 11009; Derive keeps no order for it.
- Contracts are named `ETH/USDC:USDC` and `ETH/USDC:USDC-YYMMDD-STRIKE-C|P`; the earlier documentation said `USD`.

## Open Questions

- An order for another subaccount through the key: the owner's other testnet subaccount lists no tradable instrument, so the venue refused it for that reason, and the check is inconclusive.
