## Decisions
- A pure function in `src/helpers/log-level.ts` turns the raw value into a level, so tests need no process environment or module reload. `logger.ts` calls it once and applies the result to both tslog and LogLayer.
- An unknown value does not throw. The package is also imported as a library, and a host application may use `LOG_LEVEL` for its own values.
- `LOG_LEVEL=debug` shows `debug` and above. Trace lines need `LOG_LEVEL=trace`.
