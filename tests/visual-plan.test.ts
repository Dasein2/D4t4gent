import assert from "node:assert/strict";
import { it } from "node:test";
import type { TaskEvent } from "../src/agent/events.js";
import type { TaskRecord } from "../src/agent/runtime.js";
import { needsDailyQuery, recommendVisualPlan, visualizable, VisualPlan } from "../src/agent/visual-plan.js";
import type { ResultMeta } from "../src/results/store.js";
import { harness, plan, queries } from "./support-phase6.js";
import { until } from "./support.js";

type Fixture = Awaited<ReturnType<typeof harness>>;
const tasks = (id: string) => "/v1/sessions/" + id + "/tasks";
const answer = (id: string) => "/v1/tasks/" + id + "/answer";
const request = { goal: "查看销售额", context: { visualization: {} } };
const flags = { leanTools: true, compactTools: true, coreTools: true };

it("offers visualization for comparable measures and excludes text, identifiers, single values and unsupported sources", () => {
  const result = { rowCount: 2, columns: [{ name: "day", type: "text" }, { name: "amount", type: "text" }],
    preview: [["2026-12-01", "9.99"], ["2026-12-02", "10.10"]], truncated: "none", bytes: 80 } as ResultMeta;
  assert.ok(visualizable(result));
  assert.ok(!needsDailyQuery(result));
  assert.ok(needsDailyQuery({ ...result, preview: [result.preview[0]!, result.preview[0]!] }));
  for (const patch of [{ rowCount: 0 }, { rowCount: 1 }, { rowCount: 501 }, { error: "failed" }, { truncated: "rows" },
    { synthetic: true }, { bytes: 4194305 }, { preview: [["华南", "艾莉"], ["华北", "哈利"]] },
    { columns: [result.columns[0], { name: "user_id", type: "bigint" }] }]) {
    assert.equal(visualizable({ ...result, ...patch } as ResultMeta), false);
  }
  assert.equal(visualizable({ ...result, rowCount: 1, columns: [{ name: "current", type: "numeric" }, { name: "previous", type: "numeric" }] }), true);
  for (const metric of ["去重人数", "播放率"]) {
    const suggestion = recommendVisualPlan({ kind: "descriptive", delivery: "report", scope_status: "ready", metric,
      grain: "按天", window: "最近两天", definition_basis: "用户选择" }, false,
    { aggregation: "sum", compare: true, breakdown: "市场", charts: ["line", "table", "contribution"] });
    assert.notEqual(suggestion.aggregation, "sum");
    assert.deepEqual(suggestion.charts, ["line", "table"]);
    assert.equal(VisualPlan.safeParse({ ...suggestion, charts: ["line", "contribution"] }).success, false);
    assert.equal(VisualPlan.safeParse({ ...suggestion, charts: ["bar", "bar"] }).success, false);
  }
});

async function post(h: Fixture, path: string, body: unknown, status = 202) {
  const response = await fetch(h.base + path, { method: "POST", headers: { ...h.auth, "content-type": "application/json" },
    body: JSON.stringify(body) });
  const reply = await response.json() as { task: TaskRecord; error?: { code: string } };
  assert.equal(response.status, status, path + " " + JSON.stringify(reply.error));
  if (status === 400) assert.equal(reply.error?.code, "INVALID_INPUT");
  return reply;
}

async function pending(h: Fixture, body: object) {
  const accepted = await post(h, tasks(h.session.id), body);
  const task = h.session.getTask(accepted.task.id);
  const events: TaskEvent[] = [];
  h.session.watch(task.id, e => {
    events.push(e);
    if (e.type === "dataset_ready") h.ids.push(e.data.result_id as string);
  });
  await until(() => task.status === "waiting_for_user" || !!task.finished_at, 22_000);
  assert.equal(task.status, "waiting_for_user", JSON.stringify(task.error));
  const response = await fetch(h.base + "/v1/tasks/" + task.id, { headers: h.auth });
  assert.equal(response.status, 200);
  const snapshot = (await response.json() as { task: TaskRecord }).task;
  const question = snapshot.clarifications?.at(-1);
  assert.ok(question?.visualization);
  assert.equal(question.answer, undefined);
  assert.equal(snapshot.answer, undefined);
  assert.equal(snapshot.visual_plan, undefined);
  assert.equal(snapshot.analysis_plan?.scope_status, "needs_clarification");
  assert.equal(snapshot.queries_used, 0);
  assert.deepEqual(events.filter(e => e.type === "question_asked").map(e => e.data.visualization), [question.visualization]);
  assert.ok(!events.some(e => ["dataset_ready", "answer_ready", "ui_message", "source_request"].includes(e.type)));
  return { task, events, id: question.id, proposal: question.visualization, result: question.result_id };
}

