> **Archived 2026-12-01 with the CCXT upgrade complete (O1).** Derive accounts and contract orders (O2 to O7) are not implemented. Their requirements and tasks are in `deferred/` and are not in the main specs. To continue, start a new change from them; D1 to D5 still apply, and D6 and D7 are still unproven.

## Why

A client that runs broker actions after one human approval cannot trade options or perpetuals on Derive through the broker: the pinned CCXT speaks Derive's retired API, an order cannot name one option, and an uncertain order cannot be found again. The broker should place these orders with a stored, trade-only session key, through the same CCXT interface it uses for every other venue.

## What Changes

- CCXT is upgraded to a canonical release that serves Derive's v3 API. Signatures the broker relies on changed (`withdraw`, `sign`), so the upgrade ships alone, with proof that existing venues send the same requests.
- A Derive account is the owner's wallet address, a session key and one subaccount. The wallet's owner key is refused.
- `CreateOrder` gains a contract form that names one option or perpetual by its CCXT symbol, with an explicit side, limit price, fee cap, time in force, client order id and reduce-only flag. Derive is the first venue enabled for it. Opening shorts is allowed.
- `GetOrderDetails` finds a Derive order by client order id within a bounded time window.
- Uncertain venue replies are reported as unknown, and costs, averages and fees come only from fills.
- `ValidateAction` covers the contract form.
- The README stops telling operators to store a wallet's private key for Derive.

### Outcomes and acceptance

| ID | Outcome | Evidence and scope |
| --- | --- | --- |
| O1 | Existing venues behave the same after the CCXT upgrade | Integration: offline request capture on the old and new release for Binance, MEXC, OKX, Bybit and Hyperliquid. Prerequisite for every later task |
| O2 | The contract named in the request is the one traded | Component tests that fail on any venue call after a mismatch, and testnet fills |
| O3 | Only the stored session key acts, on one subaccount | Component tests for refusal, and testnet attempts outside the key's scope |
| O4 | An uncertain order can be found again and is never resent | Component tests per lookup result, and a testnet run that drops the reply |
| O5 | Reported results are true | Component tests from recorded testnet replies |
| O6 | Validation applies placement's own checks and places nothing | Component tests with a double that fails on a mutating call |
| O7 | It works on Derive | Product acceptance on Derive testnet. Synthetic fixtures do not count |

### Non-goals

- Hyperliquid, Lighter or other contract venues; trigger, TWAP, RFQ, vault or combination orders; private Derive streams.
- A CCXT fork, unless the gate in tasks 3.6 shows canonical CCXT cannot serve Derive.
- Serving several tenants from one broker.
- New order policy. Nothing in this change bounds leverage, short exposure or premium.
- Deposits, withdrawals, transfers and registering session keys.
- Renaming the proto, images, command, class or environment variables. The npm package is renamed separately.

## Capabilities

### New Capabilities

- `contract-orders`: orders for one named option or perpetual, their bounds, truthful results and validation.
- `session-key-accounts`: accounts that act through a delegated session key, and what they refuse.
- `ccxt-upgrade-parity`: existing venues keep their request behavior across a CCXT upgrade.

### Modified Capabilities

- `cex-order-bounds`: lookup by client order id may use a bounded history window on an enabled venue that has no native lookup.

## Decisions and authority

| ID | Decision | Kind | Authority or evidence | Status | Change rule |
| --- | --- | --- | --- | --- | --- |
| D1 | The broker holds credentials for accounts its operator owns, where the credential alone can act; never a wallet's owner key | Constraint | Operator, 2026-12-01 | Binding | Operator |
| D2 | Canonical CCXT; fork only for a venue it cannot serve | Constraint | Operator, 2026-12-01 | Binding | Operator, on the evidence of tasks 3.6 |
| D3 | One tenant per broker | Constraint | Operator, 2026-12-01 | Binding | Operator |
| D4 | Options and perpetuals, opening shorts allowed | Outcome | Operator, 2026-12-01 | Binding | Operator |
| D5 | The broker's own order policy is not extended; a separate policy system is to replace it | Constraint | Operator, 2026-12-01 | Binding | Operator |
| D6 | The trade-only session key is enough for orders and the reads they need | Assumption | Derive access-scope documentation; not tried | Unresolved | Testnet (tasks 7.2); if false, revise the key's scopes with the operator |
| D7 | Order history is complete and prompt enough to recover an order | Assumption | Derive API reference; not tried | Unresolved | Testnet (tasks 7.4); if false, revise lookup |
| D8 | A later CCXT release (4.5.94 read) serves Derive and breaks only `withdraw` and `sign` | Assumption | Package read and offline captures: 4.5.94 serves Derive offline; it also removed `defineRestApi` and CoinEx (design.md) | Revised; the venue itself is unproven until testnet | Tasks 3.1 to 3.6 |
| D9 | Request form, lookup window and module layout | Design choice | design.md | Delegated | Implementer, keeping the outcomes |

## Impact

- `package.json`, `bun.lock`; withdrawal and travel-rule code; credentials and broker construction; order, lookup and validation code; schemas and the package contract; README, POLICY.md and CHANGELOG. No protobuf change is planned.
- Existing payloads and other venues' behavior are unchanged.
- **BREAKING** for a configured Derive account only: it needs a subaccount and a session key, and `Call`, withdrawals, transfers and caller-supplied credentials are refused.
- Operators: until a replacement policy exists, limits come from the key's scope, subaccount and expiry, from the funds in the subaccount, and from the approval made in the client. Use a dedicated subaccount holding no more than you accept losing.
