## ADDED Requirements

### Requirement: Every deposit venue has a stated status
The broker SHALL give each deposit venue the status `tested`, `built`, `planned` or `blocked`, and the README SHALL show the same status. A venue SHALL be `tested` only after a deposit prepared by the broker was signed, credited and confirmed by `Deposit`, and its entry SHALL name the date, network and method.

#### Scenario: Simulated only
- **WHEN** a venue's prepared steps have been simulated and no deposit was credited
- **THEN** its status is `built`

#### Scenario: README differs
- **WHEN** the README table and the registry disagree
- **THEN** a test fails

### Requirement: An untested venue is named as untested
A prepared deposit for a venue or method that is not `tested` SHALL carry a warning that no such deposit has been confirmed.

#### Scenario: Built venue
- **WHEN** a client prepares a deposit for a venue with status `built`
- **THEN** the answer has the steps and the warning

#### Scenario: Planned or blocked venue
- **WHEN** a client prepares a deposit for a venue with status `planned` or `blocked`
- **THEN** the action fails with `deposit_method_unsupported` and returns no steps

### Requirement: Every venue meets the same rules
Each venue SHALL check the deposit policy first, credit only the configured account, approve only the exact amount to the called contract, and refuse a deposit that the venue would lose.

#### Scenario: Below an off-chain minimum
- **WHEN** a contract accepts an amount that the venue does not credit
- **THEN** the action fails with `deposit_amount_below_minimum`

#### Scenario: Source not confirmed
- **WHEN** an address, token or limit cannot be read or does not match the contract
- **THEN** the action fails and returns no steps

### Requirement: A fee in the chain's coin is stated
A prepared deposit SHALL state in `credit.nativeFeeAtoms` what its call spends in the chain's coin beyond the asset, and `null` when it spends nothing.

#### Scenario: Token deposit with a message fee
- **WHEN** a venue's contract needs a native payment with a token deposit
- **THEN** `call.valueAtoms` equals `credit.nativeFeeAtoms`

### Requirement: A prepared deposit is stable while it is valid
Preparing the same deposit again before `expiresAt` SHALL give the same call when the venue's terms have not changed.

#### Scenario: Signature issued by the venue
- **WHEN** a client prepares the same deposit twice and the first signature is still valid
- **THEN** both answers carry the same call

### Requirement: A credit is confirmed only from one matching record
`Deposit` SHALL report `credited` only when exactly one of the venue's records matches the deposit.

#### Scenario: Venue reports no transaction hash
- **WHEN** two records could match the same transaction
- **THEN** the result is `pending`
