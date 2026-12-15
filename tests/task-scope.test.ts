import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskRecord } from "../src/agent/runtime.js";
import { projectTaskScope, type ScopeSection } from "../src/artifacts/task-scope.js";
import type { Artifact } from "../src/artifacts/types.js";
import type { BusinessEvidence } from "../src/business/types.js";
import type { ResultMeta } from "../src/results/store.js";

const at = "2026-04-12T09:00:00Z";
const task: TaskRecord = {
  id: "task_00000001", session_id: "sess_scope", created_at: at, status: "succeeded",
  goal: "私密提问", answer: "未复核原文", turns: 1, queries_used: 0, results: [],
};
const scope = { metric: "支付订单", definition_basis: "按支付成功时间统计", window: "本周", population: "正式订单", grain: "按日", baseline: "上周" };
const plan = { ...scope, scope_status: "ready", kind: "comparison", delivery: "answer", answered_at_lock: 0 } as const;
const result: ResultMeta = {
  id: "res_00000001", sessionId: task.session_id, taskId: task.id, sql: "SELECT hidden_column FROM private_table",
  columns: [{ name: "province", type: "text" }, { name: "paid", type: "numeric" }],
  rowCount: 1, bytes: 32, truncated: "none", durationMs: 1, createdAt: at, preview: [["隐私行", "9.999"]], previewRows: 1,
};
const chart: Artifact = {
  id: "art_00000001", session_id: task.session_id, kind: "chart", status: "ready", created_at: at,
  spec: { result_id: result.id, type: "bar", scope, x: { field: "province" }, value: { field: "paid" }, unit: "笔" },
  spec_version: 2, spec_hash: "test", source: { session_id: task.session_id, result_id: result.id, sql: result.sql,
    executed_at: at, row_count: 1, truncated: "none" },
};
const project = (patch: Partial<TaskRecord>, saved: ResultMeta[] = [], figures: Artifact[] = []) =>
  projectTaskScope({ ...task, ...patch }, new Map(saved.map(r => [r.id, r])), figures);
const rows = (sections: ScopeSection[], source: string) =>
  Object.fromEntries(sections.find(s => s.source === source)!.rows.map(r => [r.label, r.value]));

test("scope does not invent a metric from prose, failed results, or foreign metadata", () => {
  assert.deepEqual(project({}), []);
  assert.deepEqual(project({}, [{ ...result, error: "failed" }, { ...result, id: "res_foreign1", sessionId: "other" }], [chart]), []);
  assert.deepEqual(project({}, [result], [{ ...chart, session_id: "other" },
    { ...chart, source: { ...chart.source, session_id: "other" } }, { ...chart, status: "failed" }]).map(s => s.source), ["保存结果"]);
});

test("separates outstanding decisions, selected options and free text from the analysis plan", () => {
  const q = { id: "question-1", asked_at: at, expires_at: at, question: "按哪个日期统计？", impact: "决定订单所属期间",
    options: [{ id: "payment", label: "支付日期", field_ref: "orders.paid_at" }, { id: "creation", label: "创建日期" }] };
  const pending = project({ status: "waiting_for_user", clarifications: [q], analysis_plan: { ...plan, scope_status: "needs_clarification" } });
  assert.equal(pending[0]!.pending, true);
  assert.equal(pending[0]!.rows.filter(row => row.label === "备选口径").length, 2);
  assert.equal(pending[1]!.pending, true);
  assert.equal(q.options.length, 2);
  const done = project({ analysis_plan: plan, clarifications: [
    { ...q, answer: { text: "支付日期", field_ref: "orders.paid_at", option_id: "payment", answered_at: at } },
    { ...q, id: "question-2", question: "是否排除测试？", answer: { text: "排除测试单", answered_at: at } },
  ] });
  assert.ok(done.every(section => !section.pending));
  assert.deepEqual(done[0]!.rows, [{ label: "补充说明", value: "排除测试单" }]);
  assert.equal(done[1]!.rows[1]!.value, "orders.paid_at");
  assert.doesNotMatch(JSON.stringify(done), /创建日期/);
  assert.deepEqual(rows(done, "分析计划"), { 定义依据: scope.definition_basis, 统计对象: scope.population,
    时间范围: scope.window, 对比基线: scope.baseline, 统计粒度: scope.grain });
});

