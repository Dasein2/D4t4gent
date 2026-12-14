import { execFile, spawn } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { basename, isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MAX_INPUT = 16 * 1024 * 1024;
const MAX_OUTPUT = 8 * 1024 * 1024;
const LABEL = "net.d4t4gent.isolated-python=v1";
const protocol = "d4t4gent-python/1";
const env = process.env;
const image = env.SANDBOX_IMAGE ?? "";
const token = env.SANDBOX_TOKEN ?? "";
const science = env.SANDBOX_SCIENCE === "1";
let environment;
const docker = env.SANDBOX_DOCKER_BIN ?? "/usr/bin/docker";
const socket = env.SANDBOX_DOCKER_SOCKET ?? "/var/run/docker.sock";
const host = env.SANDBOX_LISTEN_HOST ?? "127.0.0.1";
const port = Number(env.SANDBOX_LISTEN_PORT ?? 9443);

if (process.platform !== "linux" || !/^sha256:[a-f0-9]{64}$/.test(image) || !/^[A-Za-z0-9_-]{43,128}$/.test(token)
    || !isAbsolute(docker) || !isAbsolute(socket) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Configure a Linux Docker host, a pinned sandbox image ID and a dedicated access token");
}
if (env.SANDBOX_ISOLATION_VERIFIED !== "1") {
  throw new Error("Target-host isolation verification is required before enabling the runner");
}

const dockerArgs = ["--host", "unix://" + socket, "--config", "/etc/d4t4gent-docker"];
const dockerEnv = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };
function control(args) {
  return exec(docker, [...dockerArgs, ...args], { env: dockerEnv, timeout: 4000, maxBuffer: 2 * 1024 * 1024 });
}
const active = new Set();
let initialized = false;
let closing = false;
let removalFailed = false;
let lastHealthy = false;
let probing;
let healthUntil = 0;

function containerArgs(name) {
  return ["create", "--name", name, "--label", LABEL, "--pull=never", "--runtime=runsc",
    "--network=none", "--ipc=none", "--cgroupns=private", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--user=65532:65532", "--workdir=/tmp",
    "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777",
    "--cpus=1", "--memory=512m", "--memory-swap=512m", "--pids-limit=64",
    "--ulimit=nofile=128:128", "--ulimit=core=0:0", "--log-driver=none",
    "--interactive", "--entrypoint=/usr/local/bin/python", image, "-I", "-B", "/opt/d4t4gent/execute.py"];
}

async function remove(name) {
  try {
    await control(["rm", "-f", name]);
  } catch (error) {
    if (!String(error.stderr).includes("No such container")) {
      removalFailed = true;
      throw error;
    }
  }
}

function attach(name, input, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(docker, [...dockerArgs, "start", "--attach", "--interactive", name],
      { env: dockerEnv, stdio: ["pipe", "pipe", "pipe"], signal });
    const chunks = [];
    let bytes = 0;
    let exceeded = false;
    child.stderr.resume(); // Container and daemon stderr are never returned over the control port.
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", chunk => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) {
        exceeded = true;
        child.kill("SIGKILL");
      } else chunks.push(chunk);
    });
    child.once("error", error => { if (!signal.aborted) reject(error); });
    child.once("close", code => resolve({ code, exceeded, bytes: Buffer.concat(chunks) }));
    child.stdin.end(input);
  });
}

function failure(status) {
  return Buffer.from(JSON.stringify({ status, stdout: "", stderr: "", outputs: [] }));
}

