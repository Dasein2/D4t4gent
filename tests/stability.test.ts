import { it } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { AppError } from "../src/errors.js";
import { modelTool } from "../src/agent/model-schema.js";
import { findingValue } from "../src/agent/analysis-workflow.js";
import { usesParentEvidence } from "../src/agent/review-recovery.js";
import { createDatabaseTools, type ToolRuntime } from "../src/agent/tools.js";
import { workerExit } from "../src/analysis/results.js";
import { harness, plan, queries } from "./support-phase6.js";
import { until } from "./support.js";

it("projects every optional and core schema without rewriting executable parameters", () => {
  const stub = () => {};
  const tools = createDatabaseTools({ db: {}, budgets: {}, loadSkill: stub, publishPresentation: stub,
    executeCode: stub, workspaceList: stub, revealGroup: stub } as unknown as ToolRuntime);
  assert.ok(tools.length >= 27);
  const original = JSON.stringify(tools);
  for (const api of ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]) {
    for (const tool of tools) {
      const projected = modelTool(tool, api);
      assert.equal(projected.parameters.type, "object", tool.name);
      assert.ok(!JSON.stringify(projected.parameters).includes('"$schema"'));
      if (tool.name === "analysis_diagram") assert.ok(projected.parameters[api.startsWith("google") ? "anyOf" : "oneOf"]);
    }
  }
  assert.equal(JSON.stringify(tools), original);
  assert.throws(() => modelTool({ name: "broken", description: "", parameters: { anyOf: [{ type: "string" }] } }, ""), /broken/);
});

it("distinguishes worker shutdown signals from explicit memory failures", () => {
  assert.deepEqual(workerExit(null, "SIGKILL", true, false).details,
    { worker_reason: "signal", exit_code: null, signal: "SIGKILL", initialized: true });
  assert.equal(workerExit(1, null, false, false).details?.worker_reason, "initialization");
  assert.equal(workerExit(null, "SIGABRT", true, true).details?.worker_reason, "out_of_memory");
});

it("binds reviewed numeric cells with exact decimal rounding and excludes other results in verify", async () => {
  assert.equal(findingValue("135.625", "currency"), "135.63");
  assert.equal(findingValue("-9007199254740993.995", "currency"), "-9007199254740994.00");
  assert.throws(() => findingValue(null));
  const h = await harness((turn, ids) => {
    if (!turn) return plan;
    if (turn === 1) return { name: "query_execute", args: { sql: "SELECT 135.625::numeric AS median FROM sales LIMIT 1" } };
    if (turn <= 3) return { name: "analysis_review", args: { status: "supported", findings: [
      { label: "中位数", column: turn === 2 ? "wrong" : "median", value_ref: ids[0] + "#row=0&col=0", format: "currency" }] } };
    return { content: "[[findings]]" };
  });
  try {
    const { task, events } = await h.run("中位数");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.equal(task.evidence_status, "bound");
    assert.ok(events.some(e => e.data.error_code === "ANALYSIS_REVIEW_REQUIRED"));
    assert.equal(task.answer, "- 中位数 **135.63**（" + h.ids[0] + "#row=0&col=0）");
    assert.equal((await h.session.db.readResult(h.ids[0]!, 0, 1)).rows[0]![0], "135.625");
    assert.equal(usesParentEvidence(task, { refs: [], status: "supported", limitations: [],
      findings: [{ label: "other", value_ref: "res_deadbeef#row=0&col=0" }] }), false);
  } finally { await h.close(); }
});

it("stops local retry storms, refuses mental arithmetic and resumes a failed view without source access", async () => {
  const h = await harness((turn, ids, phase) => {
    if (phase === 1) return turn ? { content: "尚未生成" } : queries[0]!;
    if (phase === 2) {
      if (!turn) return plan;
      if (turn === 1) return { name: "presentation_publish", args: { dashboard: {
        result_id: ids.at(-1), title: "销售额", dimension: "region", measure: "amount", rows: [0, 1] } } };
      return { content: "[[dashboard]]" };
    }
    if (!turn) return queries[0]!;
    if (turn <= 2) return { name: "result_transform", args: { source: { kind: "result", id: ids[0] }, sql: "SELECT sum(amount) FROM data" } };
    return { content: "我推算为 1621.20" };
  });
  try {
    let attempts = 0;
    h.session.db.resultSql = async () => { attempts++; throw workerExit(null, "SIGKILL", true, false); };
    const { task, events } = await h.run("本地计算并保存合计");
    assert.equal(attempts, 1);
    assert.equal(task.status, "incomplete");
    assert.equal(task.error?.code, "COMPUTATION_INCOMPLETE");
    assert.ok(!events.some(e => e.type === "answer_ready"));
    h.reset(1);
    const parent = (await h.run("生成仪表板")).task;
    assert.equal(parent.error?.code, "VIEW_INCOMPLETE");
    assert.throws(() => h.session.submit("继续", { context: { recovery: "continue", reply_to: parent.id, target_scope: "other" } }), AppError);
    h.reset(2);
    const n = h.declarations.length;
    const child = h.session.submit("继续", { context: { recovery: "continue", reply_to: parent.id } });
    await until(() => !!child.finished_at, 20000);
    assert.equal(child.status, "succeeded", JSON.stringify(child.error));
    assert.ok(child.surface_id);
    assert.equal(child.queries_used, 0);
    assert.ok(h.declarations.slice(n).every(d => !d.names.includes("query_execute")));
    assert.equal(parent.status, "incomplete");
  } finally { await h.close(); }
});

it("cancels a worker, releases abort listeners and permits the next isolated calculation", async () => {
  const h = await harness(() => ({ content: "done" }));
  try {
    const source = await h.session.db.query("SELECT amount FROM sales");
    const sql = "SELECT sum(amount) AS total FROM data";
    const signal = new AbortController();
    const pending = h.session.db.resultSql(source.id, sql, false, undefined, true, signal.signal);
    await until(() => getEventListeners(signal.signal, "abort").length > 0);
    signal.abort();
    await assert.rejects(pending, { code: "QUERY_CANCELLED" });
    assert.equal(getEventListeners(signal.signal, "abort").length, 0);
    assert.equal((await h.session.db.listResults()).length, 1);
    for (let i = 0; i < 2; i++) {
      const next = new AbortController();
      const derived = await h.session.db.resultSql(source.id, sql, false, undefined, true, next.signal);
      assert.equal(derived.rowCount, 1);
      assert.equal(getEventListeners(next.signal, "abort").length, 0);
    }
  } finally { await h.close(); }
});