test("shows each business result's executed filters, time boundaries, units and method separately from the plan", () => {
  const business: BusinessEvidence = {
    domain: "销售", version: "1", reviewer: "内部记录", timezone: "Asia/Shanghai",
    metric: { id: "rate", label: "支付转化率", definition: "支付订单占比", owner: "内部记录", unit: "%", visualization: "number" },
    request: { metric_id: "rate", grain: "day", window: { start: "2026-04-06", end: "2026-04-13" },
      comparison: { start: "2026-03-30", end: "2026-04-06" }, filters: [{ id: "channel", value: "直营" }, { id: "user_id", value: "内部记录" }] },
    measure: "ratio", ratio_multiplier: 100, dimension: { id: "region", label: "地区", additive: false },
    tables: [{ schema: "sales", name: "orders", grain: "单", keys: ["id"] }], relations: [], status: "limited", reasons: ["最后一日数据未齐"],
  };
  const sections = project({ analysis_plan: plan }, [{ ...result, business }, { ...result, id: "res_00000002",
    business: { ...business, measure: "distinct", metric: { ...business.metric, label: "去重人数", unit: "人" } } }]);
  const actual = sections.filter(s => s.source === "指标执行记录");
  assert.deepEqual(actual.map(s => [s.title, s.resultId]), [["支付转化率", result.id], ["去重人数", "res_00000002"]]);
  const values = rows(actual, "指标执行记录");
  assert.equal(values.计算方法, "分子 ÷ 分母 × 100");
  assert.equal(values.单位, "%");
  assert.equal(values.时区, "Asia/Shanghai");
  assert.match(values.统计期间!, /2026-04-06.*2026-04-13.*不含结束日/);
  assert.match(values.对比期间!, /2026-03-30/);
  assert.match(values.分组粒度!, /按日.*地区.*不可加总/);
  assert.match(values.已用筛选!, /channel = 直营/);
  assert.equal(values.来源表, "sales.orders");
  assert.equal(values.核验限制, "最后一日数据未齐");
  assert.doesNotMatch(JSON.stringify(sections), /内部记录|9\.999|隐私行|hidden_column/);
});

test("deduplicates repeated chart scope, glossary matches and review limitations but preserves changed scope", () => {
  const hit = { id: "metric", revision: "r1", matched: "支付", term: "支付", definition: "已付且到账", expression: "COUNT(private_column)" };
  const sections = project({ analysis_plan: plan, glossary_hits: [hit, hit],
    analysis_review: { status: "limited", limitations: ["缺少退款明细", "缺少退款明细"], refs: [result.id + "#row=0&col=1"] } },
  [result], [chart, chart, { ...chart, spec: { ...chart.spec, scope: { ...scope, window: "上月" } } }]);
  const snapshots = sections.filter(s => s.source === "图表口径");
  assert.equal(snapshots.length, 2);
  assert.equal(rows(snapshots, "图表口径").数值字段, "paid");
  assert.equal(rows(snapshots, "图表口径").时间范围, undefined);
  assert.equal(rows(snapshots.slice(1), "图表口径").时间范围, "上月");
  assert.equal(rows(sections, "保存结果").复核引用字段, "paid");
  assert.equal(rows(sections, "术语库匹配").支付, "已付且到账");
  assert.equal(sections.find(s => s.source === "证据复核")!.rows.length, 1);
  assert.doesNotMatch(JSON.stringify(sections), /private_column|9\.999|隐私行|hidden_column/);
});

test("shows incomplete, reused and simulated inputs without leaking code, credentials, raw rows or private execution data", () => {
  const derived: ResultMeta = { ...result, id: "res_00000002", label: "Local SQL on res_00000001", truncated: "rows",
    lineage: { parent_result_id: result.id, operation: "local_sql", parameters: { sql: "SELECT private_text" } } };
  const synthetic: ResultMeta = { ...result, id: "res_00000003", synthetic: true,
    lineage_v2: { version: 2, execution_id: "private_text", operation: "python",
      parents: [result, derived].map(r => ({ result_id: r.id, alias: "private_text", version: "private_text" })) } };
  const sections = project({ analysis_plan: { ...plan, definition_basis: "SELECT private_text", population: "token=private_text" },
    reused_results: [derived.id], status: "incomplete", analysis_review: { status: "supported", limitations: [], refs: [result.id + "#row=0&col=1"] } },
  [{ ...result, upload: { filename: "private_text", batchId: "private_text", sha256: "private_text", sheet: "private_text" },
    label: "private_text", truncated: "bytes" }, derived, synthetic]);
  const data = JSON.stringify(sections);
  assert.match(data, /上传表格/);
  assert.match(data, /大小上限/);
  assert.match(data, /本地变换.*行数上限.*复用已有结果/);
  assert.match(data, /Python 计算 · 2 份输入.*模拟数据/);
  assert.doesNotMatch(data, /SQL|SELECT|private_text|token|隐私行|9\.999|复核引用字段|未复核原文/);
});

test("bounds long histories and hostile or oversized text while retaining useful labels", () => {
  const sections = project({ analysis_plan: { ...plan, grain: "😀".repeat(300), population: "<script>blocked</script>" } },
    Array.from({ length: 40 }, (_, i) => ({ ...result, id: "res_" + String(i).padStart(8, "0"), label: "订单\n\t" + i })));
  assert.equal(sections.length, 11);
  assert.equal(sections[1]!.title, "订单 0");
  assert.doesNotMatch(JSON.stringify(sections), /blocked|�/);
  assert.ok(sections.every(s => s.rows.length <= 12 && s.rows.every(row => Array.from(row.value).length <= 200)));
});