async function published(h: Fixture, task: TaskRecord) {
  await until(() => !!task.finished_at || task.status === "waiting_for_user", 22_000);
  assert.equal(task.status, "succeeded", JSON.stringify(task.error));
  assert.ok(task.surface_id);
  assert.ok(task.analysis_review?.refs.length);
  const response = await fetch(h.base + "/v1/tasks/" + task.id + "/presentation", { headers: h.auth });
  assert.equal(response.status, 200);
  const receipt = await response.json() as any;
  assert.equal(receipt.status, "published");
  return receipt.messages[0].createSurface.dataModel;
}

it("a visual request pauses before SQL, requires an explicit edited plan and publishes only the approved Trend", async t => {
  const sql = "SELECT day::text AS day, amount FROM sales ORDER BY day";
  const proposal = { ...plan.args, metric: "销售额", window: "最近两天", grain: "按天",
    visualization: { aggregation: "sum", compare: true, charts: ["line", "table"] } };
  const h = await harness((turn, ids) => {
    // Even a provider that tries a stale declaration cannot execute this first call.
    if (turn === 0 || turn === 2) return { name: "query_execute", args: { sql } };
    if (turn === 1) return { name: "analysis_plan", args: proposal };
    if (turn === 3) return { name: "presentation_publish", args: { dashboard: {
      result_id: ids[0], title: "每日销售额", dimension: "day", measure: "amount", rows: [1, 0],
      trend: { aggregation: "sum", groups: [] },
    } } };
    return { content: "[[dashboard]]" };
  }, flags);
  try {
    const query = t.mock.method(h.session.db, "query");
    const card = await pending(h, request);
    const { task, events, id } = card;
    assert.equal(query.mock.callCount(), 0);
    assert.equal(h.declarations.length, 2);
    assert.ok(h.declarations.every(d => d.names.includes("analysis_plan") && !d.names.includes("query_execute")
      && !d.names.includes("data_profile") && !d.names.includes("presentation_publish")));
    assert.deepEqual(card.proposal, { ...proposal.visualization, metric: "销售额", grain: "按天", window: "最近两天",
      breakdown: "", allow_query: true });
    const path = answer(task.id);
    await post(h, path, { question_id: id, text: "确认生成" }, 400);
    await post(h, path, { question_id: id, visualization: { ...card.proposal, allow_query: false } }, 400);
    await post(h, path, { question_id: id, visualization: { ...card.proposal, grain: " " } }, 400);
    assert.equal(task.status, "waiting_for_user");
    assert.equal(task.clarifications?.[0]?.answer, undefined);
    assert.equal(query.mock.callCount(), 0);

    const approved = { ...card.proposal, metric: "实际销售额", window: "2026-12-01 至 2026-12-02", charts: ["line"] };
    await post(h, path, { question_id: id, visualization: approved });
    const model = await published(h, task);
    assert.deepEqual(task.visual_plan, approved);
    assert.match(task.answer!, /实际销售额为 98\.1200.*低于 2026-12-01.*123\.4500/);
    assert.equal(task.analysis_plan?.scope_status, "ready");
    assert.equal(task.analysis_plan?.metric, approved.metric);
    assert.equal(task.analysis_plan?.window, approved.window);
    assert.equal(query.mock.callCount(), 1);
    assert.ok(h.declarations[2]!.names.includes("query_execute"));
    assert.ok(h.declarations[3]!.names.includes("presentation_publish"));
    assert.equal(model.nodes[0].component, "Trend");
    assert.equal(model.nodes[0].show_details, false);
    assert.equal(model.tables[0].rows[1][1], "98.1200");
    assert.equal(events.filter(e => e.type === "question_answered").length, 1);
    assert.equal(events.filter(e => e.type === "ui_ready").length, 1);
    assert.ok(events.findIndex(e => e.type === "question_answered") < events.findIndex(e => e.type === "dataset_ready"));
    await post(h, path, { question_id: id, visualization: approved }, 409);
  } finally { await h.close(); }
});

