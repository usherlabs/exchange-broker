# session-key-accounts Specification

## Purpose
Accounts that act through a session key on a subaccount, never through a wallet owner's key, and what the broker refuses on them.

## Requirements
### Requirement: A Derive account acts through a session key
A configured Derive account SHALL consist of the owner's wallet address, a session private key and one subaccount, and the broker SHALL act for that owner with that key only.

#### Scenario: Valid account
- **WHEN** the broker starts with an owner address, a session key that belongs to another address, and a subaccount
- **THEN** orders name the owner as owner, the session key's address as signer, and the configured subaccount

#### Scenario: Owner key supplied
- **WHEN** the private key belongs to the owner's address
- **THEN** the broker fails to start and the error contains no key material

#### Scenario: Subaccount missing
- **WHEN** the account has no valid subaccount
- **THEN** the broker fails to start and names the missing setting

### Requirement: A request cannot redirect a session-key account
The broker SHALL NOT let a request change the owner, signer, subaccount or credentials of a session-key account, for that request or any later one.

#### Scenario: Owner or subaccount override
- **WHEN** a request supplies another wallet or subaccount
- **THEN** it is refused before any private venue call, and the next valid request uses the configured values

#### Scenario: Caller-supplied credentials
- **WHEN** an account action or account stream for Derive carries an API key and secret in its metadata
- **THEN** those credentials are not used

#### Scenario: Unknown account selected
- **WHEN** a request selects an account that is not configured
- **THEN** the action fails and no other account is used

#### Scenario: Balance read
- **WHEN** balances are requested for a Derive account
- **THEN** the result covers the configured subaccount only

### Requirement: A session-key account refuses actions that are not trading
The broker SHALL refuse generic method calls, withdrawals, internal transfers and leverage changes for a session-key account before any private venue call.

#### Scenario: Generic call
- **WHEN** `Call` names any client method for a Derive account, including a signing method
- **THEN** it is refused and no signature or login header is returned

#### Scenario: Withdrawal
- **WHEN** a withdrawal is requested for a Derive account under a policy that permits all withdrawals
- **THEN** it is refused

#### Scenario: Other venues
- **WHEN** the same actions are requested for an account that is not a session-key account
- **THEN** they behave as before this change

### Requirement: A session-key account can prepare and confirm deposits
The broker SHALL allow `PrepareDeposit` and `Deposit` for a session-key account, both of which only read, and SHALL credit a deposit to the owner's address.

#### Scenario: Venue without deposits
- **WHEN** `PrepareDeposit` or `Deposit` is requested for a Derive account and Derive deposits are not implemented
- **THEN** it fails with `deposit_method_unsupported` before any private venue call

#### Scenario: Credited account
- **WHEN** a deposit account is read for a session-key account
- **THEN** it is the owner's address, never the session key's

### Requirement: Session key material is not disclosed
The broker SHALL NOT place a session private key or a login signature in responses, errors, logs, telemetry or archives.

#### Scenario: Venue error repeats a request
- **WHEN** a venue or client error contains the session key or a login signature
- **THEN** every output of the broker omits it

