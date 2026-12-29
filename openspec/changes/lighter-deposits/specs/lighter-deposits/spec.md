## ADDED Requirements

### Requirement: A Lighter deposit is a contract call to the configured account
The broker SHALL prepare a Lighter deposit only as `ZkLighter.deposit` to the configured account's L1 address, with at most one exact approval, and SHALL NOT prepare a transfer to the contract.

#### Scenario: Token
- **WHEN** a client prepares an ERC-20 deposit
- **THEN** it receives the exact approval and the deposit call

#### Scenario: Refused by the venue
- **WHEN** the route, asset or network is not accepted, or the amount is below the minimum or off the tick
- **THEN** the action fails and returns no steps

#### Scenario: Perps margin
- **WHEN** an asset other than USDC is to go to perps and the account has not enabled it as margin
- **THEN** the action fails with `deposit_method_unsupported`

#### Scenario: Contract disagrees with the API
- **WHEN** the contract does not have the asset registered as Lighter's API says
- **THEN** the action fails and returns no steps

### Requirement: A Lighter credit is confirmed from its history
The broker SHALL report a deposit as credited only when exactly one completed entry of the account's history has the transaction hash, asset and amount.

#### Scenario: Credited
- **WHEN** one completed entry matches
- **THEN** the result is `credited`

#### Scenario: Claimable
- **WHEN** the history lists the deposit as claimable, also when it lists it as completed
- **THEN** the result is not `credited`

#### Scenario: Not one match
- **WHEN** no entry or several entries match
- **THEN** the result is `not_found` or `pending`
