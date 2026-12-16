import assert from "node:assert/strict";
import { it } from "node:test";
import { visualRequest } from "../src/agent/visual-request.js";
import { harness, plan, queries } from "./support-phase6.js";

it("distinguishes requests for a view from support questions and optional daily breakdowns", () => {
  for (const goal of ["你这个交互视图为什么不能保存到画布", "怎么创建画布？", "请给我解释一下画布", "给我一个折线图，不要交互视图", "按天给我点击人数"]) {
    assert.equal(visualRequest({ goal }), undefined, goal);
  }
  assert.deepEqual(visualRequest({ goal: "最近 35 天的收入趋势如何？按市场和渠道查看变化来源。" }),
    { interactive: false, trend: true });
  assert.deepEqual(visualRequest({ goal: "帮我做近一周每日播放次数的可交互画布" }), { interactive: true, trend: true });
  assert.deepEqual(visualRequest({ goal: "你能创建画布吗，我还想看更具体的" }), { interactive: true, trend: false });
  assert.deepEqual(visualRequest({ goal: "请生成交互式表格" }), { interactive: true, trend: false });
  assert.equal(visualRequest({ goal: "核对依据", original_goal: "给我创建交互视图", context: { recovery: "verify", reply_to: "task_x" } }), undefined);
});

it("exposes publication for an interactive table plan and preserves a limited review through canvas save", async () => {
  const replies: string[] = [];
  const h = await harness((turn, ids, phase) => {
    if (turn === 0) return { ...plan, args: { ...plan.args, delivery: "table" } };
    if (turn === 1) return queries[0]!;
    const result_id = ids.at(-1)!;
    const ref = result_id + "#row=0&col=1";
    if (phase && turn === 2) return { name: "chart_create", args: { result_id, type: "table", title: "区域明细" } };
    if (turn === (phase ? 3 : 2)) return { name: "analysis_review", args: {
      status: "limited", limitations: ["仅含样本地区"], refs: [ref],
    } };
    if (!phase && turn === 3) return { name: "presentation_publish", args: { version: 1, components: [
      { id: "root", component: "Column", children: ["region", "rows"] },
      { id: "region", component: "Select", field: "region", result_id },
      { id: "rows", component: "DataTable", result_id, label: "日期×地区", fields: ["day", "region", "amount"], column_labels: ["日期", "地区", "金额"] },
    ] } };
    return { content: "仅含样本地区，华东销售额为 123.4500 元（" + ref + "）。" };
  }, { canvases: true, leanTools: true, compactTools: true, coreTools: true,
    onRequest: payload => replies.push(JSON.stringify(payload.messages.filter((m: any) => m.role === "tool"))) });
  try {
    const { task } = await h.run("看最近一周的情况，给我创建交互视图");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.match(h.declarations[0]!.system, /publish ONE interactive view/);
    assert.ok(!h.declarations[0]!.names.includes("presentation_publish"));
    assert.ok(h.declarations[1]!.names.includes("presentation_publish"));
    assert.match(replies[3]!, /Before replying, call presentation_publish/);
    const board = await h.service.canvases.add(h.session.id, h.owner, { task_id: task.id, title: "样本明细" });
    const { snapshot } = await h.service.canvases.read(h.session.id, h.owner, board.id);
    assert.deepEqual(snapshot.review.limitations, ["仅含样本地区"]);
    assert.equal(task.artifacts?.length, 0);
    h.reset(1);
    const legacy = await h.run("你能创建画布吗，我还想看更具体的");
    assert.equal(legacy.task.artifacts?.length, 1);
    assert.equal(legacy.task.error?.code, "VIEW_INCOMPLETE");
    assert.equal(legacy.task.surface_id, undefined);
    assert.ok(!legacy.events.some(e => e.type === "ui_ready" || e.type === "answer_ready"));
    h.reset(2);
    const plain = await h.run("给我创建一张普通表格");
    assert.equal(plain.task.status, "succeeded", JSON.stringify(plain.task.error));
    assert.doesNotMatch(h.declarations.at(-1)!.system, /publish ONE interactive view/);
  } finally { await h.close(); }
});

it("reports canvas availability independently of source datasets in session_info", async () => {
  let last = "";
  const h = await harness(turn => turn === 0 ? { name: "session_info", args: {} } : { content: "仅发布的交互视图可保存。" },
    { canvases: true, onRequest: payload => { last = JSON.stringify(payload.messages.at(-1)); } });
  try {
    await h.run("为什么不能保存到画布？");
    assert.match(last, /datasets=0/);
    assert.match(last, /presentation_publish=enabled canvas_save=enabled/);
  } finally { await h.close(); }
});
