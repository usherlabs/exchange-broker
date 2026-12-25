## Why
`LOG_LEVEL` honours only `debug`. Any other value, including `warn` and `error`, silently behaves as `info`. The helper that recognises a missing order (`isOrderNotFound`) has no direct test, although an error there changes the gRPC status callers see.

## What Changes
- `LOG_LEVEL` accepts `trace`, `debug`, `info`, `warn`, `error` and `fatal`, in any letter case.
- An unset or empty value means `info`. An unknown value also means `info`, and one warning names the value and the accepted levels.
- The README and `.env.sample` list the levels.
- `isOrderNotFound` gets a direct unit test. Its behaviour does not change.

## Impact
- `src/helpers/logger.ts`, a new `src/helpers/log-level.ts`, `README.md`, `.env.sample`, and two new test files.
- Operators who set `LOG_LEVEL=warn` or higher will see fewer log lines, as they asked.
