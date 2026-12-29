## ADDED Requirements

### Requirement: Hyperliquid deposits are described as a method
For Hyperliquid, the broker SHALL return a deposit method with its network, contracts, credited account, balance type and current fee, and SHALL NOT return a deposit address or calldata.

#### Scenario: Testnet USDC
- **WHEN** a client asks for the USDC deposit method on Sepolia in sandbox mode
- **THEN** it receives one `cctp-hypercore` method that credits the configured account

#### Scenario: Unsupported route
- **WHEN** the network, asset or environment is not supported
- **THEN** the action fails with `deposit_method_unsupported`

#### Scenario: Fee source unavailable
- **WHEN** the fee cannot be read
- **THEN** the action fails and no default fee is returned

### Requirement: A Hyperliquid credit is confirmed from its ledger
The broker SHALL report a deposit as credited only when exactly one Hyperliquid ledger entry matches the source transaction's account, expected sender and amount after fees.

#### Scenario: Credited
- **WHEN** the ledger holds one matching entry
- **THEN** the result is `credited` with the credited amount

#### Scenario: Circle complete without a credit
- **WHEN** Circle reports the transfer complete and the ledger has no matching entry
- **THEN** the result is `pending`

#### Scenario: Ambiguous match
- **WHEN** two ledger entries could match
- **THEN** the result is not `credited`
