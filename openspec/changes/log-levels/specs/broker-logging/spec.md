## ADDED Requirements

### Requirement: Selectable log level
The broker SHALL log only messages at or above the level named by `LOG_LEVEL`, which is one of `trace`, `debug`, `info`, `warn`, `error` or `fatal` in any letter case. When `LOG_LEVEL` is unset or empty, the level SHALL be `info`.

#### Scenario: Warnings only
- **WHEN** the broker starts with `LOG_LEVEL=WARN`
- **THEN** `info` messages are not written
- **AND** `warn` and `error` messages are written

#### Scenario: No level set
- **WHEN** the broker starts without `LOG_LEVEL`
- **THEN** `info` messages are written and `debug` messages are not

### Requirement: Unknown log level
The broker SHALL use `info` when `LOG_LEVEL` is not an accepted level, and SHALL log one warning that names the value and the accepted levels.

#### Scenario: Unknown level
- **WHEN** the broker starts with `LOG_LEVEL=verbose`
- **THEN** one warning names `verbose` and the accepted levels
- **AND** the level is `info`
