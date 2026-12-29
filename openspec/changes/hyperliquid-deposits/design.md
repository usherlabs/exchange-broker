## Decisions
1. **Methods.** The network and the asset choose the method. USDC from another chain is `cctp-hypercore`. On HyperEVM, a token is `hyperevm-linked`, and USDC is `core-deposit-wallet`. Every other pair is asked of Unit (`unit`).
2. **No token list.** Linked tokens come from Hyperliquid's `spotMeta`, and Unit's assets, minimums and decimals from its `/flows`. Chains and contracts of Circle's CCTP are constants, because Circle publishes them in its
   documentation only. An asset that the service does not accept fails with `deposit_method_unsupported`.
3. **CCTP answer (fixed; clients parse it strictly).** The fields and their order do not change between networks. There is no `address`, `tag` or calldata field: a client that sent USDC to an address would lose it. The fee is
   Circle's finality threshold 1000 entry with its highest forwarding tier.
4. **USDC on HyperEVM.** Hyperliquid links USDC to Circle's `CoreDepositWallet`, which is not a token: it has no `decimals()`, and USDC sent to it is stuck. A deposit is a call of `deposit(amount, destinationDex)`. It has its own method
   name so that a client cannot take it for a transfer. The wallet is recognised by the contract that `spotMeta` links, not by the token's name.
5. **Ambiguous names.** When several tokens have the requested name, the action refuses and lists them as `NAME:tokenId`, which is also how a client chooses one. HYPE is recognised by its token index.
6. **Unit addresses.** An address is returned only with two valid guardian signatures for this account. The guardians sign the EIP-55 form of the account, and the t1 form of a Zcash address that Unit shows in the ZIP 320 form.
7. **Credit.** The source proves what was sent, and only the ledger proves the credit.
   - CCTP: Circle's message gives token, amount, account and fee. Circle does not give the time of the burn, so the request carries it in `since`.
   - HyperEVM: the transaction's logs give sender and amount, and its block gives the time. The sender of the transfer counts, not the sender of the transaction.
   - `CoreDepositWallet` credits perps with a `send` from the wallet, and spot with a `spotTransfer` from USDC's system address. This is so for CCTP deposits too.
   - Arbitrum bridge: Hyperliquid still credits it, so `Deposit` confirms it, while `FetchDepositAddresses` offers CCTP. USDC on Arbitrum can be either. The transaction's logs decide: a USDC transfer to the bridge is a bridge
     deposit, and a transaction that is also a CCTP burn is ambiguous. The ledger's `deposit` entry carries the Arbitrum hash, so hash and amount must match and no `since` is needed.
   - Unit: its operation names the Hyperliquid transfer by sender and nonce, and the ledger must hold that transfer.
8. **Answers.** One match is `credited`. No match is `pending`, or `not_found` when the source does not know the transaction. More than one possible match is `pending` with a reason. A mismatch of account or amount is the existing
   mismatch error. An unexpected answer is an error.
9. **Placement.** One module for each method, one for the ledger and one for reading the sources. Handlers only route. No new RPC action and no protobuf change.
10. **Rate limits.** HyperEVM's public RPC refuses bursts. A rate-limited read is tried again three times, then fails.
11. **Hyperliquid through CCXT.** Hyperliquid is read with `publicPostInfo` of the broker's own CCXT exchange, so CCXT selects mainnet or testnet. The account is always named in the request. CCXT's `fetchLedger` is not used, for two
    reasons. It first loads the markets, for which CCXT signs and sends `setReferrer` and `approveBuilderFee` for the account. It also answers with an empty list when Hyperliquid answers something other than a list, or leaves out an
    entry without a time, so a malformed answer would look like a missing credit. Whether an account exists on mainnet is read, for a testnet broker, with a second CCXT exchange that has no credentials.
