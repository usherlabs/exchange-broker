## Why
The broker could send venue requests through a Verity prover and return the proof with the answer. This option is retired.

## What Changes
- **BREAKING** The package no longer accepts `useVerity` and `verityProverUrl`, and the CLI refuses `--verityProverUrl`.
- **BREAKING** `ActionResponse.proof` is gone. Field number 2 and the name `proof` are reserved.
- **BREAKING** A batch child's `response` holds only `result`.
- Request metadata `verity-t-redacted` and `verity-proof-timeout` has no effect.

## Impact
REST requests of every exchange use the platform fetch, as they did without a prover. Results, errors and order handling do not change.
