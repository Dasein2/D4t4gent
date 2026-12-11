import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService } from "../../src/agent/service.js";
import { answerValueRefs } from "../../src/agent/analysis-workflow.js";
import type { TaskEvent } from "../../src/agent/events.js";
import { createDatabaseTools, selectTools, type ToolRuntime } from "../../src/agent/tools.js";
import type { AppConfig } from "../../src/config.js";
import { ConnectionConfig } from "../../src/db/types.js";

function schemaMetrics(tools: ReturnType<typeof createDatabaseTools>) {
  return {
    count: tools.length,
    parameter_bytes: Buffer.byteLength(JSON.stringify(tools.map(tool => tool.parameters))),
  };
}

const tools = createDatabaseTools({ db: {}, budgets: {} } as ToolRuntime);
const noWorkspace = { features: { cancel: true, explain: true, explainAnalyze: true, streaming: true }, workspaceAccess: "none" } as const;
const profiles = {
  all: schemaMetrics(tools),
  postgres_no_workspace: schemaMetrics(selectTools(tools, noWorkspace)),
  doris_explain_no_workspace: schemaMetrics(selectTools(tools, { ...noWorkspace, engineProfile: { foreignKeys: false } })),
  doris_no_explain_no_workspace: schemaMetrics(selectTools(tools, { ...noWorkspace,
    features: { ...noWorkspace.features, explain: false }, engineProfile: { foreignKeys: false },
  })),
};

