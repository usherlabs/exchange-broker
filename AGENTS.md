# Repository guidance

## Source layout

- `src/server.ts` — gRPC registration and handler wiring only; do not add domain logic here.
- `src/handlers/` — RPC dispatch (`execute-action/`, `subscribe/`).
- `src/helpers/` — domain and shared utilities (`shared/`, `grpc/`, `order-book.ts`, etc.).
- Dependency direction: `server` → `handlers` → `helpers`. Helpers must not import from `server` or `handlers`.
- Import concrete helper modules (e.g. `helpers/deposit`); avoid growing `helpers/index.ts` with server utilities.
- Hard cutover rule: when an internal contract is superseded, delete its obsolete implementation, writer, reader, schema alias, compatibility view, adapter, package surface, and active documentation. A compatibility exception requires an explicit operator decision naming the owner, bounded lifetime, and removal condition.

## Layer boundary

- **CCXT:** use the published canonical release for standard exchange REST and WebSocket operations where it works faithfully.
- **Exchange Broker:** owns every exchange-specific detail that CCXT lacks, breaks or omits. This includes per-exchange deposit discovery and preparation (ABIs, deposit contracts, minimums, fund-loss guards, compliance signatures), arrival confirmation, post-deposit internal transfers, policy enforcement and operator account credentials. It exposes one venue-agnostic gRPC contract. It never holds a user wallet's owner key and never signs or broadcasts a user wallet's transaction.
- **Callers** (client applications and wallet review hosts): stay venue-agnostic. They simulate, check allowlists and bounds, obtain human review and the wallet's signature, and call the broker's `Deposit` to confirm the off-chain credit. Never design a contract that makes a caller branch on a venue's deposit shape.
- **Deposit actions:** `FetchDepositAddresses` (7) is narrow, for simple direct transfers to an address. `PrepareDeposit` (19) works in tandem with it, for deposits that need approvals, contract calls, hooks, fees, minimums or preconditions, and returns one venue-agnostic `venue-deposit/v1` EVM step plan.
- **New venues:** Hyperliquid is implemented first. Add venues without CCXT deposit support, such as Lighter and Variational, behind the same `PrepareDeposit` contract; do not add a venue-specific action or response.

## Development tooling

- Keep executable package checks in `scripts/` and reusable packaging support in `scripts/lib/package/`.
- `build.ts`, command entry points, and tests may import concrete support modules directly. Do not add compatibility forwarding modules or mix build tooling into runtime `src/helpers/`.
- Support modules must not execute command entry points or start build/verification processes when imported.

## Portable documentation and comments

- Keep repository documentation and code comments independent of any contributor's machine, operating-system account, agent harness, or private work-tracking setup.
- Use repository-relative paths, explicitly documented placeholders, and portable commands instead of personal absolute paths, local orchestration scripts, or agent-session instructions.
- Describe work by its feature or contract. Do not include private task-tracker names or task identifiers in documentation or code comments; use public pull requests, commit revisions, or release references when traceability is needed.
- Keep machine-specific setup, session metadata, and private work records outside the repository. Preserve technical requirements and verification evidence without making their use depend on those local records.
