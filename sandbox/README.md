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
