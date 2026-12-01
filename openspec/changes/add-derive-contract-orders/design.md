## Context

Read at `fad22db` with CCXT 4.5.85, against CCXT 4.5.94 source and Derive's documentation on 2026-12-01.

- CCXT 4.5.85 targets Derive's old API, and its option signing overflows on the instrument's sub-id. 4.5.94 targets v3 and keeps the sub-id integral. Only 4.5.94's `derive`, `hyperliquid` and `lighter` source files were read.
- In those files `withdraw` no longer takes `tag`, and `sign` takes `api` as an array. `withdraw.ts` passes its network in the fifth argument. `travel-rule.ts` compares `api` with a string. Both would fail without an error.
- CCXT's Derive client takes the owner wallet in `options.deriveWalletAddress` and the signer in `walletAddress`. A request parameter can rewrite that option on the shared client. `max_fee` and `subaccount_id` are required.
- CCXT signs a rounded amount but sends the original. It sends `post_only` whenever `postOnly` is present, even when false. Its signatures expire after 90 days by default. It attaches its own referral code.
- CCXT has `fetchOrder` by order id only. Derive's history returns terminal orders for a time window, with the `label` CCXT uses for the client order id. Labels hold 64 characters and are not documented as unique.
- Derive codes 9000, 9001 and -32603 do not establish an outcome. CCXT maps at least 9000 and -32603 to `InvalidOrder`. It maps `expired` to `rejected`, and its base class can infer cost from the limit price.

## CCXT upgrade findings

Checked on 2026-12-01 against 4.5.85, 4.5.94 and 4.5.95: package metadata, method signatures, the REST paths in the captures, and the stream paths below. After the 0.4.0 release, the base-class and websocket-client differences from 4.5.85 and 4.5.94's whole Derive websocket client were also read.