type Reply = { tool: string; args: Record<string, unknown> } | { text: string };
let nextReply: (() => Reply) | undefined;
let calls = 0;
let wire: { count: number; bytes: number } | undefined;
const model = createServer(async (request, response) => {
  try {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const requestBody = JSON.parse(raw);
    const reply = nextReply?.();
    assert.ok(reply, "Unexpected fixture model call");
    calls++;
    wire ??= { count: requestBody.tools.length, bytes: Buffer.byteLength(JSON.stringify(requestBody.tools)) };
    const toolCall = "tool" in reply;
    const delta = "tool" in reply ? { role: "assistant", tool_calls: [{
      index: 0, id: `call_${calls}`, type: "function",
      function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
    }] } : { role: "assistant", content: reply.text };
    response.writeHead(200, { "content-type": "text/event-stream" });
    function send(choice: object, usage?: object) {
      response.write(`data: ${JSON.stringify({ id: `fixture_${calls}`, model: "phase0", choices: [choice], usage })}\n\n`);
    }
    send({ index: 0, delta, finish_reason: null });
    send({ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" },
      { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 });
    response.end("data: [DONE]\n\n");
  } catch {
    response.writeHead(500);
    response.end("Unexpected Phase 0 fixture request");
  }
});

const dataDir = await mkdtemp(join(tmpdir(), "d4t4gent-baseline-"));
const db = await PGlite.create();
const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
let service: AnalysisService | undefined;
try {
  await db.exec(`CREATE TABLE public.sales (region text NOT NULL, amount numeric(16,2) NOT NULL);
    INSERT INTO public.sales VALUES ('North',10.10), ('North',20.20), ('South',5.05);`);
  await socket.start();
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const app: AppConfig = {
    host: "127.0.0.1", port: 0, apiToken: "phase0-fixture", dataDir,
    sessionTtlMs: 60_000, maxSessions: 5, allowPrivateNetwork: true, allowModelEdit: false, env: "development",
    model: { provider: "phase0-fixture", modelId: "phase0", api: "openai-completions",
      apiKey: "local-fixture", baseUrl: `http://127.0.0.1:${address.port}/v1`, thinkingLevel: "off" },
    budgets: { maxTurns: 40, maxQueries: 60, taskTimeoutMs: 15_000, queryTimeoutMs: 5_000,
      maxResultRows: 100, maxResultBytes: 100_000, previewRows: 2, cellChars: 200, maxDatasets: 10,
      maxChartRows: 5_000, maxChartCells: 3_600, maxArtifactsPerTask: 12 },
  };
  const runtime = service = await AnalysisService.create(app);
  const owner = "phase0-fixture";
  const session = await runtime.createSession(ConnectionConfig.parse({
    engine: "postgres", host: "127.0.0.1", port: Number(socket.getServerConn().split(":").at(-1)),
    database: "postgres", user: "postgres", password: "postgres", environment: "non_production", timezone: "UTC",
  }), owner);
  let events: TaskEvent[] = [];

  async function run(goal: string, steps: Array<Reply | (() => Reply)>, expected: string, expectedSource: number, expectedChart = false) {
    let stepIndex = 0;
    nextReply = () => {
      const step = steps[stepIndex++];
      assert.ok(step, "Unexpected fixture round");
      return typeof step === "function" ? step() : step;
    };
    const task = session.submit(goal);
    events = [];
    const stopWatching = runtime.watchTask(task.id, owner, event => events.push(event));
    try {
      const deadline = Date.now() + 18_000;
      while (!task.finished_at) {
        assert.ok(Date.now() < deadline, "Fixture task did not finish");
        await delay(10);
      }
    } finally {
      stopWatching();
    }
    const finished = events.filter(event => event.type === "tool_finished");
    assert.ok(finished.every(event => !event.data.is_error), JSON.stringify(finished.filter(event => event.data.is_error).map(event => event.data)));
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.equal(stepIndex, steps.length);
    const chart = finished.find(event => event.data.tool === "chart_create");
    assert.equal(Boolean(chart), expectedChart);
    if (expectedChart) assert.equal(task.artifacts?.length, 1);
    assert.equal(task.source_requests?.source_select?.count ?? 0, expectedSource);
    assert.ok(task.answer && task.answer.includes(expected));
    const refs = answerValueRefs(task.answer);
    assert.equal(refs.length, 1);
    assert.equal(String((await runtime.resultEvidence(refs[0]!, owner)).value), expected);
    await assert.rejects(runtime.resultEvidence(refs[0]!, "other-owner"), { code: "NOT_FOUND" });
    const resultId = refs[0]!.split("#")[0]!;
    const record = {
      goal, result_id: resultId, tool_names: finished.map(event => event.data.tool),
      model_turns: task.turns, usage: task.usage, execution_ms: task.execution_ms,
      elapsed_ms: Date.parse(task.finished_at!) - Date.parse(task.created_at),
      source_requests: Object.fromEntries(Object.entries(task.source_requests ?? {}).map(([kind, value]) => [kind, value.count])),
      checked_claims: 1, resolved_correct_refs: 1,
      first_server_chart_ms: chart ? Date.parse(chart.at) - Date.parse(task.created_at) : null,
    };
    return { resultId, record };
  }

  function query(sql: string): Reply { return { tool: "query_execute", args: { sql } }; }
  function latestResultId() {
    const event = events.findLast(entry =>
      entry.type === "tool_finished" && ["query_execute", "result_compute"].includes(String(entry.data.tool)));
    const resultId = (event?.data.details as { result_id?: string } | undefined)?.result_id;
    assert.ok(resultId, "The fixture tool did not return a result ID");
    return resultId;
  }
  const lookup = await run("How many sale records are there?", [
    query("SELECT COUNT(*) AS n FROM public.sales"),
    () => ({ text: `There are 3 records (${latestResultId()}#row=0&col=0).` }),
  ], "3", 1);
  const chart = await run("Chart sales amount by region and give the top region total.", [
    { tool: "analysis_plan", args: { kind: "descriptive", delivery: "chart", scope_status: "ready",
      metric: "sum of amount", grain: "region", definition_basis: "one currency and all fixture rows" } },
    query("SELECT region, SUM(amount) AS total FROM public.sales GROUP BY region ORDER BY total DESC"),
    () => ({ tool: "chart_create", args: { result_id: latestResultId(), type: "bar", x: { field: "region" }, value: { field: "total" } } }),
    () => ({ tool: "analysis_review", args: { status: "supported", refs: [`${latestResultId()}#row=0&col=1`] } }),
    () => ({ text: `North has 30.30 (${latestResultId()}#row=0&col=1).` }),
  ], "30.30", 1, true);
  const reuse = await run("Using the saved full regional totals, what is the overall amount?", [
    { tool: "result_compute", args: { result_id: chart.resultId, operation: { aggregates: [{ fn: "sum", field: "total", as: "total" }] } } },
    () => ({ text: `The overall amount is 35.35 (${latestResultId()}#row=0&col=0).` }),
  ], "35.35", 0);
  const reusedMeta = await runtime.results.get(reuse.resultId);
  assert.equal(reusedMeta?.lineage?.parent_result_id, chart.resultId);
  console.log(JSON.stringify({ fixture: "scripted loopback model and PGlite", profiles, first_provider_request: wire,
    cases: [lookup.record, chart.record, reuse.record] }, null, 2));
} finally {
  try {
    await service?.shutdown();
  } finally {
    model.closeAllConnections();
    if (model.listening) await new Promise<void>(resolve => model.close(() => resolve()));
    await socket.stop().catch(() => undefined);
    await db.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}
