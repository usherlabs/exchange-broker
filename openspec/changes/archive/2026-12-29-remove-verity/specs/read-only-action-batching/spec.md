## MODIFIED Requirements

### Requirement: One batch has one exchange and credential context

A batch SHALL inherit `cex`, authentication metadata, and account-selection metadata from the outer request. Child requests MUST NOT override exchange, credentials, account selector, authorization metadata, or transport policy.

#### Scenario: Secondary account batch is executed

- **WHEN** the outer metadata selects `secondary:N` and every child is valid
- **THEN** every child MUST use the same resolved secondary broker account
- **AND** no child result may claim a different account selector

#### Scenario: Request-scoped credentials are used

- **WHEN** no configured pool account is selected and valid request-scoped credentials create the broker
- **THEN** every child MUST use that same broker instance
- **AND** evidence responses MUST label the selector and credential source without returning credential values

#### Scenario: Evidence reads use the authenticated broker

- **WHEN** a batch contains fee, market-rule, or transfer-network evidence children
- **THEN** every child MUST use the authenticated broker selected for the outer request
- **AND** the batch MUST NOT create or substitute a public broker even when an underlying fact is publicly available

#### Scenario: Child attempts to override routing

- **WHEN** a child payload includes a forbidden exchange, credential, or account-routing override
- **THEN** the broker MUST reject the complete batch before executing any child

### Requirement: Batch child contracts remain independently decodable

The batch envelope SHALL preserve each child's action, symbol, correlation id, JSON result string, or sanitized error. The broker MUST NOT merge action-specific result objects into an aggregate venue schema, and consumers SHALL remain responsible for decoding each successful child result with the decoder for that action.

#### Scenario: All children succeed

- **WHEN** every child action completes successfully
- **THEN** the envelope MUST contain one success entry per child in input order
- **AND** each success entry MUST preserve the child `result` JSON string

#### Scenario: Child completion does not complete the parent RPC

- **WHEN** any non-final child invokes its success or error callback
- **THEN** the callback MUST complete only that child-local result collector
- **AND** it MUST NOT invoke the outer transport callback or outer terminal telemetry
- **AND** the outer callback MUST execute exactly once after every validated child has completed

#### Scenario: Runtime child failure occurs

- **WHEN** a structurally valid child fails during provider execution
- **THEN** the outer batch RPC MUST still complete with gRPC `OK`
- **AND** the batch MUST continue executing the remaining validated children
- **AND** the failed entry MUST contain a stable error code, sanitized message, and the same gRPC status number the action would return when called directly
- **AND** the consumer MUST be able to reject an incomplete qualification without issuing another discovery request

#### Scenario: Child result contains action-specific evidence

- **WHEN** a successful child returns a versioned trading-fee, market-rule, or transfer-network evidence document
- **THEN** batching MUST preserve that document byte-for-byte as the child result string
- **AND** batching MUST NOT replace its source digest or observation timestamp with a batch-level value
