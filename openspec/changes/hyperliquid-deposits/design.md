## Decisions
1. **Instruction (fixed; clients parse it strictly).** For `hyperliquid`, `FetchDepositAddresses` with symbol `USDC`, `chain` `SEPOLIA` and optional `params.balance`
   (`perps` by default, or `spot`) returns an array with one entry of exactly this shape:
```json
{"method":"cctp-hypercore","sourceChain":"eip155:11155111","destinationDomain":19,
 "token":"0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",
 "tokenMessenger":"0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa",
 "forwarder":"0x02e39ecb8368b41bf68ff99ff351ac9864e5e2a2",
 "account":"0x<40 lowercase hex>","balance":"perps","minFinalityThreshold":1000,
 "fee":{"minimumBps":"1","forwardAtoms":"253800"},"accountKnown":true,
 "observedAt":"2026-12-29T00:00:00.000Z"}
```
   There is no `address`, `tag` or calldata field: a client that sent USDC to an address would lose it. `account` is the configured account's wallet address, never the signer's.
2. **Sources.** The fee comes from Circle's sandbox API: `GET https://iris-api-sandbox.circle.com/v2/burn/USDC/fees/0/19?forward=true&hyperCoreDeposit=true`, using the finality threshold
   1000 entry and its highest forwarding tier. `accountKnown` is true when Hyperliquid mainnet `userRole` for the account is not `missing`. Origins are fixed constants. A failed or unexpected answer is
   an error, never a default.
3. **Scope.** Outside sandbox mode, on another network or for another asset `FetchDepositAddresses` fails with a stable `deposit_method_unsupported` error. The existing deposit policy still applies,
   and `ValidateAction` applies the same checks.
4. **Credit.** `Deposit` for `hyperliquid` takes the Sepolia transaction hash, the burned amount and the account. It reads Circle's message for that transaction
   (`GET https://iris-api-sandbox.circle.com/v2/messages/0?transactionHash=<hash>`) and checks amount, forwarder and the account in the hook. It then looks for one Hyperliquid testnet
   `userNonFundingLedgerUpdates` entry of type `send`, from `0x0b80659a4076e9e93c7dbe0f10675a16a3e5c206` to that account, in USDC, for the burned amount minus the executed fee, not earlier than the source transaction.
   Neither service gives the time of the source transaction, so the request must carry it in the existing `since` field. A time that is too early can match an earlier deposit of the same amount.
   Outside sandbox mode `Deposit` keeps its existing CCXT lookup.
5. **Answers.** One match is `credited`, with the credited amount in `observedAmount` and the burned amount in `expectedAmount`. No match is `pending` when Circle knows the transaction and `not_found` when it does not.
   More than one possible match is `pending` with a reason. Circle's own "complete" status is never reported as credited. A mismatch of account or amount is the existing mismatch error.
6. **Placement.** One new helper module for the instruction and one for the credit. Handlers only route. No new RPC action and no protobuf change.
7. **Known live example for a recorded test:** Sepolia transaction `0x483943ea70c2f710612bcc9acb0ee07aa997f2c5b8c0ee887d0ba7c72159c897` burned 5 USDC, and
   account `0x4cc612378f2fd369e8bcb90357ca4a08326eee1f` was credited 4.759463 USDC. Tests use recorded replies and never call a live service.
