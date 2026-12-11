import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService } from "../src/agent/service.js";
import { analysisWorkflowTools } from "../src/agent/analysis-workflow.js";
import type { ToolRuntime } from "../src/agent/tools.js";
import { AnalysisRuntime, type AuthorizedTask } from "../src/analysis/execution/runtime.js";
import type { SandboxJob } from "../src/analysis/execution/protocol.js";
import { HttpsSandboxManager, type SandboxManager } from "../src/analysis/execution/sandbox-manager.js";
import { DEFAULT_ANALYSIS } from "../src/analysis/options.js";
import { ConnectionConfig } from "../src/db/types.js";
import { AppError } from "../src/errors.js";
import { ResultStore, type ResultMeta } from "../src/results/store.js";
import { cleanup, testConfig, until } from "./support.js";

const image = "sha256:" + "f".repeat(64);
const columns = [{ name: "total", type: "decimal" }, { name: "count", type: "integer" }, { name: "day", type: "date" }];
const exact = ["12345678901234567890.001", "9007199254740993", "2026-02-21"];
const reply = { status: "succeeded", stdout: "isolated-output", stderr: "", outputs: [
  { alias: "metrics", columns, rows: [exact] },
  { alias: "check", columns: [{ name: "complete", type: "boolean" }], rows: [[true]] },
] };
const task = (fields: Partial<AuthorizedTask> = {}): AuthorizedTask => ({
  ownerKey: "account/owner", sessionId: "sess_python", taskId: "task_python", toolCallId: "first_call",
  deadline: Date.now() + 5_000, assertActive() {}, ...fields,
});
const request = { language: "python", code: "trusted-code-fixture", inputs: {} };

async function result(store: ResultStore, sessionId: string, row: unknown[], metadata: Partial<ResultMeta> = {}) {
  const writer = await store.create({ sessionId, previewRows: 5, sql: "SELECT by fixture" });
  writer.setColumns([{ name: "total", type: "numeric" }, { name: "count", type: "int8" }, { name: "day", type: "date" }]);
  await writer.append(row);
  const meta = await writer.finish(metadata.truncated ?? "none", 1);
  await store.saveMeta({ ...meta, ...metadata });
  return meta.id;
}

async function fixture(run: SandboxManager["run"], options: Partial<typeof DEFAULT_ANALYSIS> = {}, healthy = true) {
  const app = await testConfig();
  const store = new ResultStore(join(app.dataDir, "results"));
  const runtime = new AnalysisRuntime(store, { ...DEFAULT_ANALYSIS, ...options },
    { healthy: async () => healthy, run }, image, join(app.dataDir, "audit"));
  return { app, store, runtime };
}

it("publishes two typed datasets atomically, retains both parents and returns the same IDs after restart", async () => {
  const jobs: SandboxJob[] = [];
  const { app, store, runtime } = await fixture(async job => { jobs.push(job); return reply; });
  try {
    const left = await result(store, "sess_python", exact);
    const right = await result(store, "sess_python", ["0.01", 3, null]);
    const input = { ...request, inputs: { right, left } };
    const execution = await runtime.execute(task(), input);
    assert.equal(jobs.length, 1);
    assert.deepEqual(Object.keys(jobs[0]!).sort(), ["code", "id", "inputs", "timeout_ms"]);
    assert.deepEqual(jobs[0]!.inputs.map(item => item.rows[0]), [exact, ["0.01", "3", null]]);
    assert.deepEqual(execution.datasets.map(dataset => dataset.alias), ["metrics", "check"]);
    assert.deepEqual(execution.datasets[0]!.lineage?.parents.map(parent => parent.result_id), [left, right]);
    assert.ok(execution.datasets[0]?.lineage?.parents.every(parent => /^[0-9a-f]{64}$/.test(parent.version)));
    for (const dataset of execution.datasets) {
      assert.equal((await store.get(dataset.result_id))?.lineage, undefined);
    }
    assert.deepEqual((await store.read(execution.datasets[0]!.result_id, 0, 1))?.rows, [exact]);
    assert.equal((await store.listBySession("sess_python")).length, 4);
    const replacement = new AnalysisRuntime(new ResultStore(store.directory), DEFAULT_ANALYSIS, {
      healthy: async () => true, run: async () => assert.fail("a committed tool call must not rerun"),
    }, image, join(app.dataDir, "audit"));
    assert.deepEqual(await replacement.execute(task(), { ...input, inputs: { left, right } }), execution);
    await assert.rejects(replacement.execute(task(), { ...input, code: "different-code" }), { code: "INVALID_INPUT" });
    const manifest = await readFile(join(store.directory, "executions", execution.execution_id, "manifest.json"), "utf8");
    assert.doesNotMatch(manifest, /trusted-code-fixture|isolated-output/);
    await store.serializeWrite("sess_python", () => store.deleteSession("sess_python"));
    assert.equal(await store.get(execution.datasets[0]!.result_id), undefined);
    assert.equal(await store.batches.get(execution.execution_id), undefined);
  } finally {
    await cleanup(app);
  }
});