- **Version: 4.5.94.** Derive's v3 API first appears in 4.5.88, but an option's sub-id stays integral only from 4.5.93. 4.5.94 has a further Derive fix. 4.5.95 leaves Derive unchanged and adds Hyperliquid transfer and agent methods that the generic `Call` action would expose, so it brings risk without benefit.
- **Package:** engines, exports and runtime dependencies are unchanged except `undici` (7.29.1 to 7.30.2).
- **More broke than `withdraw` and `sign`.** `defineRestApi` is gone (implicit methods are now generated on the class), so the travel-rule endpoints are added through `request`. `request` and `fetch2` lost their headers and body arguments. Network codes resolve through a single alias table. `has` no longer defaults common methods to true; the five venues declare the ones the broker checks.
- **The generic `Call` action** passes arguments by position, so the earlier `withdraw` form would also have lost its network. It is normalized.
- **CoinEx is gone** from every release that serves Derive v3, because the exchange is closing. It is removed from the supported list.
- **Captures:** 302 of 321 cases are identical, including signatures. The other 19 are recorded with reasons in `test/fixtures/ccxt-requests/reviewed-differences.json` and were accepted by the operator on 2026-12-01: fifteen OKX withdrawals that CCXT used to refuse without a fee and now sends, and four uses of the earlier `Call` withdraw form, which no longer send an empty tag.
- **Streams:** 53 cases (order book, ticker, trades, OHLCV, unwatch, and account streams except Binance's, which the broker implements itself) run against a loopback server on both releases. 42 are identical, including parsed results. The other 11 are OKX's port moving from 8443 to 443. Bybit's balance stream received no reply in either release, so only its frames are compared. Reconnection, pings and long-running resubscription are not covered.
- **Binance ticker:** 4.5.94 moves `watchTicker` from the `miniTicker` stream to the full `ticker` stream. The broker keeps `miniTicker`, so subscribers and the archive see no change.
- **Responses, found after the release.** The captures compare requests, not parsed REST replies. Three base-class changes alter replies or refusals, and shipped in 0.4.0. They are read from source, with the network codes and position fields also compared offline on both releases; no venue was called:
  - CCXT fills in position fields the venue left out, such as `liquidationPrice`, `notional`, `unrealizedPnl` and the margin percentages. `GetPerpConfigState` returns them, so a value there may be an estimate. The venue's own reply is under `info` where CCXT supplies it.
  - ETH and TRX on their own networks now have the network codes `ERC20` and `TRC20`. The broker treats `ETH` and `ERC20` as the same network. It has no such alias for TRX, so that asset must now name `TRC20`; `TRX` is refused as unresolved.
  - Withdrawals of memo currencies (XRP, XLM, EOS, ATOM, HBAR, TON, KAVA, STX, XEM, IOST, OSMO, WAXP) without `tag` in `params` are refused before sending on Binance, MEXC, OKX and Bybit. `ValidateAction` does not check this.
- **Derive websocket, read but not run:** any venue error other than a login error rejects every pending subscription on the connection. A later order update keeps the fee of the first one seen, so the stream's fee is not a result. Balance updates carry only totals, and position updates are computed from balance changes. A stream is not used as evidence of an order's outcome.
- **OKX, unchanged here:** the broker passes OKX's full chain id, which CCXT prefixes again (`USDT-USDT-ERC20`). The broker configures no OKX passphrase, so CCXT refuses private OKX calls before sending anything. Both must be fixed before OKX accounts are used.

## Goals / Non-Goals

**Goals:** outcomes O1 to O7 in the proposal, with one order interface across venues.

**Non-Goals:** those in the proposal. No venue framework, deduplication store or automatic retry.

## Decisions

1. **The CCXT upgrade is its own release.** It is the only change that touches existing venues, and two known breaks reach withdrawals. Alternative: ship it with Derive; rejected because a rollback would mix the two.
2. **Reuse the credential fields.** `API_KEY` is the owner's wallet address, `API_SECRET` the session private key, `SUBACCOUNTID` the subaccount. The signer address is derived from the key, so a mismatch cannot be configured. Deriving the owner's address from the secret fails startup. This proves the key is not the owner's; it cannot prove the key is trade-only, which Derive enforces. Alternative: new owner and signer fields; rejected as unnecessary.
3. **A contract form of `CreateOrder`, not a Derive action.** The existing top-level `symbol` carries the CCXT symbol, and a strict payload carries `side`, `amountBase`, `price`, `maxFee`, `timeInForce`, `clientOrderId` and optional `reduceOnly` ("true" or "false", as the payload is a string map). It takes no `params`, `marketType` or from/to tokens, which removes the overrides. A venue is enabled explicitly; a venue that is not enabled refuses the form. The existing form on an enabled venue is refused, so there is one way to place an order there. Alternative: add `option` to from/to resolution; rejected because a pair matches many options.
4. **Refuse rather than round.** Off-step amounts and off-tick prices are refused, because CCXT would sign a different amount from the one it sends. A symbol must exist, be active and be unexpired. A miss reloads markets at a bounded rate.
5. **`maxFee` is per unit of volume in the quote currency**, as Derive defines it. The response and validation evidence name that unit.
6. **Signature expiry is set explicitly** and bounded by the order's purpose, within Derive's and CCXT's allowed range. CCXT's source comment and Derive's documentation disagree on that range; testnet decides. Default referral or builder attribution is disabled or set by the operator; if CCXT cannot omit it, the README says so.
7. **Existing order policy is reused unchanged.** Only `*` and `EXCHANGE:*` admit a contract order, because a pair pattern cannot describe one. A policy with token limits refuses contract orders, because the limits cannot be applied and must not be skipped.
8. **Session-key accounts are contained.** Caller-supplied credentials are ignored for account actions and account streams. A selected account that does not exist is an error, not a fallback. `Call`, `Withdraw`, `InternalTransfer` and leverage changes are refused before dispatch. Reads use typed actions: balances for the configured subaccount, `GetPerpConfigState` for positions, ticker and order details. Public feeds keep their specified broker selection.
9. **Lookup.** By order id, use CCXT. By client order id, `since` is required: read open orders first, then terminal history to now, merge by order id, and match the label exactly. The number of pages is capped. One match is returned. Several matches, a capped scan and no match are separate errors.
10. **Unknown is the default after submission starts.** Only a tested list of venue rejections counts as rejected. Transport failures, 9000, 9001, -32603 and unlisted errors are `order_outcome_unknown`. The broker never retries an order.
11. **One result normalizer** serves create, lookup and cancel. It reads the venue's filled amount, average price and fee, keeps the venue's status, and leaves out what the venue did not report.
12. **Venue knowledge lives in one helper module** (`src/helpers/derive.ts`) that handlers call, following the source layout rules.

Implementation decision rule: keep the outcomes and binding decisions D1 to D5. Field names, error codes, caps and layout may change with review; update the affected specs and tasks together. Ask the operator only to change an outcome, a binding decision or an unresolved assumption that fails.

## Risks / Trade-offs

- [No limit on leverage, shorts or premium] → stated in the proposal and README; dedicated small subaccount; the key's scope, subaccount and expiry.
- [The upgrade breaks something beyond `withdraw` and `sign`] → request capture on both versions before release; own release; rollback is the previous package version.
- [A stolen session key trades until it expires] → short expiry, IP allowlist, one subaccount, no withdrawal scope.
- [Labels collide] → ambiguity is an error; clients use unique ids.
- [History lags, or omits an order] → "not observed" never means "not placed"; testnet measures it.
- [Subaccount-restricted keys cannot make some reads] → testnet with the real scopes.
- [Order book depth] → CCXT has no unary order book for Derive. Clients use the ticker's best bid and ask.
- [Streams] → CCXT's Derive websocket in the new release is read but not run, and has the limits above, so this change promises none.

Known and left alone: an unknown market type falls back to spot in older paths, and a policy pattern with a second colon matches more than it says. Neither reaches a contract order.

## Migration Plan

1. Release the already merged time-in-force change alone. Done: 0.3.6.
2. Release the CCXT upgrade alone. Done: 0.4.0.
3. Release Derive support after testnet acceptance. An operator with a Derive account adds the subaccount and replaces any owner key.
4. Roll back by returning to the previous package version. Open Derive orders stay at the venue and must be cancelled there or with the venue's own tools.

The package was renamed to `@fiet/exchange-broker` in 0.5.0, after step 2. Returning to 0.4.0 or earlier means installing `@usherlabs/cex-broker`. The new package needs its own trusted publisher before step 3.

## Open Questions

- D6, D7 and D8 in the proposal, with the tasks that answer them.
- The signature-expiry range (decision 6).
- Whether one real-money order is wanted after testnet. It needs the operator's approval at that time and is not required for acceptance.
