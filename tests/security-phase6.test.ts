import assert from "node:assert/strict";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import { AnalysisRuntime, type AuthorizedTask } from "../src/analysis/execution/runtime.js";
import { HttpsSandboxManager, type SandboxManager } from "../src/analysis/execution/sandbox-manager.js";
import { MAX_CODE_BYTES, type SandboxJob } from "../src/analysis/execution/protocol.js";
import { DEFAULT_ANALYSIS } from "../src/analysis/options.js";
import { AnalysisService, callerKey } from "../src/agent/service.js";
import { createHttpApp } from "../src/api/http.js";
import { ResultStore, type ResultMeta } from "../src/results/store.js";
import { defer, harness, plan, queries, view } from "./support-phase6.js";
import { cleanup, testConfig, until } from "./support.js";

const image = "sha256:" + "f".repeat(64);
const columns = [{ name: "total", type: "decimal" }, { name: "count", type: "integer" }, { name: "day", type: "date" }];
const exact = ["12345678901234567890.001", "9007199254740993", "2026-02-21"];
const reply = { status: "succeeded", stdout: "isolated-output", stderr: "", outputs: [
  { alias: "metrics", columns, rows: [exact] },
  { alias: "check", columns: [{ name: "complete", type: "boolean" }], rows: [[true]] },
] };
const context = (fields: Partial<AuthorizedTask> = {}): AuthorizedTask => ({
  ownerKey: "account/owner", sessionId: "sess_python", taskId: "task_python", toolCallId: "first_call",
  deadline: Date.now() + 5_000, assertActive() {}, ...fields,
});

async function saved(store: ResultStore, sessionId: string, row: unknown[], patch: Partial<ResultMeta> = {}, more: unknown[][] = []) {
  const writer = await store.create({ sessionId, previewRows: 5, sql: "SELECT by fixture" });
  writer.setColumns([{ name: "total", type: "numeric" }, { name: "count", type: "int8" }, { name: "day", type: "date" }]);
  await writer.append(row);
  for (const extra of more) await writer.append(extra);
  const meta = { ...await writer.finish(patch.truncated ?? "none", 1), ...patch };
  await store.saveMeta(meta);
  return meta.id;
}

async function runtime(run: SandboxManager["run"], options: Partial<typeof DEFAULT_ANALYSIS> = {}, healthy = true) {
  const app = await testConfig();
  const store = new ResultStore(join(app.dataDir, "results"));
  return { app, store, runtime: new AnalysisRuntime(store, { ...DEFAULT_ANALYSIS, ...options }, { healthy: async () => healthy, run }, image, join(app.dataDir, "audit")) };
}

const source = (name: string) => readFile(new URL("../" + name, import.meta.url), "utf8");

