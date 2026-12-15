import assert from "node:assert/strict";
import { it } from "node:test";
import { dashboardSpec } from "../src/presentation/spec.js";
import { calendarLabels, groupedView, measureText } from "../web/presentation/state.js";
import { option } from "../web/presentation/plots.js";
import { harness, plan, queries } from "./support-phase6.js";

const publish = (result_id: string, rows = [1, 0]) => ({
  name: "presentation_publish",
  args: { dashboard: { result_id, title: "地区销售额", dimension: "region", measure: "amount", rows } },
});
const summary = { content: "[[dashboard]]" };

it("pairs a dashboard only when the filter, reviewed metrics and both views share the same bindings", () => {
  const spec = dashboardSpec(publish("res_12345678").args.dashboard);
  const group = groupedView(spec.components)!;
  assert.equal(group.plot.fields[0], "region");
  assert.equal(group.measure.row, 1);
  assert.equal(groupedView([...spec.components].reverse())!.table.id, "table");
  for (const [id, changes] of [
    ["filter", { link: [{ result_id: "res_other123", field: "region" }] }],
    ["table", { fields: ["amount", "region"] }],
    ["table", { result_id: "res_other123" }],
    ["value", { row: 0 }],
    ["trend", { kind: "scatter" }],
    ["details", { label: "独立图表" }],
  ]) {
    assert.equal(groupedView(spec.components.map(c => c.id === id ? { ...c, ...changes } : c)), undefined);
  }
});

it("labels calendar days without losing the year, time zone or distinct control values", () => {
  assert.deepEqual(calendarLabels(["2026-12-07", "2026-12-13T00:00:00.000Z"]), [
    { full: "2026-12-07", short: "12/07", week: "周一" },
    { full: "2026-12-13", short: "12/13", week: "周日" },
  ]);
  for (const values of [[], [null], ["2026-02-29"], ["2026-12-31", "2027-01-01"],
    ["2026-12-10T01:00:00Z"], ["2026-12-10", "2026-12-10T00:00:00Z"], ["12/10", 0]]) {
    assert.equal(calendarLabels(values), undefined);
  }
});

it("keeps the full series, exact tooltip values and typed highlights in the grouped chart", () => {
  const focus = { chosen: 1, color: "#2563eb", border: "#bbb" };
  const rows = [["1", "12345.0000"], [1, "-5000.123456789012345"], [null, 0], [1, 83]];
  for (const kind of ["bar", "line"]) {
    const plot = { kind, fields: ["region", "minutes"], label: "停留时长" };
    const chart = option(plot, rows, "#111", {}, focus);
    assert.equal(chart.tooltip.renderMode, "richText");
    const series = chart.series[0];
    assert.deepEqual(series.data.map((p: any) => p.itemStyle.opacity), [.25, 1, .25, 1]);
    assert.equal(series.tooltip.valueFormatter(null, 0), "12,345.0000");
    assert.equal(series.tooltip.valueFormatter(null, 1), "-5,000.123456789012345");
    assert.equal(series.name, "停留时长");
    assert.deepEqual(option(plot, rows, "#111").series[0].data, rows.map(r => Number(r[1])));
  }
  assert.equal(measureText("0.000100"), "0.000100");
  assert.equal(measureText("1234e-9"), "1234e-9");
});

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