it("rejects foreign, truncated, imprecise and unverifiable shared inputs before any dispatch", async () => {
  let calls = 0;
  const { app, store, runtime } = await fixture(async () => { calls++; return reply; });
  try {
    const foreign = await result(store, "sess_other", exact);
    const cropped = await result(store, "sess_python", exact, { truncated: "rows" });
    const rounded = await result(store, "sess_python", [123.45, 3, "2026-02-21"]);
    const history = await result(store, "sess_python", exact);
    const current = await result(store, "sess_python", exact, { sourceAsset: { ref: "shared:fixture", version: 2 } });
    for (const [id, code] of [[foreign, "RESULT_NOT_FOUND"], [cropped, "RESULT_FAILED"], [rounded, "RESULT_FAILED"]]) {
      await assert.rejects(runtime.execute(task(), { ...request, inputs: { data: id } }), { code });
    }
    const asset = { ref: "shared:fixture", version: 2 };
    await assert.rejects(runtime.execute(task({ asset }), { ...request, inputs: { data: history } }), { code: "ASSET_CHANGED" });
    await assert.rejects(runtime.execute(task({ asset: { ...asset, version: 3 } }), { ...request, inputs: { data: current } }), { code: "ASSET_CHANGED" });
    assert.equal(calls, 0);
    assert.equal((await runtime.execute(task({ asset }), { ...request, inputs: { data: current } })).datasets.length, 2);
  } finally {
    await cleanup(app);
  }
});

it("fails closed without a healthy pinned runner and rejects oversized or invalid output", async () => {
  assert.throws(() => new HttpsSandboxManager({ owners: [], token: "x".repeat(43), image, url: "http://127.0.0.1" }));
  let calls = 0;
  const { app, store, runtime } = await fixture(async () => { calls++; return reply; }, {}, false);
  try {
    await assert.rejects(runtime.execute(task(), request), { code: "SANDBOX_UNAVAILABLE" });
    assert.equal(calls, 0);
    const invalid = [{ ...reply, outputs: [reply.outputs[0], reply.outputs[0]] },
      { ...reply, outputs: [{ ...reply.outputs[0], rows: [[123.45, exact[1], exact[2]]] }] },
      { ...reply, status: "failed" },
      { ...reply, stdout: "漢".repeat(2048) }];
    for (const body of invalid) {
      const adapter = new AnalysisRuntime(store, DEFAULT_ANALYSIS, { healthy: async () => true, run: async () => body }, image, join(app.dataDir, "audit"));
      await assert.rejects(adapter.execute(task(), request), { code: "SANDBOX_OUTPUT_INVALID" });
    }
    const quota = new AnalysisRuntime(store, { ...DEFAULT_ANALYSIS, maxSessionBytes: 4 },
      { healthy: async () => true, run: async () => reply }, image, join(app.dataDir, "audit"));
    await assert.rejects(quota.execute(task(), request), { code: "SANDBOX_RESOURCE_LIMIT" });
    assert.deepEqual(await store.listBySession("sess_python"), []);
    const simulation = new AnalysisRuntime(store, DEFAULT_ANALYSIS, { healthy: async () => true, run: async () => reply },
      image, join(app.dataDir, "audit"));
    const { datasets } = await simulation.execute(task(), request);
    assert.equal(datasets[0]!.synthetic, true);
    let reviewed = false;
    const workflow = {
      db: { readResult: (id: string, offset: number, limit: number) => store.read(id, offset, limit) },
      setAnalysisReview: () => { reviewed = true; },
    } as unknown as ToolRuntime;
    const review = analysisWorkflowTools(workflow).find(tool => tool.name === "analysis_review")!;
    const refs = [`${datasets[0]!.result_id}#row=0&col=0`];
    await assert.rejects(review.execute("review", { status: "supported", refs }), { code: "ANALYSIS_REVIEW_REQUIRED" });
    await review.execute("review", { status: "limited", refs, limitations: ["Simulation"] });
    assert.ok(reviewed);
  } finally {
    await cleanup(app);
  }
});

