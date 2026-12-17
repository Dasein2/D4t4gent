import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import type { VisualPlan } from "../src/agent/visual-plan.js";
import { ArtifactService } from "../src/artifacts/service.js";
import { ArtifactStore } from "../src/artifacts/store.js";
import { dashboardSpec, type Component, type Dashboard, type PublishInput } from "../src/presentation/spec.js";
import { validatePlannedView } from "../src/presentation/visual-plan.js";
import { ResultStore } from "../src/results/store.js";
import { cleanup, testConfig } from "./support.js";

const session = "sess_plan", result_id = "res_original1", other = "res_another12";
const plan = (charts: VisualPlan["charts"], changes: Partial<VisualPlan> = {}): VisualPlan => ({
  metric: "订单数", window: "最近一周", grain: "日", breakdown: "渠道", aggregation: "sum",
  compare: false, allow_query: false, charts, ...changes,
});
const dashboard: Dashboard = { result_id, dimension: "day", measure: "total", title: "订单趋势", rows: [0] };
const trend: Dashboard = { ...dashboard, trend: { aggregation: "sum", groups: [] } };
const split: Dashboard = { ...dashboard, trend: { aggregation: "sum", groups: [{ label: "渠道", fields: ["shop", "online"] }] } };
const plot: Component = { id: "plot", result_id, component: "ECharts", kind: "line", fields: ["day", "total"] };
const table: Component = { id: "details", result_id, component: "DataTable", fields: ["day", "total"] };
const custom = (...nodes: Component[]): PublishInput => ({ version: 1, components: [
  { id: "root", component: "Column", children: nodes.map(n => n.id) }, ...nodes,
] });
const check = (selection: VisualPlan, input: PublishInput) =>
  validatePlannedView(selection, input, {} as ArtifactService, session, result_id);

it("pins the additive comparison to Trend and gives the user control of contributions and details in both protocols", async () => {
  const line = plan(["line"], { compare: true });
  const all = plan(["line", "contribution", "table"], { compare: true });
  await assert.rejects(check(line, custom(plot)), /Trend/);
  await assert.rejects(check(all, { dashboard: trend }), /groups/);
  await assert.rejects(check(line, dashboardSpec(split)), /groups/);
  await assert.rejects(check(plan(["line"]), { dashboard: trend }), /Trend/);
  for (const aggregation of ["distinct", "rate", "other"] as const) {
    const selected = plan(["line"], { aggregation, compare: true });
    await assert.rejects(check(selected, dashboardSpec(trend)), /Trend/);
    await check(selected, custom(plot));
  }
  for (const [selection, proposal, details] of [[line, trend, false], [all, split, true]] as const) {
    const d = { ...proposal, trend: { ...proposal.trend!, show_details: !details } };
    const compact = await check(selection, { dashboard: d });
    const full = await check(selection, dashboardSpec(d));
    assert.equal(d.trend.show_details, !details, "keep the original proposal intact");
    assert.equal(compact.dashboard?.trend?.show_details, details);
    assert.deepEqual(dashboardSpec(compact.dashboard!), full);
  }
});

it("renders the legacy daily table by default and skips building it when the user deselects it", async () => {
  const bundle = await build({ entryPoints: ["web/presentation/trend.js"], bundle: true, format: "iife", platform: "node", write: false });
  const Panel = runInNewContext(bundle.outputFiles[0]!.text + '\ncustomElements.get("d4-trend-view")',
    { cancelAnimationFrame() {}, URL, EventTarget, Event });
  const panel = new Panel();
  panel.node = dashboardSpec(trend).components[0];
  assert.ok(!Object.hasOwn(panel.node, "show_details"), "do not rewrite pre-existing view digests");
  panel.data = { fields: panel.node.fields, rows: [["2026-12-01", 10], ["2026-12-02", 11]] };
  panel.willUpdate(new Set(["node", "data"]));
  let calls = 0;
  panel.table = () => { calls++; };
  panel.render();
  assert.equal(calls, 1);
  panel.node.show_details = false;
  panel.render();
  assert.equal(calls, 1);
  panel.node.show_details = true;
  panel.render();
  assert.equal(calls, 2);
});

it("accounts for the grouped chart, metric and table and never leaves the chart type to automatic selection", async () => {
  const selected = plan(["line", "kpi", "table"]);
  const approved = await check(selected, { dashboard });
  assert.equal(approved.dashboard?.kind, "line");
  assert.equal(dashboard.kind, undefined);
  await assert.rejects(check(selected, { dashboard: { ...dashboard, kind: "bar" } }), /bar/);
  await assert.rejects(check(plan(["bar", "table"]), { dashboard }), /custom components/);
  await assert.rejects(check(plan(["bar", "kpi"]), { dashboard }), /custom components/);
  await assert.rejects(check(selected, { dashboard: { ...dashboard, result_id: other } }), /original result/);
});

it("checks every node, including extra tables, duplicate kinds and controls bound to a different result", async () => {
  const two = plan(["line", "table"]);
  const filter: Component = { id: "filter", component: "Select", result_id, field: "day" };
  await check(two, custom(filter, plot, table));
  await assert.rejects(check(two, custom(plot)), /Missing table/);
  await assert.rejects(check(plan(["line"]), custom(plot, table)), /table/);
  await assert.rejects(check(two, custom(plot, table, { ...plot, id: "second" })), /duplicate/);
  await assert.rejects(check(two, custom(plot, table, { id: "extra", component: "Metric", field: "total", result_id, row: 0 })), /kpi/);
  await assert.rejects(check(two, custom(plot, table, { id: "extra", component: "Mermaid", fields: ["a", "b"], result_id })), /Mermaid/);
  const linked = custom({ ...filter, link: [{ result_id: other, field: "day" }] }, plot, { ...table, result_id: other });
  await assert.rejects(check(two, linked), /original result/);
  await check({ ...two, allow_query: true }, linked);
  await check(plan(["bar", "line"]), custom({ ...plot, kind: "combo", fields: ["day", "orders", "amount"] }));
  await assert.rejects(check(plan(["line"]), custom({ ...plot, kind: "combo", fields: ["day", "orders", "amount"] })), /bar/);
});

it("matches the stored Artifact type and source with session ownership, ignoring its label and alternates", async t => {
  const app = await testConfig();
  t.after(() => cleanup(app));
  const results = new ResultStore(join(app.dataDir, "results"));
  const artifacts = new ArtifactService(new ArtifactStore(join(app.dataDir, "artifacts")), results, app.budgets);
  const writer = await results.create({ sessionId: session, sql: "SELECT region, amount FROM sales", previewRows: 1 });
  writer.setColumns([{ name: "region", type: "text" }, { name: "amount", type: "numeric" }]);
  await writer.append(["华东", 100]);
  const { id } = await writer.finish("none", 1);
  const { artifact } = await artifacts.createChart({ sessionId: session, spec: {
    type: "bar", result_id: id, x: { field: "region" }, value: { field: "amount" },
  } });
  const node: Component = { id: "figure", result_id: id, component: "Artifact", label: "折线图", artifact_id: artifact.id };
  await validatePlannedView(plan(["bar"]), custom(node), artifacts, session, id);
  await assert.rejects(validatePlannedView(plan(["line"]), custom(node), artifacts, session, id), /bar/);
  await assert.rejects(validatePlannedView(plan(["bar"]), custom(node), artifacts, "sess_other", id), { code: "FORBIDDEN" });
  await assert.rejects(validatePlannedView(plan(["bar"]), custom({ ...node, result_id: other }), artifacts, session, other), /bound result/);
});
