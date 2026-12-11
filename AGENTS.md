# D4t4gent Development Instructions

## Project Vision

D4t4gent is an autonomous data analysis workspace with secure, read-only database access, general-purpose analytical execution, evidence-backed answers, and generative UI.

## Architecture Principles

- Preserve the Pi Agent SDK and existing database security infrastructure.
- Prefer general-purpose capabilities over task-specific atomic tools.
- Extend analytical capabilities through Skills and internal libraries.
- Separate data access, computation, evidence validation, and presentation.
- Reuse authorized datasets instead of copying raw data into model context.
- Preserve numerical precision, data lineage, and account isolation.
- Never execute untrusted model-generated code in the host application.
- Never expose database credentials, model secrets, or Docker sockets to the analysis sandbox.
- Keep security requirements enforced by runtime mechanisms.
- Prefer incremental, backward-compatible changes.
- Do not introduce new frameworks without a demonstrated requirement.
- Do not replace working components solely for architectural consistency.

## Architecture Documentation

Before implementing architectural changes, read:

- docs/architecture-v2/architecture.md
- docs/architecture-v2/tool-contracts.md
- docs/architecture-v2/workspace-design.md
- docs/architecture-v2/sandbox-security.md
- docs/architecture-v2/skills-design.md
- docs/architecture-v2/presentation-protocol.md
- docs/architecture-v2/migration-plan.md
- docs/architecture-v2/evaluation-plan.md
- docs/architecture-v2/progress.md

## Development Workflow

1. Inspect actual source code and Git status.
2. Preserve existing uncommitted user changes.
3. Identify the smallest coherent implementation.
4. Implement and test the change.
5. Run relevant type checks, unit tests, integration tests, and security tests.
6. Update architecture documentation and progress records.
7. Report incomplete work, regressions, and unresolved risks.

## Prohibited Practices

- Adding a new model tool for every statistical method.
- Hardcoding visualization layouts for every business scenario.
- Bypassing database authorization or SQL guards.
- Executing arbitrary code in the service process.
- Allowing cross-account dataset or artifact access.
- Inventing analysis values or evidence references.
- Removing failing tests to obtain successful builds.
- Performing unauthorized production deployments.
- Replacing existing architecture without verified necessity.

## Completion Requirements

A change is complete only when the implementation, tests, security boundaries, documentation, and compatibility behavior are consistent.

Architecture decisions must be justified by actual source code, measurable results, and project requirements.
