import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { HttpsSandboxManager } from "../src/analysis/execution/sandbox-manager.js";
import type { SandboxJob } from "../src/analysis/execution/protocol.js";

const manager = new HttpsSandboxManager({ owners: [], url: process.env.DATA_AGENT_PYTHON_SANDBOX_URL ?? "",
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
