## ADDED Requirements

### Requirement: Hyperliquid deposits are described as a method
For Hyperliquid, the broker SHALL return the deposit method for the requested asset and network, with its contracts or address and the credited account. The credited account SHALL be the configured account.

#### Scenario: USDC from another chain
- **WHEN** a client asks for USDC from a chain that Circle's CCTP supports
- **THEN** it receives one `cctp-hypercore` method with the current fee and no deposit address

#### Scenario: Linked token
- **WHEN** a client asks for a token that Hyperliquid links to HyperEVM
- **THEN** it receives one `hyperevm-linked` method with the token's system address

#### Scenario: USDC on HyperEVM
- **WHEN** a client asks for USDC on HyperEVM
- **THEN** it receives one `core-deposit-wallet` method and no system address

#### Scenario: Native asset
- **WHEN** a client asks for an asset that Unit accepts on that chain
- **THEN** it receives one `unit` method with the address, the minimum and the fee estimate

### Requirement: Only the services decide what is accepted
The broker SHALL NOT hold a list of accepted tokens. It SHALL refuse with `deposit_method_unsupported` what Hyperliquid, Circle or Unit does not accept.

#### Scenario: Not accepted
- **WHEN** the service does not accept the asset on the network
- **THEN** the action fails with `deposit_method_unsupported`

#### Scenario: Ambiguous name
- **WHEN** several Hyperliquid tokens have the requested name and no token id is given
- **THEN** the action fails and names the candidates

#### Scenario: Source unavailable
- **WHEN** a source cannot be read or gives an unexpected answer
- **THEN** the action fails and no default is returned

### Requirement: Unit addresses are verified
The broker SHALL return a Unit address only when at least two of Unit's published guardian keys signed it for the configured account.

#### Scenario: Signatures do not match
- **WHEN** fewer than two signatures are valid
- **THEN** the action fails and returns no address

### Requirement: A Hyperliquid credit is confirmed from its ledger
The broker SHALL report a deposit as credited only when exactly one Hyperliquid ledger entry matches the source transaction's account, expected sender and credit.

#### Scenario: Credited
- **WHEN** the ledger holds one matching entry
- **THEN** the result is `credited` with the credited amount

#### Scenario: Arbitrum bridge
- **WHEN** the Arbitrum transaction transfers USDC from the configured account to Hyperliquid's bridge
- **THEN** the credit is matched by the transaction's hash and amount

#### Scenario: Bridge or CCTP
- **WHEN** the logs of an Arbitrum transaction show both a bridge deposit and a CCTP burn
- **THEN** the result is not `credited`

#### Scenario: Source complete without a credit
- **WHEN** Circle or Unit reports the transfer complete and the ledger has no matching entry
- **THEN** the result is `pending`

#### Scenario: Ambiguous match
- **WHEN** two ledger entries could match
- **THEN** the result is not `credited`