/** Read a replayed event stream up to its terminal event; the server keeps finished streams open. */
async function replay(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (!text.includes('"type":"task_finished"')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text;
}

it("closes every v2 surface to another account, to another session's result and to a purged session", async () => {
  const h = await harness((turn, ids) => {
    if (turn === 0) return plan;
    if (turn === 1 || turn === 2) return queries[turn - 1]!;
    if (turn === 3) return { name: "analysis_review", args: { status: "supported", refs: [`${ids[0]}#row=0&col=1`, `${ids[1]}#row=0&col=2`] } };
    if (turn === 4) return { name: "presentation_publish", args: view(ids[0]!, ids[1]!) };
    return { content: `华东销售额 123.4500 ${ids[0]}#row=0&col=1；门店明细 60.00 ${ids[1]}#row=0&col=2` };
  });
  try {
    const { task } = await h.run("区域销售与门店分析");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    const other = { ...h.auth, "x-caller-id": "other" };
    const read = [
      `/v1/tasks/${task.id}`, `/v1/tasks/${task.id}/presentation`, `/v1/tasks/${task.id}/events`, `/v1/tasks/${task.id}/activity`,
      `/v1/results/${h.ids[0]}`, `/v1/sessions/${h.session.id}/results`, `/v1/sessions/${h.session.id}/tasks`, `/v1/sessions/${h.session.id}/workspace`,
    ];
    for (const path of read) {
      const anonymous = await fetch(h.base + path);
      assert.equal(anonymous.status, 401, path);
      await anonymous.text();
      const foreign = await fetch(h.base + path, { headers: other });
      assert.equal(foreign.status, 404, path);
      await foreign.text();
      const owner = await fetch(h.base + path, { headers: h.auth });
      assert.equal(owner.status, 200, path);
      if (path.endsWith("/events")) await owner.body?.cancel();
      else await owner.text();
    }
    const before = (await (await fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: h.auth })).json() as any).revision;
    const body = { surface_id: "ui_" + task.id, revision: before, idempotency_key: "key-matrix0001", action: "clear" };
    const post = (headers: Record<string, string>) => fetch(`${h.base}/v1/tasks/${task.id}/interaction`,
      { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const anonymous = await post({});
    assert.equal(anonymous.status, 401);
    await anonymous.text();
    const foreign = await post(other);
    assert.equal(foreign.status, 404);
    await foreign.text();
    const unchanged = await (await fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: h.auth })).json() as any;
    assert.equal(unchanged.revision, before, "a refused interaction never advances the stored revision");
    assert.deepEqual(unchanged.view, { filters: {}, scenarios: {} });
    const owner = await post(h.auth);
    assert.equal(owner.status, 200);
    await owner.text();
    assert.equal((await (await fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: h.auth })).json() as any).revision, before + 1);

    // A result of another session of the same account is invisible to this session's workspace.
    const second = await h.service.createSession(h.config, h.owner);
    const foreignResult = (await second.db.query("SELECT 1 AS n")).id;
    await h.service.closeSession(second.id, h.owner);
    const catalogue = await fetch(`${h.base}/v1/sessions/${h.session.id}/workspace?result_id=${foreignResult}`, { headers: h.auth });
    assert.equal(catalogue.status, 404);
    assert.equal((await catalogue.json() as any).error.code, "RESULT_NOT_FOUND");

    const purge = await fetch(`${h.base}/v1/sessions/${h.session.id}?purge=true`, { method: "DELETE", headers: h.auth });
    assert.equal(purge.status, 204);
    await purge.text();
    for (const gone of [fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: h.auth }), post(h.auth)]) {
      const response = await gone;
      assert.equal(response.status, 404);
      await response.text();
    }
  } finally {
    await h.close();
  }
});

