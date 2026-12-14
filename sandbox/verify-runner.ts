import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { HttpsSandboxManager } from "../src/analysis/execution/sandbox-manager.js";
import type { SandboxJob } from "../src/analysis/execution/protocol.js";

const science = process.argv.includes("--science");
const manager = new HttpsSandboxManager({ owners: [], science, url: process.env.DATA_AGENT_PYTHON_SANDBOX_URL ?? "",
  image: process.env.DATA_AGENT_PYTHON_SANDBOX_IMAGE ?? "", token: process.env.DATA_AGENT_PYTHON_SANDBOX_TOKEN ?? "" });

const fixture: SandboxJob["inputs"] = [{
  alias: "sales", result_id: "res_fixture0001", version: "c".repeat(64), parents: [], synthetic: false,
  columns: [{ name: "amount", type: "decimal" }, { name: "id", type: "integer" }, { name: "as_of", type: "date" }],
  rows: [["12345678901234567890.001", "9007199254740993", "2026-02-21"]],
}];
const job = (code: string, timeout_ms = 15_000, inputs: SandboxJob["inputs"] = []): SandboxJob =>
  ({ id: "run_" + randomBytes(11).toString("hex"), code, timeout_ms, inputs });

let ready = false;
for (let i = 0; i < 12 && !ready; i++) {
  ready = await manager.healthy();
  if (!ready) await delay(1_000);
}
assert.ok(ready, "Runner did not attest the pinned gVisor image");
console.log("Pinned runsc health verified");

const isolation = await manager.run(job(`
import errno, os, resource, socket
assert os.getuid() == 65532 and os.getgid() == 65532
assert not os.path.exists("/var/run/docker.sock")
assert not os.path.exists("/data")
assert "SANDBOX_TOKEN" not in os.environ and "DATA_AGENT_MODEL_API_KEY" not in os.environ
root_mount = next(line.split() for line in open("/proc/mounts") if line.split()[1] == "/")
assert "ro" in root_mount[3].split(",")
tmpfs = os.statvfs("/tmp")
assert 0 < tmpfs.f_blocks * tmpfs.f_frsize <= 64 * 1024 * 1024
assert resource.getrlimit(resource.RLIMIT_NOFILE) == (128, 128)
with open("/tmp/workspace-probe", "w") as handle: handle.write("isolated")
assert all(name == "lo" for _, name in socket.if_nameindex())
try:
    with socket.create_connection(("192.0.2.1", 443), timeout=0.5): pass
except OSError as error:
    assert error.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH, errno.EACCES, errno.EPERM)
else:
    raise AssertionError("Unexpected network access")
assert workspace.describe("sales")["row_count"] == 1
row = workspace.load("sales")[0]
workspace.save("measured", [row], schema=[("amount", "decimal"), ("id", "integer"), ("as_of", "date")])
print("isolated")
`, 15_000, fixture), AbortSignal.timeout(20_000));
assert.deepEqual(isolation, { status: "succeeded", stdout: "isolated\n", stderr: "", outputs: [
  { alias: "measured", columns: fixture[0]!.columns, rows: fixture[0]!.rows },
] });
console.log("Isolation, lack of secret and socket access, and exact typed round-trip verified");

