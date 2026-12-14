# Root script path repair

Repository scripts are executable project tooling, not documentation assets. Keep command targets and fixtures under the root `scripts/` directory so npm, Docker Compose, tests, and shell entry points resolve them from a checkout.

This repair moves the existing `docs/scripts/` tree to `scripts/`, preserves its relative layout, and restores the portable HTTP smoke check. The smoke check uses PATH-resolved Node/curl, an isolated temporary environment/data directory, a health-based startup wait, and HTTP status assertions. The model-driven E2E and remote PostgreSQL helpers also avoid hard-coded WSL/Windows curl and `wslpath` assumptions.

Validation performed:

- `npm run check` and `npm run build`
- `npm test -- --test-concurrency=1` (464/464)
- `npm run test:integration:local` and `bash scripts/test-integration-local.sh` (each 11 pass, 1 PGlite cancellation limitation skipped)
- source and dist HTTP smoke checks
- offline Doris manifest check and business/Doris focused tests (11/11)

The real PostgreSQL cancellation test still requires a real PostgreSQL server; the local MySQL suite requires a configured test DSN. Real-model E2E was not run as part of this path repair.