it("a saved visualization is bound to its parent and session, and cannot read, review or publish a sibling result", async t => {
  const h = await harness((turn, ids, phase) => {
    if (!phase) return queries[turn] ?? { content: "查询完成。" };
    const [selected, sibling] = ids;
    if (turn < 2) return { name: "result_read", args: { result_id: turn ? selected : sibling } };
    if (turn === 2) return { name: "analysis_plan", args: { ...plan.args, metric: "销售额",
      visualization: { charts: ["bar", "kpi", "table"] } } };
    if (turn === 3) return queries[0]!;
    if (turn === 4) return { name: "analysis_review", args: { status: "supported", refs: [sibling + "#row=0&col=1"] } };
    if (turn === 5) return { name: "chart_create", args: { result_id: sibling, type: "table", title: "门店明细" } };
    if (turn === 6 || turn === 7) return { name: "presentation_publish", args: { dashboard: {
      result_id: turn === 6 ? sibling : selected, title: "地区销售额", dimension: "region", measure: "amount", rows: [0],
    } } };
    return { content: "[[dashboard]]" };
  }, flags);
  try {
    const { task: parent } = await h.run("列出销售和门店明细");
    assert.equal(parent.status, "succeeded", JSON.stringify(parent.error));
    assert.equal(h.ids.length, 2);
    const selected = h.ids[0]!;
    const other = await h.session.db.query("SELECT region, orders FROM sales");
    const second = await h.service.createSession(h.config, h.owner);
    const body = { goal: "使用这份结果", context: { reply_to: parent.id, visualization: { result_id: selected } } };
    await post(h, tasks(second.id), body, 404);
    await post(h, tasks(h.session.id), { ...body, context: { visualization: { result_id: selected } } }, 400);
    await post(h, tasks(h.session.id), { ...body, context: { ...body.context, visualization: { result_id: other.id } } }, 400);
    await post(h, tasks(h.session.id), { ...body, context: { ...body.context, visualization: { result_id: selected, allow_query: true } } }, 400);
    assert.equal(second.listTasks().length, 0);
    assert.equal(h.session.listTasks().length, 1);

    const before = h.session.db.snapshot().queries.used;
    const query = t.mock.method(h.session.db, "query");
    const start = h.declarations.length;
    h.reset(1);
    const { task, id, result, proposal, events } = await pending(h, body);
    assert.equal(result, selected);
    assert.equal(proposal.allow_query, false);
    assert.deepEqual(task.reused_results, [selected]);
    await post(h, answer(task.id), { question_id: id, visualization: { ...proposal, result_id: h.ids[1] } }, 400);
    await post(h, answer(task.id), { question_id: id, visualization: proposal });
    const model = await published(h, task);
    assert.deepEqual(task.results, [selected]);
    assert.ok(task.analysis_review!.refs.every(ref => ref.startsWith(selected + "#")));
    assert.deepEqual(model.tables.map((table: { id: string }) => table.id), [selected]);
    assert.equal(h.session.db.snapshot().queries.used, before);
    assert.equal(query.mock.callCount(), 0);
    assert.equal(task.queries_used, 0);
    assert.ok(!events.some(e => e.type === "source_request" || e.type === "dataset_ready"));
    for (const d of h.declarations.slice(start)) {
      assert.ok(d.names.includes("result_read"));
      assert.ok(!d.names.some(n => ["query_execute", "data_discover", "data_profile", "workspace_list", "result_transform"].includes(n)));
    }
    const results = (name: string) => events.filter(e => e.type === "tool_finished" && e.data.tool === name);
    assert.deepEqual(results("result_read").map(e => e.data.error_code), ["FORBIDDEN", undefined]);
    assert.equal(results("analysis_review")[0]?.data.error_code, "ANALYSIS_REVIEW_REQUIRED");
    assert.equal(results("chart_create")[0]?.data.error_code, "FORBIDDEN");
    assert.deepEqual(task.artifacts, []);
    assert.deepEqual(results("presentation_publish").map(e => e.data.error_code), ["INVALID_INPUT", undefined]);
    assert.equal(events.filter(e => e.type === "ui_ready").length, 1);
  } finally { await h.close(); }
});