async function effectiveLimits(name, signal) {
  const deadline = Date.now() + 3_500;
  while (Date.now() < deadline && !signal.aborted) {
    const { stdout } = await control(["inspect", "--format={{.State.Pid}}", name]);
    const pid = Number(stdout.trim());
    if (Number.isSafeInteger(pid) && pid > 1) {
      try {
        const memberships = await readFile(`/proc/${pid}/cgroup`, "utf8");
        const group = memberships.split("\n").find(line => line.startsWith("0::/"))?.slice(3);
        const path = resolve("/sys/fs/cgroup", "." + (group ?? ""));
        if (path.startsWith("/sys/fs/cgroup/")) {
          const settings = await Promise.all(["pids.max", "memory.max", "memory.swap.max", "cpu.max"].map(file =>
            readFile(path + "/" + file, "utf8")));
          const [pids, memory, swap, cpu] = settings.map(value => value.trim());
          const [quota, period] = cpu.split(/\s+/).map(Number);
          if (pids === "64" && memory === String(512 * 1024 * 1024) && swap === "0"
              && Number.isFinite(quota) && quota > 0 && quota === period) return true;
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    await delay(80);
  }
  return false;
}

async function isolatedJob(input, timeout, clientSignal, verifyLimits = false) {
  const name = "d4t4gent-python-" + randomUUID();
  const deadline = AbortSignal.timeout(timeout);
  const signal = AbortSignal.any([deadline, clientSignal]);
  let created = false;
  try {
    signal.throwIfAborted();
    await control(containerArgs(name));
    created = true;
    signal.throwIfAborted();
    const attached = attach(name, input, signal);
    const [{ code, exceeded, bytes }, limited] = await Promise.all([
      attached,
      verifyLimits ? effectiveLimits(name, signal).catch(() => false) : true,
    ]);
    if (clientSignal.aborted) return failure("failed");
    if (deadline.aborted) return failure("timed_out");
    if (exceeded) return failure("resource_limit");
    if (!limited) return failure("failed");
    if (code !== 0) {
      const { stdout } = await control(["inspect", "--format={{.State.OOMKilled}}", name]);
      return failure(stdout.trim() === "true" ? "resource_limit" : "failed");
    }
    return bytes;
  } catch (error) {
    if (clientSignal.aborted) return failure("failed");
    if (deadline.aborted && created) return failure("timed_out");
    throw error;
  } finally {
    await remove(name);
  }
}

async function probe() {
  const { stdout } = await control(["info", "--format={{json .}}"]);
  const info = JSON.parse(stdout);
  const runtime = info.Runtimes?.runsc;
  if (info.OSType !== "linux" || info.CgroupVersion !== "2" || basename(runtime?.path ?? "") !== "runsc"
      || !runtime.status?.["org.opencontainers.runtime-spec.features"]?.includes("dev.gvisor.")
      || !info.MemoryLimit || !info.SwapLimit || !info.PidsLimit) return false;
  const pinned = await control(["image", "inspect", "--format={{.Id}}", image]);
  if (pinned.stdout.trim() !== image) return false;
  const code = "import os, time\nassert os.getuid() == 65532\nassert not os.path.exists('/var/run/docker.sock')\ntime.sleep(1.2)\nprint('d4t4gent-runsc-ready')";
  // Only the runner's fixed probe can supply environment metadata. Job output is untrusted.
  const probeCode = science ? code + "\nimport json\nprint(json.dumps(workspace.environment()))" : code;
  const outcome = JSON.parse(await isolatedJob(JSON.stringify({ code: probeCode, inputs: [] }), 8_000, new AbortController().signal, true));
  const [marker, metadata] = outcome.stdout.trim().split("\n");
  if (outcome.status !== "succeeded" || marker !== "d4t4gent-runsc-ready") return false;
  environment = science ? JSON.parse(metadata) : undefined;
  return true;
}

async function available() {
  if (!initialized || closing || removalFailed) return false;
  if (Date.now() < healthUntil) return lastHealthy;
  probing ??= probe().catch(() => false).then(healthy => {
    lastHealthy = healthy && !closing && !removalFailed;
    healthUntil = Date.now() + (lastHealthy ? 15_000 : 2_000);
    return lastHealthy;
  }).finally(() => { probing = undefined; });
  return probing;
}

function send(res, code, data) {
  if (res.destroyed) return;
  const body = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
  res.writeHead(code, { "content-type": "application/json", "content-length": body.length, "cache-control": "no-store" });
  res.end(body);
}

function authorized(req) {
  const expected = Buffer.from("Bearer " + token);
  const actual = Buffer.from(req.headers.authorization ?? "");
  return actual.length === expected.length && timingSafeEqual(expected, actual);
}

async function readJob(req) {
  const length = Number(req.headers["content-length"]);
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_INPUT || req.headers["content-type"] !== "application/json") {
    return { status: 413 };
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_INPUT) return { status: 413 };
      chunks.push(chunk);
    }
    const input = Buffer.concat(chunks);
    const job = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
    if (!/^run_[a-f0-9]{22}$/.test(job?.id) || typeof job.code !== "string" || Buffer.byteLength(job.code) > 65_536
        || !Number.isInteger(job.timeout_ms) || job.timeout_ms < 1 || job.timeout_ms > 60_000
        || !Array.isArray(job.inputs) || job.inputs.length > 8) {
      return { status: 400 };
    }
    return { status: 200, input, job };
  } catch {
    return { status: 400 };
  }
}

const server = createServer({
  cert: await readFile(env.SANDBOX_TLS_CERT_FILE),
  key: await readFile(env.SANDBOX_TLS_KEY_FILE),
  minVersion: "TLSv1.2", headersTimeout: 5_000, requestTimeout: 15_000,
}, async (req, res) => {
  if (!authorized(req)) return send(res, 401, { error: "unauthorized" });
  if (req.method === "GET" && req.url === "/v1/health") {
    return await available() ? send(res, 200, { protocol, isolation: "runsc", image, environment })
      : send(res, 503, { error: "unavailable" });
  }
  if (req.method !== "POST" || req.url !== "/v1/jobs") return send(res, 404, { error: "not_found" });
  if (active.size >= 2) return send(res, 429, { error: "busy" });
  const client = new AbortController();
  active.add(client);
  res.once("close", () => client.abort());
  try {
    if (!await available()) return send(res, 503, { error: "unavailable" });
    req.setTimeout(5_000, () => req.destroy());
    const { status, input, job } = await readJob(req);
    req.setTimeout(0);
    if (status !== 200) return send(res, status, { error: "invalid_request" });
    const bytes = await isolatedJob(input, job.timeout_ms, client.signal);
    return send(res, 200, bytes);
  } catch {
    healthUntil = 0;
    return send(res, 503, { error: "unavailable" });
  } finally {
    active.delete(client);
  }
});

server.maxConnections = 12;
server.listen(port, host, async () => {
  try {
    const { stdout } = await control(["ps", "-aq", "--filter", "label=" + LABEL]);
    await Promise.all(stdout.split(/\s+/).filter(Boolean).map(remove));
    initialized = true;
  } catch {
    console.error("Isolated Python runner could not reconcile its containers");
  }
});

for (const event of ["SIGINT", "SIGTERM"]) {
  process.once(event, () => {
    closing = true;
    for (const client of active) client.abort();
    server.close();
  });
}