if (science) {
  assert.ok(manager.environment);
  const inputs = [...fixture, { ...fixture[0]!, alias: "targets", result_id: "res_fixture0002",
    columns: fixture[0]!.columns.slice(1, 2), rows: [["9007199254740993"]] }];
  const run = (code: string) => manager.run(job(code, 40_000, inputs), AbortSignal.timeout(45_000)) as Promise<any>;
  const frame = await run(`
import pandas, polars, pyarrow as pa, duckdb
x = workspace.frame("sales")
y = workspace.frame("targets")
merged = x.merge(y, on="id", validate="one_to_one")
with duckdb.connect(":memory:", config={"threads":"1", "enable_external_access":"false", "memory_limit":"96MB"}) as con:
    con.register("a", pa.Table.from_pandas(x, preserve_index=False))
    con.register("b", pa.Table.from_pandas(y, preserve_index=False))
    actual = con.sql("select a.amount, a.id from a join b using(id)").fetchall()
    assert actual == [(x.amount.iloc[0], x.id.iloc[0])]
schema = [("amount", "decimal"), ("id", "integer"), ("as_of", "date")]
workspace.save_frame("joined", merged, schema=schema)
workspace.save_frame("polars", workspace.frame("sales", engine="polars"), schema=schema)
workspace.export("joined", "json")
workspace.export("polars", "csv")
`);
  assert.equal(frame.status, "succeeded", frame.stderr);
  assert.equal(frame.outputs.length, 2);
  assert.deepEqual(frame.outputs.map((s: any) => s.rows), [fixture[0]!.rows, fixture[0]!.rows]);
  assert.deepEqual(frame.exports, [{ alias: "joined", format: "json" }, { alias: "polars", format: "csv" }]);
  const code = `
import numpy as np
from scipy.stats import ttest_1samp
from statsmodels.api import OLS, add_constant
from sklearn.linear_model import LinearRegression
x = np.arange(6, dtype=float)
y = 2*x + 1
slope = OLS(y, add_constant(x)).fit().params[1]
model = LinearRegression().fit(x[:, None], y)
t = ttest_1samp(x, 2.5).statistic
workspace.save("fit", [[float(slope), float(model.intercept_), float(t)]], schema=[("slope","float"), ("intercept","float"), ("t","float")])
`;
  const fit = await run(code);
  assert.equal(fit.status, "succeeded", fit.stderr);
  const estimates = fit.outputs[0].rows[0];
  for (const [i, expected] of [2, 1, 0].entries()) assert.ok(Math.abs(estimates[i] - expected) < 1e-10);
  assert.deepEqual((await run(code)).outputs, fit.outputs);
  const nullable = structuredClone(inputs);
  nullable[0]!.rows.push([null, null, null]);
  const nulls = await manager.run(job(`
schema = [("amount", "decimal"), ("id", "integer"), ("as_of", "date")]
for engine in ["pandas", "polars"]:
    workspace.save_frame(engine, workspace.frame("sales", engine=engine), schema=schema)
`, 40000, nullable), AbortSignal.timeout(45000)) as any;
  assert.equal(nulls.status, "succeeded", nulls.stderr);
  assert.deepEqual(nulls.outputs.map((s: any) => s.rows), [nullable[0]!.rows, nullable[0]!.rows]);
  console.log("Science profile: exact and nullable frames, DuckDB / Arrow join, exports, inference and repeat regression passed");
}

const output = await manager.run(job(`
workspace.save("overflow", (["x" * 16000] for _ in range(600)), schema=[("cell", "text")])
`), AbortSignal.timeout(20_000)) as { status: string };
assert.equal(output.status, "resource_limit");
console.log("Oversized dataset rejected");

const processes = await manager.run(job(`
import errno, os, signal, time
children = []
try:
    for _ in range(96):
        try:
            pid = os.fork()
        except OSError as error:
            assert error.errno in (errno.EAGAIN, errno.ENOMEM)
            break
        if pid == 0:
            time.sleep(10)
            os._exit(0)
        children.append(pid)
    assert 0 < len(children) < 64, len(children)
finally:
    for child in children:
        os.kill(child, signal.SIGTERM)
        os.waitpid(child, 0)
`), AbortSignal.timeout(20_000)) as { status: string; stderr: string };
assert.ok(processes.status === "succeeded" || (processes.status === "failed" && !processes.stderr), processes.stderr);
console.log("A fork burst was bounded by the verified process cgroup");

const memory = await manager.run(job(`
buffer = bytearray(600 * 1024 * 1024)
for offset in range(0, len(buffer), 4096):
    buffer[offset] = 1
`), AbortSignal.timeout(20_000)) as { status: string };
assert.equal(memory.status, "resource_limit");
console.log("Memory limit rejected a 600 MiB allocation");

const timed = await manager.run(job("while True: pass", 2_000), AbortSignal.timeout(12_000)) as { status: string };
assert.equal(timed.status, "timed_out");
console.log("Deadline terminated the entire container");

const abort = new AbortController();
const cancelled = manager.run(job("while True: pass"), abort.signal);
const stopped = assert.rejects(cancelled, { code: "SANDBOX_UNAVAILABLE" });
await delay(1_000);
abort.abort();
await stopped;
const recovery = await manager.run(job(`
import os
assert not os.path.exists("/tmp/workspace-probe")
print("recovered")
`), AbortSignal.timeout(20_000)) as { status: string; stdout: string };
assert.equal(recovery.status, "succeeded");
assert.equal(recovery.stdout.trim(), "recovered");
console.log("Cancellation and fresh per-job filesystem verified");
