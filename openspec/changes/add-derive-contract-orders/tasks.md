Implementation decision rule: keep the outcomes and binding decisions in the proposal. Delegated mechanisms may change with evidence; update specs, design and tasks together. A task is done when its check passes, not when a stub or synthetic fixture exists. Releases, testnet funding and any real-money order need the operator's approval at that time.

## 1. Prerequisites

- [x] 1.1 Archive `add-order-time-in-force-and-validate-action` so `cex-order-bounds` is a main spec; `openspec validate --all --strict` passes
- [x] 1.2 Update the repository URL in `package.json` and `docs/typed-package.md` for the renamed repository; package checks pass
- [x] 1.3 Operator confirms the npm trusted publisher names the renamed repository

## 2. Release what is already merged

- [x] 2.1 With the operator's approval, release the merged time-in-force, lookup and validation work alone; the published package contains `ValidateAction`

## 3. CCXT upgrade (own pull request and release)

- [x] 3.1 Capture tooling that records the broker's outgoing requests offline on the current release for Binance, MEXC, OKX, Bybit and Hyperliquid (spec: Existing venues keep their requests across a CCXT upgrade)
- [x] 3.2 Read the full candidate package: engines, exports, dependencies, base class, REST and websocket Derive clients; record the chosen version and why
- [x] 3.3 Upgrade; fix withdrawal arguments and travel-rule signing, tested against real CCXT classes rather than stubs that hide a signature change
- [x] 3.4 Compare captures; review and record every difference; check the sites that depend on CCXT internals (implicit methods, transport hook, encoding swap, withdrawal history, direct client-id routes, bundled types)
- [x] 3.5 Full checks and package checks pass; with the operator's approval, release alone (0.4.0)
- [x] 3.6 (not needed: 4.5.94 passed 3.4 and builds Derive orders offline) Gate: if no canonical release passes 3.4 and serves Derive, record the evidence and take one of these to the operator: an instance override, a later release, or a fork

## 4. Session-key account

- [ ] 4.1 Build the Derive client from owner address, session key and subaccount; startup refusals (spec: A Derive account acts through a session key)
- [ ] 4.2 Ignore caller credentials, refuse overrides and unknown accounts, pin balances to the subaccount (spec: A request cannot redirect a session-key account)
- [ ] 4.3 Refuse non-trading actions before dispatch, with a regression test that other accounts are unaffected (spec: A session-key account refuses actions that are not trading)
- [ ] 4.4 Cover the key and login signatures in redaction (spec: Session key material is not disclosed)

## 5. Contract orders

- [ ] 5.1 Contract form of `CreateOrder` with exact symbol resolution (spec: A contract order names exactly one contract)
- [ ] 5.2 Exact bounds, time in force, reduce-only, explicit signature expiry and attribution (specs: Contract order bounds are exact; Reduce-only is honored or refused)
- [ ] 5.3 Apply existing policy without extending it (spec: Existing order policy is applied without being bypassed)
- [ ] 5.4 Outcome classification with one submission per request (spec: Uncertain placement is reported as unknown)
- [ ] 5.5 One result normalizer for create, lookup and cancel, used before archive and telemetry (spec: Contract order results come from the venue)
- [ ] 5.6 `ValidateAction` for the contract form, sharing 5.1 to 5.3 (spec: Contract orders can be validated without placement)

## 6. Recovery (required before contract orders are released)

- [ ] 6.1 Bounded lookup by client order id, and lookup by order id for expired contracts (spec: Orders can be found by client order id)
- [ ] 6.2 Tests for one, none, several and incomplete matches, and for an order that completes between the two reads

## 7. Derive testnet acceptance

- [ ] 7.1 Operator provides a testnet subaccount and a session key limited to order book trading, through the documented credential source; no key enters the repository
- [ ] 7.2 With that key: option and perpetual buys, sell to open, reduce-only close, zero-fill immediate-or-cancel, resting order and cancel; record the scopes each needed (D6)
- [ ] 7.3 With that key: withdrawal, transfer and another subaccount's order fail at the venue
- [ ] 7.4 Drop the reply to an order, recover it by client order id and confirm one order exists; measure how soon terminal orders appear in history (D7)
- [ ] 7.5 Replace constructed replies in result tests with recorded, redacted testnet replies

## 8. Documentation and release

- [ ] 8.1 README (session key, never a wallet's owner key; dedicated subaccount; what is not limited; testnet), POLICY.md, CHANGELOG
- [ ] 8.2 `bun run check`, `bun run build:ts`, `bun run test`, `bun run check:server-lines`, package checks and `openspec validate --all --strict`
- [ ] 8.3 With the operator's approval, release
