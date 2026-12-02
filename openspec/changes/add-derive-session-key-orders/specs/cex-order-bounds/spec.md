## MODIFIED Requirements

### Requirement: Orders can be found by client order id
`GetOrderDetails` SHALL accept exactly one of `orderId` or `clientOrderId`. It SHALL resolve a client order id through the venue's native lookup, or, on a venue enabled for contract orders that has no native lookup, by exact match within a bounded window of open and completed orders that starts at a time the caller states. It SHALL NOT report that an order was never placed because the search did not observe it.

#### Scenario: Recovery after a crash
- **WHEN** a client submitted an order with client order id X and asks for `clientOrderId: X`
- **THEN** the broker returns that order's details

#### Scenario: Recovery on Derive
- **WHEN** a client lost the reply to a Derive order with client order id X and asks for X with a start time before submission
- **THEN** the broker returns the one order carrying X, whether open, filled, cancelled or expired

#### Scenario: Start time missing
- **WHEN** a bounded search is needed and the caller states no start time
- **THEN** the action fails with `INVALID_ARGUMENT`

#### Scenario: Several orders match
- **WHEN** more than one order in the window carries the client order id
- **THEN** the action fails with reason `client_order_id_ambiguous` and none is chosen

#### Scenario: Window not fully read
- **WHEN** the search reaches its bound before the window is fully read and cannot establish a single match
- **THEN** the action fails with reason `order_lookup_incomplete`

#### Scenario: No match observed
- **WHEN** the fully read window contains no order with the client order id
- **THEN** the action fails with `NOT_FOUND`, worded as not observed in that window

#### Scenario: Venue without client order id lookup
- **WHEN** the venue offers no lookup by client order id and is not enabled for the bounded search
- **THEN** the action fails with `FAILED_PRECONDITION` and reason `client_order_lookup_unsupported`