it("a change of grain on a saved category result only opens source queries after explicit consent", async t => {
  const h = await harness((turn, ids, phase) => {
    if (!phase) return turn ? { content: "已列出各区销售额。" }
      : { name: "query_execute", args: { sql: "SELECT region, amount FROM sales" } };
    if (!turn) return { name: "analysis_plan", args: { ...plan.args, metric: "销售额", window: "最近两天", grain: "按日",
      visualization: { aggregation: "sum", compare: true, charts: ["line"] } } };
    if (turn === 1) return { name: "query_execute", args: { sql: "SELECT day::text AS day, amount FROM sales ORDER BY day" } };
    if (turn === 2) return { name: "presentation_publish", args: { dashboard: {
      result_id: ids.at(-1), title: "每日销售额", dimension: "day", measure: "amount", rows: [1, 0],
      trend: { aggregation: "sum", groups: [] },
    } } };
    return { content: "[[dashboard]]" };
  }, flags);
  try {
    const { task: parent } = await h.run("各区销售额");
    h.reset(1);
    const query = t.mock.method(h.session.db, "query");
    const { task, proposal, id } = await pending(h, { goal: "改按天看趋势",
      context: { reply_to: parent.id, visualization: { result_id: parent.results[0] } } });
    assert.equal(task.clarifications?.[0]?.needs_daily_query, true);
    assert.equal(proposal.compare, false);
    const revised = { ...proposal, charts: ["line"], compare: true };
    await post(h, answer(task.id), { question_id: id, visualization: revised }, 400);
    assert.equal(query.mock.callCount(), 0);
    assert.equal(task.status, "waiting_for_user");
    await post(h, answer(task.id), { question_id: id, visualization: { ...revised, allow_query: true } });
    const view = await published(h, task);
    assert.equal(query.mock.callCount(), 1);
    assert.notEqual(view.tables[0].id, parent.results[0]);
    assert.equal(view.nodes[0].component, "Trend");
  } finally { await h.close(); }
});

it("a text-only opt-in reply becomes an editable form, and ordinary turns keep their original Pi projection", async () => {
  const declarations: Map<string, { parameters: { properties: Record<string, unknown> } }>[] = [];
  const h = await harness(() => ({ content: "纯文本回复" }), { ...flags, onRequest: payload => {
    // Re-activating tools can reorder Pi's list. Compare every declaration by name.
    declarations.push(new Map(payload.tools.map((t: any) => [t.function.name, t.function])));
  } });
  try {
    const first = await h.run(request.goal);
    assert.equal(first.task.status, "succeeded");
    assert.equal(first.task.answer, "纯文本回复");
    assert.equal(first.task.clarifications, undefined);
    assert.ok(h.declarations[0]!.names.includes("query_execute"));
    const { task, proposal, events } = await pending(h, request);
    assert.equal(proposal.metric, "");
    assert.equal(proposal.window, "");
    assert.equal(proposal.grain, "");
    assert.ok(!events.some(e => e.type === "message_delta"));
    await post(h, "/v1/tasks/" + task.id + "/cancel", {}, 200);
    assert.equal(task.status, "cancelled");
    const last = await h.run(request.goal);
    assert.equal(last.task.status, "succeeded");
    assert.equal(last.task.clarifications, undefined);
    assert.equal(declarations.length, 3);
    assert.deepEqual(declarations[2], declarations[0]);
    assert.ok(!Object.hasOwn(declarations[0]!.get("analysis_plan")!.parameters.properties, "visualization"));
    assert.ok(Object.hasOwn(declarations[1]!.get("analysis_plan")!.parameters.properties, "visualization"));
  } finally { await h.close(); }
});