it("never hands host state to the sandbox and fails closed without a verified runner", async () => {
  const jobs: SandboxJob[] = [];
  const { app, store, runtime: closed } = await runtime(async job => { jobs.push(job); return reply; }, {}, false);
  try {
    const code = "import os, socket\nprint(os.environ)\nopen('/etc/passwd').read()\nsocket.create_connection(('192.0.2.1', 443))";
    await assert.rejects(closed.execute(context(), { language: "python", code, inputs: {} }), { code: "SANDBOX_UNAVAILABLE" });
    assert.equal(jobs.length, 0, "an unhealthy runner receives nothing");

    const open = new AnalysisRuntime(store, DEFAULT_ANALYSIS, { healthy: async () => true, run: async job => { jobs.push(job); return reply; } }, image, join(app.dataDir, "audit"));
    const id = await saved(store, "sess_python", exact);
    const execution = await open.execute(context(), { language: "python", code, inputs: { a: id } });
    assert.equal(execution.status, "succeeded");
    const job = jobs[0]!;
    assert.deepEqual(Object.keys(job).sort(), ["code", "id", "inputs", "timeout_ms"]);
    assert.deepEqual(Object.keys(job.inputs[0]!).sort(), ["alias", "columns", "parents", "result_id", "rows", "synthetic", "version"]);
    assert.deepEqual(job.inputs[0]!.rows, [exact]);
    // The code is passed through unchanged: isolation is the runner's boundary, not a keyword filter.
    assert.equal(job.code, code);
    const { code: _code, ...carried } = job;
    const envelope = JSON.stringify(carried);
    for (const leak of [app.dataDir, "password", "test-token", "api_key", "docker.sock", "DATA_AGENT", "postgres://", "/etc/passwd", process.env.HOME ?? "/root"]) {
      assert.ok(!envelope.includes(leak), `job envelope must not carry ${leak}`);
    }
    const audit = await readFile(join(app.dataDir, "audit", "python-executions.ndjson"), "utf8");
    assert.doesNotMatch(audit, /os\.environ|create_connection/);
    assert.match(audit, /"code_sha256":"[a-f0-9]{64}"/);

    const good = { owners: [], url: "https://runner.example:9443/", token: "t".repeat(43), image };
    assert.ok(new HttpsSandboxManager(good));
    for (const bad of [{ url: "http://runner.example/" }, { url: "https://user:secret@runner.example/" }, { url: "https://runner.example/?x=1" },
      { url: "https://runner.example/v1/jobs" }, { image: "python:latest" }, { token: "short" }]) {
      assert.throws(() => new HttpsSandboxManager({ ...good, ...bad }), /Invalid Python runner/);
    }
    const manager = new HttpsSandboxManager(good);
    await assert.rejects(manager.run({ id: "run_" + "0".repeat(22), timeout_ms: 1_000, code: "x".repeat(17 * 1024 * 1024), inputs: [] }, new AbortController().signal),
      { code: "SANDBOX_RESOURCE_LIMIT" });
    assert.equal(await manager.healthy(AbortSignal.timeout(2_000)), false, "an unreachable runner is unhealthy, never an exception");
    assert.equal(await manager.healthy(), false);
  } finally {
    await cleanup(app);
  }

  // The host side must not gain an execution path, and the runner's container must stay sealed.
  for (const file of ["src/analysis/execution/runtime.ts", "src/analysis/execution/dataset-adapter.ts", "src/analysis/execution/protocol.ts", "src/analysis/execution/sandbox-manager.ts"]) {
    assert.doesNotMatch(await source(file), /child_process|node:vm|worker_threads|\beval\s*\(|new Function/, file);
  }
  const runner = await source("sandbox/runner.mjs");
  for (const flag of ["--runtime=runsc", "--network=none", "--ipc=none", "--cgroupns=private", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--user=65532:65532", "--pull=never", "--cpus=1", "--memory=512m", "--memory-swap=512m",
    "--pids-limit=64", "--ulimit=nofile=128:128", "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777"]) {
    assert.ok(runner.includes(flag), `runner container must keep ${flag}`);
  }
  assert.doesNotMatch(runner, /--volume\b|\s-v\s|--privileged|--network=host|--pid=host|--userns=host|--env\b|\s-e\s/);
  assert.match(runner, /const dockerEnv = \{ PATH:/);
  assert.match(runner, /SANDBOX_ISOLATION_VERIFIED/);
  assert.match(runner, /not os\.path\.exists\('\/var\/run\/docker\.sock'\)/);
  assert.match(runner, /job\.inputs\.length > 8/);
});

it("bounds code, inputs, concurrency, output and storage before anything is committed", async () => {
  const gate = defer();
  let calls = 0;
  let answer: unknown = reply;
  const { app, store, runtime: rt } = await runtime(async () => { calls++; await gate.promise; return answer; });
  try {
    const id = await saved(store, "sess_python", exact);
    const run = (fields: Partial<AuthorizedTask>, input: Record<string, unknown>) => rt.execute(context(fields), { language: "python", code: "pass", inputs: {}, ...input });
    await assert.rejects(run({ toolCallId: "big" }, { code: "x".repeat(MAX_CODE_BYTES + 1) }), { code: "INVALID_INPUT" });
    await assert.rejects(run({ toolCallId: "many" }, { inputs: Object.fromEntries(Array.from({ length: 9 }, (_, i) => ["a" + i, id])) }), { code: "INVALID_INPUT" });
    await assert.rejects(run({ toolCallId: "slow" }, { timeout_ms: 60_001 }), { code: "INVALID_INPUT" });
    await assert.rejects(run({ toolCallId: "foreign" }, { inputs: { a: "res_00000000" } }), { code: "RESULT_NOT_FOUND" });
    assert.equal(calls, 0, "nothing reaches the runner before input checks pass");

    const first = run({ toolCallId: "call_a" }, { inputs: { a: id } });
    await until(() => calls === 1, 3_000);
    await assert.rejects(run({ toolCallId: "call_b" }, { inputs: { a: id } }), { code: "SANDBOX_RESOURCE_LIMIT" });
    gate.resolve();
    assert.equal((await first).status, "succeeded");
    await run({ toolCallId: "call_a" }, { inputs: { a: id } });
    assert.equal(calls, 1, "a committed tool call is idempotent");

    const invalid = [
      { ...reply, files: ["/etc/passwd"] },
      { ...reply, outputs: Array.from({ length: 9 }, (_, i) => ({ alias: "o" + i, columns, rows: [exact] })) },
      { ...reply, outputs: [{ alias: "metrics", columns, rows: [["not-a-number", 1, "2026-02-21"]] }] },
      { ...reply, outputs: [{ alias: "../escape", columns, rows: [exact] }] },
      { ...reply, stdout: "x".repeat(4_097) },
      { status: "succeeded", stdout: "", stderr: "", outputs: "everything" },
    ];
    for (const [i, bad] of invalid.entries()) {
      answer = bad;
      await assert.rejects(run({ toolCallId: "bad_" + i }, { inputs: { a: id } }), { code: "SANDBOX_OUTPUT_INVALID" }, JSON.stringify(bad).slice(0, 60));
    }
    answer = { status: "timed_out", stdout: "", stderr: "", outputs: [] };
    await assert.rejects(run({ toolCallId: "timeout" }, { inputs: { a: id } }), { code: "SANDBOX_TIMEOUT" });
    answer = { status: "resource_limit", stdout: "", stderr: "", outputs: [] };
    await assert.rejects(run({ toolCallId: "limit" }, { inputs: { a: id } }), { code: "SANDBOX_RESOURCE_LIMIT" });

    assert.equal((await store.listBySession("sess_python")).length, 3, "only the input and the one committed pair of outputs exist");
    assert.equal((await store.batches.listBySession("sess_python")).length, 1);
  } finally {
    gate.resolve();
    await cleanup(app);
  }

  const tight = await runtime(async () => reply, { maxLocalRows: 1 });
  const twoRows = await saved(tight.store, "sess_python", exact, {}, [["0.01", 3, "2026-02-22"]]);
  const small = await runtime(async () => reply, { maxLocalBytes: 10 });
  const full = await runtime(async () => reply, { maxSessionBytes: 1 });
  try {
    await assert.rejects(tight.runtime.execute(context(), { language: "python", code: "pass", inputs: { a: twoRows } }), { code: "SANDBOX_RESOURCE_LIMIT" });
    const id = await saved(small.store, "sess_python", exact);
    await assert.rejects(small.runtime.execute(context(), { language: "python", code: "pass", inputs: { a: id } }), { code: "SANDBOX_RESOURCE_LIMIT" });
    const fullId = await saved(full.store, "sess_python", exact);
    await assert.rejects(full.runtime.execute(context(), { language: "python", code: "pass", inputs: { a: fullId } }), { code: "SANDBOX_RESOURCE_LIMIT" });
    assert.equal((await full.store.listBySession("sess_python")).length, 1, "an over-budget output is never published");
  } finally {
    await cleanup(tight.app);
    await cleanup(small.app);
    await cleanup(full.app);
  }
});

it("withdraws a staged view when the task is cancelled and publishes nothing afterwards", async () => {
  const gate = defer();
  const h = await harness(async (turn, ids) => {
    if (turn === 0) return plan;
    if (turn === 1 || turn === 2) return queries[turn - 1]!;
    if (turn === 3) return { name: "analysis_review", args: { status: "supported", refs: [`${ids[0]}#row=0&col=1`, `${ids[1]}#row=0&col=2`] } };
    if (turn === 4) return { name: "presentation_publish", args: view(ids[0]!, ids[1]!) };
    await gate.promise;
    return { content: `华东销售额 123.4500 ${ids[0]}#row=0&col=1；门店明细 60.00 ${ids[1]}#row=0&col=2` };
  });
  try {
    const { task, events } = h.submit("取消测试");
    await until(() => events.some(event => event.type === "ui_message"), 20_000);
    const staged = await fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: h.auth });
    assert.equal(staged.status, 200);
    assert.equal((await staged.json() as any).status, "preview");
    const cancel = await fetch(`${h.base}/v1/tasks/${task.id}/cancel`, { method: "POST", headers: h.auth });
    assert.equal(cancel.status, 200);
    await cancel.text();
    gate.resolve();
    await until(() => Boolean(task.finished_at), 20_000);
    assert.equal(task.status, "cancelled");
    assert.deepEqual(events.filter(event => ["ui_message", "ui_ready", "ui_error"].includes(event.type)).map(event => event.type), ["ui_message", "ui_error"]);
    assert.equal(events.find(event => event.type === "ui_error")!.data.code, "TASK_CANCELLED");
    assert.equal(events.at(-1)!.data.surface_id, undefined);
    const gone = await fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: h.auth });
    assert.equal(gone.status, 404);
    await gone.text();
    const replayed = await fetch(`${h.base}/v1/tasks/${task.id}/events`, { headers: h.auth });
    assert.ok(!(await replay(replayed)).includes("123.4500"), "a cancelled task's replayed events carry no bound rows");
  } finally {
    gate.resolve();
    await h.close();
  }
});

