# action-response Specification

## Purpose
Define what `ActionResponse` carries back to a client, and which earlier fields can never be reused.

## Requirements
### Requirement: ActionResponse carries only a result
`ActionResponse` SHALL carry only `result`. Field number 2 and its name in earlier versions SHALL stay reserved.

#### Scenario: Client with an earlier contract
- **WHEN** a client that still declares field 2 decodes an answer
- **THEN** it reads the result, and field 2 has its default value
