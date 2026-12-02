## Why

The broker's pinned CCXT serves Derive, but the broker cannot hold a Derive account safely, name one option in an order, or find an uncertain order again. The plan was made in the archived change `2026-12-01-add-derive-contract-orders`, which delivered the CCXT upgrade; this change delivers the rest.

## What Changes

- A Derive account is the owner's wallet address, a session key and one subaccount. The wallet's owner key is refused.
- `CreateOrder` gains a contract form that names one option or perpetual by its CCXT symbol. Derive is the only venue enabled for it. Opening shorts is allowed.
- `GetOrderDetails` finds a Derive order by client order id within a bounded time window, and by order id after the contract expires.
- Uncertain venue replies are reported as unknown. Costs, averages and fees come only from fills.
- `ValidateAction` covers the contract form.
- **BREAKING** for a configured Derive account only: it needs a subaccount and a session key, and `Call`, withdrawals, transfers, deposits and caller-supplied credentials are refused.

### Outcomes and acceptance

| ID | Outcome | Evidence and scope |
| --- | --- | --- |
| O2 | The contract named in the request is the one traded | Component tests with the real client and no private call after a mismatch, and testnet fills |
| O3 | Only the stored session key acts, on one subaccount | Component tests for refusal, and testnet attempts outside the key's scope |
| O4 | An uncertain order can be found again and is never resent | Component tests per lookup result, and a testnet run that drops the reply |
| O5 | Reported results are true | Component tests from recorded testnet replies |
| O6 | Validation applies placement's own checks and places nothing | Component tests that fail on any private call |
| O7 | It works on Derive | Product acceptance on Derive testnet. Constructed replies do not count |

### Non-goals

- Other contract venues; trigger, TWAP, RFQ, vault or combination orders; private Derive streams; owner-wallet signatures.
- New order policy. Nothing here bounds leverage, short exposure or premium.
- Deposits, withdrawals, transfers and registering session keys.

## Capabilities

### New Capabilities

- `contract-orders`: orders for one named option or perpetual, their bounds, truthful results and validation.
- `session-key-accounts`: accounts that act through a delegated session key, and what they refuse.

### Modified Capabilities

- `cex-order-bounds`: lookup by client order id may use a bounded history window on an enabled venue that has no native lookup.

## Decisions and authority

D1 to D7 and D9 of the archived change apply unchanged: the credential boundary, canonical CCXT, one tenant, shorts allowed and no new broker policy are binding; D6 (the trade-only key is enough) and D7 (history is complete and prompt enough) stay unproven until testnet.

| ID | Decision | Kind | Authority | Status |
| --- | --- | --- | --- | --- |
| D10 | Derive orders use the broker's session key only, not an owner-wallet signature, for now | Constraint | Operator, 2026-12-01 | Binding |

## Impact

- New `src/helpers/session-key-account.ts`, `contract-order.ts` and `contract-order-lookup.ts`, and `src/handlers/execute-action/contract-orders.ts`; broker construction and selection, dispatch, validation, payload schemas; README, POLICY.md and CHANGELOG. No protobuf change.
- Other venues are unchanged.
