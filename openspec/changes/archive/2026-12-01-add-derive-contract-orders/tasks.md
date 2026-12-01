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

Sections 4 to 8 (Derive accounts, orders, recovery, testnet and release) were not started. They are in `deferred/tasks.md`.
