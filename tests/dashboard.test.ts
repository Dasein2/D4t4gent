import assert from "node:assert/strict";
import { it } from "node:test";
import { harness, plan, queries } from "./support-phase6.js";

const publish = (result_id: string, rows = [1, 0]) => ({
  name: "presentation_publish",
  args: { dashboard: { result_id, title: "地区销售额", dimension: "region", measure: "amount", rows } },
});
const summary = { content: "[[dashboard]]" };

it("builds an interactive dashboard and exact visible citations in one call after the query", async () => {
  const h = await harness((turn, ids) => {
    if (!turn) return plan;
    if (turn === 1) return { name: "query_execute", args: { sql: "SELECT orders, amount, region FROM sales ORDER BY region" } };
    return turn === 2 ? publish(ids[0]!) : summary;
  });
  try {
    const { task, events } = await h.run("各地区销售额");
    const id = h.ids[0]!;
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.deepEqual(events.filter(e => e.type === "tool_started").map(e => e.data.tool),
      ["analysis_plan", "query_execute", "presentation_publish"]);
    const refs = [1, 0].flatMap(row => [2, 1].map(col => id + "#row=" + row + "&col=" + col));
    assert.deepEqual(task.analysis_review?.refs, refs);
    assert.ok(task.answer?.includes("华南（" + refs[0] + "） 98.1200（" + refs[1] + "）"), task.answer);
    assert.ok(task.answer?.includes("华东（" + refs[2] + "） 123.4500（" + refs[3] + "）"));
    assert.equal(events.find(e => e.type === "answer_ready")?.data.answer, task.answer);
    assert.doesNotMatch(JSON.stringify(events.filter(e => e.type === "tool_finished" && e.data.tool === "presentation_publish")), /华东|123\.4500/);
    const saved = h.service.history.presentation(task.id, h.owner)!;
    assert.deepEqual(saved.spec.components.filter(n => "row" in n).map(n => n.row), [1, 1]);
    assert.deepEqual(saved.spec.components.slice(-3).map(n => n.component), ["Grid", "ECharts", "DataTable"]);
    await assert.rejects(h.service.readPresentation(task.id, h.owner + "-other"));
    await h.restart();
    assert.equal((await h.service.readPresentation(task.id, h.owner)).status, "published");
  } finally { await h.close(); }
});

it("keeps invalid dashboards atomic and never converts limited evidence or incorrect prose into a supported answer", async () => {
  const h = await harness((turn, ids, phase) => {
    if (!turn) return plan;
    if (turn === 1) return queries[0]!;
    const id = ids.at(-1)!;
    if (phase === 0 && turn === 2) return publish(id, [0, 99]);
    if (phase === 1 && turn === 2) return { name: "analysis_review", args: { status: "limited", refs: [id + "#row=0&col=1"], limitations: ["部分地区"] } };
    if (phase === 2 && turn === 2) return { name: "analysis_review", args: { status: "supported", refs: [id + "#row=0&col=1"] } };
    if (phase >= 3 && turn === 2) return publish(id);
    if ((phase === 1 || phase === 2) && turn === 3) return publish(id);
    if (phase === 3) return { content: "错误引用 " + id + "#row=0&col=4" };
    if (phase === 4) return { content: "[[dashboard]]\n\n未经复核的 99 单" };
    return summary;
  });
  try {
    const invalid = await h.run("行号越界");
    assert.equal(invalid.task.analysis_review, undefined);
    assert.equal(invalid.task.surface_id, undefined);
    assert.ok(!invalid.events.some(e => e.type === "ui_message"));
    h.reset(1);
    const limited = await h.run("保留有限结论");
    assert.equal(limited.task.analysis_review?.status, "limited");
    assert.equal(limited.task.surface_id, undefined);
    h.reset(2);
    const previous = await h.run("扩展完全兼容的复核");
    assert.equal(previous.task.status, "succeeded", JSON.stringify(previous.task.error));
    assert.equal(previous.task.analysis_review?.refs.length, 4);
    h.reset(3);
    const mismatch = await h.run("错误正文不能借用摘要");
    assert.equal(mismatch.task.status, "incomplete");
    assert.equal(mismatch.task.surface_id, undefined);
    assert.ok(mismatch.events.some(e => e.type === "ui_error"));
    h.reset(4);
    const mixed = await h.run("摘要后不能追加未经复核的订单数");
    assert.equal(mixed.task.status, "incomplete");
    assert.equal(mixed.task.surface_id, undefined);
    assert.ok(!mixed.events.some(e => e.type === "answer_ready"));
  } finally { await h.close(); }
});
