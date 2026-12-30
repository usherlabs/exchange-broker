## 1. Shared base
- [x] 1.1 Move Hyperliquid and Lighter into one registry; the handlers name no venue
- [x] 1.2 One shared test runs the common rules against every venue
- [x] 1.3 Status, evidence and the untested warning come from the registry, and a test holds the README table to it
- [ ] 1.4 Add `credit.nativeFeeAtoms` here and in the caller's copy of the format, before a release carries it

## 2. Tests with real deposits
- [ ] 2.1 Hyperliquid: one signed Sepolia deposit through `cctp-hypercore`, confirmed by `Deposit`
- [ ] 2.2 Lighter: one signed Sepolia deposit, confirmed by `Deposit`
- [ ] 2.3 Mark the tested methods with date and network

## 3. Variational
- [ ] 3.1 Ask the venue whether a deposit sent by the user is credited, how a transfer id is issued, and whether third parties may integrate
- [ ] 3.2 Implement it if the answer allows; otherwise keep it `blocked` with the reason

## 4. Wave 1: one call, no format change
- [ ] 4.1 Nado
- [ ] 4.2 Polymarket
- [ ] 4.3 Pacifica
- [ ] 4.4 Aster
- [ ] 4.5 Derive, after its refusal rule is changed

## 5. Wave 2: native fee
- [ ] 5.1 ModeTrade and WOOFi Pro through one Orderly module
- [ ] 5.2 Paradex

## 6. Wave 3: venue account, signature or second step
- [ ] 6.1 Hibachi
- [ ] 6.2 Extended
- [ ] 6.3 GRVT
- [ ] 6.4 ApeX

## 7. Wave 4
- [ ] 7.1 dYdX, once a wallet can sign the second step
