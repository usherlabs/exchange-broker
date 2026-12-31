## Status
| Status | Meaning |
| --- | --- |
| `tested` | A deposit prepared by the broker was signed and credited, and `Deposit` confirmed it. The entry gives the date and network |
| `built` | Implemented and tested against recorded replies. No such deposit has been credited |
| `planned` | Researched, not implemented |
| `blocked` | Cannot be implemented now; the reason is given |

Only a credited deposit makes a venue `tested`. A simulation or a live prepared answer does not. A testnet credit counts and is shown as testnet. A method that was not tried is named, so one tested method does not cover the others.

## Decisions
1. **Registry.** One entry per CCXT id: `parse`, `prepare`, `confirm`, `status` and `evidence`. `PrepareDeposit` and `Deposit` look the venue up. A venue without an entry fails with `deposit_method_unsupported`.
2. **An untested venue is usable and says so.** Its answer carries the warning "No deposit prepared for this venue has been confirmed yet; send a small amount first." The caller shows warnings to the person who signs. Refusing until tested would make testing impossible.
3. **One source for the README table.** The table comes from the registry, and a test fails when they differ.
4. **Read what can be read.** Addresses, tokens, minimums and fees come from the venue's API or contract. A pinned address needs a primary source in the code, and a check on chain where the contract offers one.
5. **Refuse rather than lose.** Each venue lists what loses funds, with a test for each case.
6. **Native fee.** `credit.nativeFeeAtoms` is what the call spends in the chain's coin on top of the asset, or `null`. `call.valueAtoms` must equal that fee, plus the amount when the asset is native. The caller can then bound it.
7. **Stable answers.** A caller prepares again before it sends, and refuses a call that changed. A venue that issues a signature or an address per request must therefore get the same one back while it is valid.
8. **What preparing may do.** It may ask the venue to issue a deposit address or a signature. It never moves funds.
9. **A second step after the credit.** Some venues credit a funding balance first. The broker makes that transfer through `InternalTransfer` with a delegated key, and the prepared deposit has `requiresBrokerTransfer`. A step that needs the wallet owner's key is not possible.
10. **Confirmation without a transaction hash.** Nado and Pacifica do not report one. Pair the account's deposits of one amount on chain with the venue's records of it, in order, a record at most ten minutes after its deposit's block. Confirm a transaction only when one record can be of no other deposit, so that one record never confirms two. Otherwise answer `pending`.
11. **A reported failure.** No venue's documentation says that its failed or rejected state is final, and Paradex says a failed deposit can be retried. `Deposit` answers `pending` and says to check before sending again.

## Venues
Facts are from research on 2026-12-29 and are checked again when a venue is built.

| Order | Venue | Way in | Needs first | Main risk |
| --- | --- | --- | --- | --- |
| Test 1 | Hyperliquid | Built: four methods | A signed deposit | A plain transfer to the USDC deposit wallet is lost |
| Test 1 | Lighter | Built: `ZkLighter.deposit` on Ethereum | A signed deposit | A plain transfer to the contract goes to the treasury |
| Next | Variational (not in CCXT) | None for third parties: its own wallet submits a permit from its web app | An answer from the venue | A plain transfer to a settlement pool is locked |
| Wave 1 | Nado | `Endpoint.depositCollateral` on Ink | Nothing | 5 USD minimum is not in the API; no transaction hash |
| Wave 1 | Polymarket | `ExchangeV1.deposit` of pUSD on Polygon | Nothing | Only pUSD; the documented minimum differs from the contract's |
| Wave 1 | Pacifica | `PcfaBridge.deposit` of USDC on Arbitrum | Nothing | Below 10 USDC is lost, and the contract accepts it |
| Wave 1 | Aster | `AstherusVault.depositFor` on Ethereum, BNB Chain and Arbitrum | Pinned vault addresses | The `broker` value selects spot or perps; no testnet deposits |
| Wave 1 | Derive | Registered deposit address on Ethereum | A change to the rule that refuses deposits on Derive accounts | Sources disagree on the minimum: 5 or 10 USD |
| Wave 2 | ModeTrade, WOOFi Pro | The same Orderly `Vault.deposit`, with another broker id | Native fee | A wrong broker id credits another account |
| Wave 2 | Paradex | StarkGate `depositWithMessage` on Ethereum | Native fee; the account derived from the wallet address | The EVM address as recipient loses the deposit |
| Wave 3 | Hibachi | Settlement contract on Arbitrum | An account made in the venue's app | A deposit not above the fee is rejected |
| Wave 3 | Extended | `PerpSettlement.deposit` on Arc | The account's position id, read with an API key | CCXT and part of the documentation describe a retired route |
| Wave 3 | GRVT | `GRVTBridgeProxy.deposit` on Ethereum | A signature from the venue; a stable answer; a second step | The funding address takes internal transfers only |
| Wave 3 | ApeX | zkLink `depositERC20` on several chains | A registered key; a second step | Funds stay in the funding account until moved |
| Wave 4 | dYdX | Bridge to the user's dYdX address, then a dYdX transaction | A way for the wallet to sign the second step | Funds stop half way without it |

Within a wave, a venue that an operator will use goes first.

## Not covered
- Lighter's deposit addresses on other chains, which can be cheaper than Ethereum, are a separate follow-up.
- Routes from chains other than those listed, and source chains that are not EVM.

## Risks
- Venues change contracts and APIs. A venue that no longer matches its checks must fail, not fall back.
- Accepted: the venue contracts are proxies or can be upgraded, and their implementations are not pinned. An upgrade that keeps what the broker reads is not noticed.
- `built` can be read as safe. The warning and the README wording say that it is not proven.