it("does not publish after cancellation, shared grant revocation or timeout", async () => {
  for (const failure of ["cancel", "revoke", "timeout"] as const) {
    const cancel = new AbortController();
    let entered = false, revoked = false, aborted = false;
    const { app, store, runtime } = await fixture(async (_job, signal) => {
      entered = true;
      signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      await delay(failure === "revoke" ? 550 : 100);
      return reply; // Deliberately late success from a fixture that ignored cancellation.
    });
    try {
      const started = runtime.execute(task({ assertActive() {
        if (revoked) throw new AppError("ASSET_ACCESS_REVOKED", "fixture revoked");
      } }), { ...request, timeout_ms: failure === "timeout" ? 50 : 2_000 }, cancel.signal);
      const rejected = assert.rejects(started, { code: {
        cancel: "TASK_CANCELLED", revoke: "ASSET_ACCESS_REVOKED", timeout: "SANDBOX_TIMEOUT",
      }[failure] });
      await until(() => entered);
      await assert.rejects(runtime.execute(task({ toolCallId: "second_call" }), request), { code: "SANDBOX_RESOURCE_LIMIT" });
      if (failure === "cancel") cancel.abort();
      if (failure === "revoke") revoked = true;
      await rejected;
      assert.equal(aborted, true);
      assert.deepEqual(await store.listBySession("sess_python"), []);
    } finally {
      await cleanup(app);
    }
  }
});

it("keeps a partially written batch invisible and recovers only pending work", async () => {
  const { app, store } = await fixture(async () => reply);
  try {
    const id = "run_" + "b".repeat(22);
    const base = { id, sessionId: "sess_python", taskId: "task_python", requestHash: "",
      image, code: "private", codeHash: "", startedAt: "", durationMs: 0, stdout: "", stderr: "" };
    const manifest = { ...base, results: [0, 1].map(index => ({
      alias: `part${index}`,
      meta: { id: store.batches.resultId(id, index), sessionId: base.sessionId, sql: "", columns: [],
        rowCount: 0, bytes: 0, truncated: "none" as const, durationMs: 0, createdAt: "", preview: [], previewRows: 0 },
    })) };
    let checks = 0;
    let observed: Promise<unknown> | undefined;
    await assert.rejects(store.batches.publish(manifest, ["", ""], () => {
      if (++checks === 2) {
        observed = store.listBySession(base.sessionId);
        throw new AppError("TASK_CANCELLED", "aborted during staging");
      }
    }), { code: "TASK_CANCELLED" });
    assert.deepEqual(await observed, []);
    const directory = join(store.directory, "executions");
    assert.deepEqual(await readdir(directory), []);
    await mkdir(join(directory, ".pending-Ab123z"));
    await store.batches.recover();
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await cleanup(app);
  }
});