it("carries model text and stored cells as inert data in every view payload", async () => {
  const hostile = `<img src=x onerror="alert(1)">`;
  const script = (turn: number, ids: string[]) => {
    if (turn === 0) return plan;
    if (turn === 1) return { name: "query_execute", args: { sql: `SELECT '${hostile}'::text AS note, 'javascript:alert(1) https://evil.example/x.svg'::text AS link, 1 AS n` } };
    if (turn === 2) return queries[1]!;
    if (turn === 3) return { name: "analysis_review", args: { status: "supported", refs: [`${ids[0]}#row=0&col=2`, `${ids[1]}#row=0&col=2`] } };
    const spec = (label?: string) => ({ version: 1, components: [
      { component: "Column", id: "root", children: ["rows", "pick"], ...(label && { label }) },
      { component: "DataTable", id: "rows", fields: ["note", "link", "n"], result_id: ids[0] },
      { component: "Select", id: "pick", field: "note", result_id: ids[0] },
    ] });
    if (turn === 4) return { name: "presentation_publish", args: spec() };
    if (turn === 5) return { name: "presentation_publish", args: spec('<svg onload=alert(1)>') };
    return { content: `标记 ${ids[0]}#row=0&col=2；门店明细 60.00 ${ids[1]}#row=0&col=2` };
  };
  const h = await harness(script);
  try {
    const { task, events } = await h.run("惰性数据");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    // The SDK's parameter schema refuses the call before the service sees it; parseSpec is the second gate.
    const refused = events.filter(event => event.type === "tool_finished" && event.data.tool === "presentation_publish" && event.data.is_error);
    assert.equal(refused.length, 1);
    assert.match(refused[0]!.data.summary as string, /label/);
    assert.deepEqual(events.filter(event => event.type === "ui_message").map(event => event.data.revision), [1]);
    const snapshot: any = await (await fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: h.auth })).json();
    const message = snapshot.messages[0];
    const keys: string[] = [], strings: Array<[string, string]> = [];
    (function walk(value: unknown, path: string) {
      if (typeof value === "string") strings.push([path, value]);
      else if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}/${i}`));
      else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) { keys.push(key); walk(item, `${path}/${key}`); }
    })(message, "");
    for (const key of keys) {
      assert.doesNotMatch(key, /^(?:action|functionCall|callFunction|callAgentFunction|@path|path|url|src|href|on\w+|javascript|expression|template|html)$/i, key);
    }
    for (const [path, text] of strings) {
      if (/\/dataModel\/tables\/\d+\/rows\//.test(path)) continue;
      assert.doesNotMatch(text, /<\s*(?:script|svg|img|iframe)|javascript:|onerror\s*=|\$\{/i, `${path}: ${text}`);
    }
    const cells = message.createSurface.dataModel.tables[0].rows.flat();
    assert.ok(cells.includes(hostile) && cells.includes("javascript:alert(1) https://evil.example/x.svg"), "hostile text stays a plain cell value");

    const filtered = await fetch(`${h.base}/v1/tasks/${task.id}/interaction`, { method: "POST", headers: { ...h.auth, "content-type": "application/json" },
      body: JSON.stringify({ surface_id: "ui_" + task.id, revision: 1, idempotency_key: "key-hostile01", action: "filter", component_id: "pick", value: hostile }) });
    assert.equal(filtered.status, 200);
    const state: any = await filtered.json();
    assert.equal(state.view.filters.pick, hostile);
    assert.deepEqual(state.messages, [], "a state reply carries no bound rows");
    const oversized = await fetch(`${h.base}/v1/tasks/${task.id}/interaction`, { method: "POST", headers: { ...h.auth, "content-type": "application/json" },
      body: JSON.stringify({ surface_id: "ui_" + task.id, revision: 2, idempotency_key: "key-oversize1", action: "filter", component_id: "pick", value: "x".repeat(3 * 1024 * 1024) }) });
    assert.equal(oversized.status, 413);
    await oversized.text();
  } finally {
    await h.close();
  }
});

it("keeps the renderer free of executable and outbound APIs and serves it from the same origin", async () => {
  const dir = new URL("../web/presentation/", import.meta.url);
  const files = (await readdir(dir)).filter(name => name.endsWith(".js") && name !== "build.mjs");
  assert.deepEqual(files.sort(), ["explore-trend.js", "flow.js", "index.js", "plots.js", "selector.js", "state.js", "trend.js", "vega.js", "whatif.js"]);
  for (const name of files) {
    const code = await readFile(new URL(name, dir), "utf8");
    for (const banned of [/\.innerHTML\b/, /\.outerHTML\b/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new Function\b/,
      /XMLHttpRequest/, /WebSocket/, /sendBeacon/, /importScripts/, /https?:\/\//, /<\s*script/i]) {
      assert.doesNotMatch(code, banned, name);
    }
    for (const match of code.matchAll(/(\S*)\bfetch\s*\(/g)) {
      assert.match(match[1]!, /actions\.$/, `${name}: only the authenticated snapshot fetch may reach the network`);
    }
  }
  const [flow, vega, plots, css] = await Promise.all([readFile(new URL("flow.js", dir), "utf8"), readFile(new URL("vega.js", dir), "utf8"),
    readFile(new URL("plots.js", dir), "utf8"), readFile(new URL("style.css", dir), "utf8")]);
  assert.match(flow, /securityLevel: "strict"/);
  assert.match(flow, /htmlLabels: false/);
  assert.match(vega, /External data disabled/);
  assert.match(vega, /URLs disabled/);
  assert.match(vega, /expressionInterpreter/);
  assert.match(plots, /renderMode: "richText"/);
  assert.doesNotMatch(css, /@import|url\(/);

  const app = await testConfig();
  const service = await AnalysisService.create(app);
  const server = createServer(await createHttpApp(service));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    for (const path of ["/presentation/..%2Findex.html", "/presentation/sub/index.js", "/presentation/index.js.map", "/presentation/%2e%2e%2fpackage.json", "/presentation/"]) {
      const response = await fetch(origin + path);
      assert.equal(response.status, 404, path);
      await response.text();
    }
    const built: string[] = await readdir(new URL("../web/presentation/dist/", import.meta.url)).catch(() => []);
    if (built.includes("index.js")) {
      for (const entry of ["index.js", "explore-trend.js"]) {
        const response = await fetch(origin + "/presentation/" + entry);
        assert.equal(response.status, 200, entry);
        assert.equal(response.headers.get("x-content-type-options"), "nosniff");
        assert.match(response.headers.get("content-type")!, /javascript/);
        await response.text();
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await service.shutdown();
    await cleanup(app);
  }
});

it("ships no privileged container, Docker socket or host mount for the application or the sandbox", async () => {
  const dockerfile = await source("Dockerfile");
  assert.match(dockerfile, /^USER node$/m);
  assert.doesNotMatch(dockerfile, /docker\.sock|--privileged/);
  for (const file of ["docker-compose.yml", "docker-compose.image.yml"]) {
    const compose = await source(file);
    assert.doesNotMatch(compose, /privileged:\s*true|docker\.sock|\/var\/run\/docker|network_mode:\s*host|runsc|gvisor|SANDBOX_/, file);
    assert.match(compose, /no-new-privileges:true/, file);
    assert.match(compose, /read_only: true/, file);
    assert.match(compose, /memory: 4g/, file);
    assert.match(compose, /cpus: "2"/, file);
    assert.match(compose, /healthcheck:/, file);
  }
  const runner = await source("sandbox/runner.mjs");
  // The runner talks to its own Docker daemon over a control socket; that socket is never mounted into a job.
  assert.match(runner, /"--host", "unix:\/\/" \+ socket/);
  assert.doesNotMatch(runner, /\/var\/run\/docker\.sock:\/var\/run\/docker\.sock|--mount/);
});

it("reports optional runtimes in health without making the service unready when the runner is down", async () => {
  const app = await testConfig();
  app.pythonSandbox = { owners: ["account/owner"], url: "https://runner.fixture", token: "t".repeat(43), image };
  const service = await AnalysisService.create(app, { sandboxManager: {
    healthy: async () => false,
    run: async () => assert.fail("an unhealthy runner must not receive a job"),
  } });
  const server = createServer(await createHttpApp(service));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const health = await (await fetch(origin + "/healthz")).json() as any;
    assert.equal(health.ok, true);
    assert.deepEqual(health.features, { workspace: false, skills: false, presentation: false, ui_events: false, python_sandbox: "unavailable" });
    assert.equal(service.sandboxStatus, "unavailable");
    Object.defineProperty(service, "modelReady", { get: () => true });
    const ready = await fetch(origin + "/readyz");
    assert.equal(ready.status, 200, "a down runner never blocks the service's own readiness");
    await ready.text();
  } finally {
    server.closeAllConnections();
    server.close();
    await service.shutdown();
    await cleanup(app);
  }
});

it("declares Python only for an allowlisted account with a healthy runner", async () => {
  const healthy: SandboxManager = { healthy: async () => true, run: async () => reply };
  const refused = await harness(() => ({ content: "无需工具" }), { owner: "account/owner", sandbox: { manager: healthy, owners: ["account/someone-else"] } });
  try {
    assert.ok(!refused.session.effectiveTools.some(tool => tool.name === "execute_code"));
  } finally {
    await refused.close();
  }
  const allowed = await harness(() => ({ content: "无需工具" }), { owner: "account/owner", sandbox: { manager: healthy, owners: ["account/owner"] } });
  try {
    assert.ok(allowed.session.effectiveTools.some(tool => tool.name === "execute_code"));
  } finally {
    await allowed.close();
  }
  const down = await harness(() => ({ content: "无需工具" }), { owner: "account/owner", sandbox: { manager: { healthy: async () => false, run: async () => reply } } });
  try {
    assert.ok(!down.session.effectiveTools.some(tool => tool.name === "execute_code"));
  } finally {
    await down.close();
  }
});
