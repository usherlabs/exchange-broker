A task is done when its check passes, not when a stub or constructed reply exists. Testnet, releases and any real-money order need the operator's approval at that time.

## 1. Session-key account

- [x] 1.1 Build the Derive client from owner address, session key and subaccount; startup refusals (spec: A Derive account acts through a session key)
- [x] 1.2 Ignore caller credentials, refuse overrides and unknown accounts, pin balances to the subaccount (spec: A request cannot redirect a session-key account)
- [x] 1.3 Refuse non-trading actions before dispatch, with a regression test that other accounts are unaffected (spec: A session-key account refuses actions that are not trading)
- [x] 1.4 Cover the key and login signatures in redaction (spec: Session key material is not disclosed)

## 2. Contract orders

- [x] 2.1 Contract form of `CreateOrder` with exact symbol resolution (spec: A contract order names exactly one contract)
- [x] 2.2 Exact bounds, time in force, reduce-only, explicit signature expiry and attribution (specs: Contract order bounds are exact; Reduce-only is honored or refused)
- [x] 2.3 Apply existing policy without extending it (spec: Existing order policy is applied without being bypassed)
- [x] 2.4 Outcome classification with one submission per request (spec: Uncertain placement is reported as unknown)
- [x] 2.5 One result normalizer for create, lookup and cancel, used before archive and telemetry (spec: Contract order results come from the venue)
- [x] 2.6 `ValidateAction` for the contract form, sharing 2.1 to 2.3 (spec: Contract orders can be validated without placement)

## 3. Recovery (required before contract orders are released)

- [x] 3.1 Bounded lookup by client order id, and lookup by order id for expired contracts (spec: Orders can be found by client order id)
- [x] 3.2 Tests for one, none, several and incomplete matches, and for an order that completes between the two reads

## 4. Derive testnet acceptance

- [x] 4.1 Operator provides a testnet subaccount and a session key limited to order book trading, through the documented credential source; no key enters the repository
- [x] 4.2 With that key: option and perpetual buys, sell to open, reduce-only close, zero-fill immediate-or-cancel, resting order and cancel; record the scopes each needed (D6)
- [ ] 4.3 With that key: withdrawal, transfer and another subaccount's order fail at the venue (testnet: with the withdraw and transfer scopes removed, Derive refused both with 14031. Another subaccount's order is inconclusive: the owner's other subaccount lists no tradable instrument)
- [x] 4.4 Drop the reply to an order, recover it by client order id and confirm one order exists; measure how soon terminal orders appear in history (D7)
- [x] 4.5 Replace constructed replies in result tests with recorded, redacted testnet replies (recorded replies are in `test/fixtures/derive-testnet`; constructed replies remain for cases testnet did not produce)

## 5. Documentation and release

- [x] 5.1 README (session key, never a wallet's owner key; dedicated subaccount; what is not limited; testnet), POLICY.md, CHANGELOG
- [x] 5.2 `bun run check`, `bun run build:ts`, `bun run test`, `bun run check:server-lines`, package checks and `openspec validate --all --strict` (CI and the publish workflow at the 0.5.1 release commit)
- [x] 5.3 With the operator's approval, release (published as 0.5.1 from `44be8d2`, with npm provenance)
