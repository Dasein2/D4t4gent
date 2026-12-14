# D4t4gent Python Runner

Phase 1 runs each Python request in a fresh gVisor container on a dedicated Linux runner. The Workbench backend submits typed, authorized saved results over HTTPS. The deployment defaults to the existing SQL tools until an authenticated account is in the allowlist and the runner reports a healthy pinned image.

## Operate the runner

1. Provision a dedicated Linux host or VM with cgroup v2, Docker, gVisor `runsc`, and Node 24. Register `runsc` with the dedicated local Docker daemon. Keep the daemon socket local to the control process and use the host cgroup namespace for the runner itself. [gVisor Docker setup](https://gvisor.dev/docs/user_guide/quick_start/docker/)
2. Build a Python 3.12 image with the reviewed, digest-pinned base for the target architecture. Use the locally installed immutable image ID returned by Docker as the runner and application pin.

   ```sh
   docker build --network=none \
     --build-arg PYTHON_BASE='python:3.12-slim-bookworm@sha256:<verified-base-digest>' \
     -t d4t4gent-python:phase1 sandbox
   docker image inspect --format '{{.Id}}' d4t4gent-python:phase1
   ```

3. Provide a TLS certificate for the runner address and a dedicated random token of at least 32 bytes encoded as base64url or hex. Inject these values through protected service configuration. For a private CA, configure the app client's trust with `NODE_EXTRA_CA_CERTS`.

| Runner environment | Value |
| --- | --- |
| `SANDBOX_IMAGE` | Immutable local image ID `sha256:…` |
| `SANDBOX_TOKEN` | Shared control-plane credential |
| `SANDBOX_TLS_CERT_FILE`, `SANDBOX_TLS_KEY_FILE` | TLS chain and key on the runner host |
| `SANDBOX_LISTEN_HOST`, `SANDBOX_LISTEN_PORT` | Defaults to `127.0.0.1:9443`. Use a private interface and allow the app host only when they are separate. |
| `SANDBOX_DOCKER_BIN`, `SANDBOX_DOCKER_SOCKET` | Absolute local paths, default `/usr/bin/docker` and `/var/run/docker.sock` |
| `SANDBOX_ISOLATION_VERIFIED` | Set `1` in a dedicated test environment to run synthetic acceptance. Promote the same verified configuration to an app-facing endpoint only after acceptance. |

Run `node sandbox/runner.mjs` under a service supervisor with automatic restart after unexpected exit. Startup reconciles the runner's Docker containers before reporting healthy. Use the application-side environment values below and run `node --import tsx sandbox/verify-runner.ts`. The test sends synthetic inputs and probes typed round-trips, file and network isolation, resource limits, deadlines and cancellation. For a Pi end-to-end test with the same real runner, set `D4T4GENT_TEST_REAL_PYTHON=1` and run `node --import tsx --test tests/python-execution.test.ts`.

| Application environment | Value |
| --- | --- |
| `DATA_AGENT_V2_EXECUTE_CODE` | `1` after runner acceptance. Default is disabled. |
| `DATA_AGENT_PYTHON_SANDBOX_OWNERS` | Comma-separated authenticated owner IDs such as `account/<uuid>` |
| `DATA_AGENT_PYTHON_SANDBOX_URL` | HTTPS origin of the private runner with a matching trusted certificate |
| `DATA_AGENT_PYTHON_SANDBOX_IMAGE` | Same immutable image ID as the runner |
| `DATA_AGENT_PYTHON_SANDBOX_TOKEN` | Same dedicated control-plane credential as the runner |

A deployment rollback can disable the flag and restart the app. The current app keeps already committed datasets and precise evidence available after disabling computation. To remove the worker service, allow active runs to finish or cancel them before stopping the independent runner.

## Phase 7A: optional science image (Linux amd64, CPython 3.12)

The default BuildKit target `minimal` is the original standard-library runtime. The optional target `science` uses a disposable wheel download stage, not network access in a job. Pin the base and record the resulting immutable image ID. Do not reuse the Phase 1 image ID. Example on the designated build host:

~~~sh
docker build --target science --platform linux/amd64 --build-arg PYTHON_BASE='python:3.12-slim-bookworm@sha256:<verified-base-digest>' -t d4t4gent-python:science sandbox
~~~

Only wheels matching the reviewed hashes may enter the network-free installation stage; pip check is required. The lock was produced with uv 0.10.9: `uv pip compile sandbox/requirements.in --python-version 3.12 --python-platform x86_64-unknown-linux-gnu --no-build --generate-hashes --exclude-newer 2026-02-01 --no-header --no-annotate --default-index https://pypi.org/simple -o sandbox/requirements.lock`. On upgrade review all package versions and hashes, update SCIENCE_LOCK and SCIENCE_PACKAGES in src/analysis/execution/environment.ts, rebuild and requalify. Python patch version is pinned by image, reported by the runner. Keep one BLAS/Polars thread, UTC and an explicit estimator seed. Python random defaults to 42; use NumPy default_rng(42) and random_state=42 separately. Reproducibility still depends on the algorithm and CPU.

Enable SANDBOX_SCIENCE=1 on the isolated test runner. With the exact pin and existing TLS settings run `node --import tsx sandbox/verify-runner.ts --science`. This adds an exact two-input DataFrame join, Polars round trip, CSV/JSON export requests, SciPy and repeated statsmodels/sklearn fits. Only after successful isolation and resource checks enable DATA_AGENT_V2_WORKSPACE, DATA_AGENT_V2_EXECUTE_CODE and DATA_AGENT_V2_SCIENCE for the allowed account. A missing lock, invalid package set or unavailable runner must leave the tool unavailable. To roll back disable execution first; restore the validated minimal image and matching pins before re-enabling the original profile.

`workspace.frame(alias, engine="pandas")` preserves Python objects instead of inferring float for nullable integers. For Polars use engine="polars". Use `workspace.save_frame(alias, frame, schema=[...])` with explicit columns in order. Replace NaN deliberately; infinities and sub-microsecond datetimes are refused. `workspace.export(alias, "csv")` or `workspace.export(alias, "json")` references a saved output; this never reads a file from a container. See skills/statistical-analysis/examples/science.md.

### Acceptance command

Run `npm run accept:science` from the app checkout with the four application-side runner variables above, including a dedicated account/eval grant. Use a staging runner only: isolation tests exercise enforced process, memory and cancellation limits. The command never provisions a container host, never enables production, and fails on any missing prerequisite. The synthetic comparison writes .tmp/science-acceptance.json only after the earlier checks pass. Monitor aggregate runtime counters via the admin-only GET /api/admin/analysis-runtime endpoint.

## Python SDK

```python
from decimal import Decimal, localcontext

rows = workspace.load("orders")
with localcontext() as context:
    context.prec = 64
    total = sum((row["amount"] for row in rows if row["amount"] is not None), Decimal("0"))

workspace.save("totals", [{"amount": total}], schema=[("amount", "decimal")])
```

`workspace.describe("orders")` returns the saved input's columns, row count, version hash, parent IDs and completeness. `workspace.load` returns rows as dictionaries. `workspace.save` accepts dict rows or positional rows with an explicit named schema. The initial image uses the Python standard library. Data created by Python is a derived result with its own versions; the app validates the structure and requires evidence review for the resulting answer.

See [operating limits and security](../docs/architecture-v2/sandbox-security.md) for the isolation profile and [storage contract](../docs/architecture-v2/workspace-design.md) for versioning, atomic publication and cleanup.