it("uses the normal Pi entry point, reuses two authorized results and omits Python code from task events", async () => {
  const app = await testConfig();
  app.budgets.taskTimeoutMs = 15_000;
  const useRealRunner = process.env.D4T4GENT_TEST_REAL_PYTHON === "1";
  app.pythonSandbox = useRealRunner ? { owners: ["account/owner"], url: process.env.DATA_AGENT_PYTHON_SANDBOX_URL ?? "",
    token: process.env.DATA_AGENT_PYTHON_SANDBOX_TOKEN ?? "", image: process.env.DATA_AGENT_PYTHON_SANDBOX_IMAGE ?? "" }
    : { owners: ["account/owner"], url: "https://runner.fixture", token: "t".repeat(43), image };
  const real = useRealRunner ? new HttpsSandboxManager(app.pythonSandbox) : undefined;
  const db = await PGlite.create();
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
  const sentTools: string[][] = [];
  let left = "", right = "", saved = "";
  let runnerReply: unknown;
  const code = `assert workspace.describe("right")["row_count"] == 1
workspace.save("metrics", workspace.load("left"), schema=[("total", "decimal"), ("count", "integer"), ("day", "date")])
workspace.save("check", [[True]], schema=[("complete", "boolean")])
print("private-python-marker")`;
  let service: AnalysisService | undefined;
  const model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { tools?: { function: { name: string } }[] };
    sentTools.push((body.tools ?? []).map(tool => tool.function.name));
    const step = sentTools.length;
    const compute = { name: "execute_code", args: { ...request, code, inputs: { left, right } } };
    const call = step === 1 || step === 3 ? compute : step === 2 ? {
      name: "analysis_plan", args: { kind: "descriptive", delivery: "answer", scope_status: "ready",
        metric: "saved fixture totals", definition_basis: "explicit fixture definition" },
    } : step === 4 ? {
      name: "analysis_review", args: { status: "supported", refs: [`${saved}#row=0&col=0`] },
    } : undefined;
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: `fixture_${step}`, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: "assistant", content: `Total ${exact[0]} (${saved}#row=0&col=0).` };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frame = (message: object) => res.write(`data: ${JSON.stringify({ id: "fixture", model: "python-test", choices: [message] })}\n\n`);
    frame({ index: 0, delta, finish_reason: null });
    frame({ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" });
    res.end("data: [DONE]\n\n");
  });

  try {
    await socket.start();
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const { port } = model.address() as { port: number };
    app.model = { provider: "python-test", modelId: "python-test", api: "openai-completions",
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "local-fixture", thinkingLevel: "off" };
    let runs = 0;
    service = await AnalysisService.create(app, { sandboxManager: {
      healthy: async signal => real ? real.healthy(signal) : true,
      run: async (job, signal) => {
        runs++;
        assert.equal(job.inputs.length, 2);
        saved = "res_" + job.id.slice(4) + "00";
        runnerReply = real ? await real.run(job, signal) : reply;
        return runnerReply;
      },
    } });
    const config = ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1", port: Number(socket.getServerConn().split(":").at(-1)),
      database: "postgres", user: "postgres", password: "fixture", environment: "non_production" });
    const owner = await service.createSession(config, "account/owner");
    if (useRealRunner) await until(() => owner.effectiveTools.some(tool => tool.name === "execute_code"), 16_000);
    left = await result(service.results, owner.id, exact);
    right = await result(service.results, owner.id, ["0.01", 3, "2026-02-21"]);
    const analysis = owner.submit("Run the saved fixture totals");
    await until(() => Boolean(analysis.finished_at), 18_000);
    const published = owner.unsubscribeAll(analysis.id);
    const toolErrors = published.filter(event => event.type === "tool_finished" && event.data.is_error);
    assert.equal(analysis.status, "succeeded", JSON.stringify({
      error: analysis.error, toolErrors, runnerReply,
      declaredPython: sentTools.map(names => names.includes("execute_code")),
    }));
    assert.equal(runs, 1);
    assert.equal(analysis.results.length, 2);
    assert.equal(analysis.queries_used, 0);
    assert.ok(sentTools.every(names => names.includes("execute_code")));
    const pythonEvents = published.filter(event => event.data.tool === "execute_code");
    assert.ok(pythonEvents.some(event => event.data.error_code === "ANALYSIS_SCOPE_REQUIRED"));
    assert.doesNotMatch(JSON.stringify(published), /private-python-marker|isolated-output/);
    const evidence = await service.resultEvidence(`${saved}#row=0&col=0`, owner.ownerKey);
    assert.equal(evidence.value, exact[0]);
    await service.closeSession(owner.id, owner.ownerKey);
    const outsider = await service.createSession(config, "account/other");
    assert.ok(!outsider.effectiveTools.some(tool => tool.name === "execute_code"));
    await assert.rejects(service.resultEvidence(`${saved}#row=0&col=0`, outsider.ownerKey), { code: "NOT_FOUND" });
  } finally {
    model.closeAllConnections();
    if (model.listening) await new Promise<void>(resolve => model.close(() => resolve()));
    await service?.shutdown();
    await socket.stop().catch(() => undefined);
    await db.close();
    await cleanup(app);
  }
});
