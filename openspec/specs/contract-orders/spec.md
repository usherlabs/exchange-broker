# contract-orders Specification

## Purpose
Option and perpetual orders: how a contract order names its contract, is bounded by policy, and reports its outcome.

## Requirements
### Requirement: A contract order names exactly one contract
`CreateOrder` SHALL accept, on an enabled venue, an order for one option or perpetual identified by its exact CCXT symbol, with an explicit side, and SHALL trade that contract or none.

#### Scenario: Option order
- **WHEN** a valid order names an active option
- **THEN** the venue receives that option's instrument, the stated side, amount, limit price, fee cap, time in force and client order id

#### Scenario: Opening a short
- **WHEN** a sell order without reduce-only names an active option or perpetual
- **THEN** it is submitted, and the venue's margin rules decide whether it is accepted

#### Scenario: Absent or expired contract
- **WHEN** the symbol is unknown, inactive or expired
- **THEN** the action fails and no order is sent

#### Scenario: Venue not enabled
- **WHEN** a contract order is requested on a venue that is not enabled for it
- **THEN** the action fails and no order is sent

#### Scenario: Pair order on an enabled venue
- **WHEN** an order on Derive uses from and to tokens instead of a contract symbol
- **THEN** it is refused and no order is sent

### Requirement: Contract order bounds are exact
A contract order SHALL state amount, limit price, maximum fee per unit of volume, time in force and client order id, and the broker SHALL send those values unchanged or refuse the order.

#### Scenario: Amount off step or price off tick
- **WHEN** the amount is not a multiple of the amount step, or the price is not a multiple of the tick size
- **THEN** the order is refused and no order is sent

#### Scenario: Missing bound
- **WHEN** the limit price, maximum fee, time in force or client order id is missing
- **THEN** the action fails with `INVALID_ARGUMENT`

#### Scenario: Client order id too long
- **WHEN** the client order id is longer than the venue accepts
- **THEN** the action fails with `INVALID_ARGUMENT` and the id is not shortened

#### Scenario: Extra parameters
- **WHEN** the payload contains fields outside the contract form, such as trigger, wallet or venue parameters
- **THEN** the action fails with `INVALID_ARGUMENT`

### Requirement: Reduce-only is honored or refused
The broker SHALL pass a requested reduce-only flag to the venue, and SHALL refuse it where the venue does not support it for that order.

#### Scenario: Supported
- **WHEN** an immediate-or-cancel or fill-or-kill order on Derive sets reduce-only
- **THEN** the venue receives it as reduce-only

#### Scenario: Unsupported
- **WHEN** a resting order on Derive sets reduce-only
- **THEN** the action fails with `INVALID_ARGUMENT` and no order is sent

### Requirement: Existing order policy is applied without being bypassed
The broker SHALL admit a contract order only under an existing policy that admits every market of that exchange, and SHALL refuse it when the policy sets limits that cannot be applied to a contract.

#### Scenario: Exchange not admitted
- **WHEN** no policy entry admits every market of the exchange
- **THEN** the order is refused

#### Scenario: Token limits present
- **WHEN** the policy sets from/to token limits
- **THEN** the contract order is refused with a reason that says the limits cannot be applied

### Requirement: Uncertain placement is reported as unknown
After submission starts, the broker SHALL report a contract order as rejected only for a venue reply established to mean rejection, SHALL otherwise report its outcome as unknown, and SHALL NOT resend it.

#### Scenario: Confirmation timeout
- **WHEN** the venue answers with a confirmation timeout or an internal error
- **THEN** the action reports `order_outcome_unknown` with the client order id

#### Scenario: Connection lost
- **WHEN** the connection fails after the request was sent
- **THEN** the action reports `order_outcome_unknown`, and the venue received one order request

#### Scenario: Established rejection
- **WHEN** the venue rejects the order for insufficient margin
- **THEN** the action reports a rejection with that reason

### Requirement: Contract order results come from the venue
Order results SHALL carry the venue's status, filled amount, average price and fee where reported, and SHALL NOT infer cost, fills or fees from the limit price.

#### Scenario: Filled order
- **WHEN** an order fills at a price better than its limit
- **THEN** the reported average and cost reflect the fill price, and the fee is the venue's

#### Scenario: No fill
- **WHEN** an immediate-or-cancel order fills nothing
- **THEN** the result shows zero filled and no cost above zero

#### Scenario: Expired order
- **WHEN** the venue reports an order as expired after a partial fill
- **THEN** the result shows it as expired, with its filled amount

### Requirement: Contract orders can be validated without placement
`ValidateAction` SHALL apply the same checks as a contract order and return the normalized symbol, contract type, side, amount, price, maximum fee with its unit, time in force, reduce-only flag and subaccount, or every refusal reason, and SHALL call no mutating venue method.

#### Scenario: Valid order
- **WHEN** a valid contract order is validated
- **THEN** the result carries its normalized terms and nothing is placed

#### Scenario: Same refusal
- **WHEN** an order that placement would refuse before submission is validated
- **THEN** the result lists that refusal

