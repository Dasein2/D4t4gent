import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { ArtifactService } from "../src/artifacts/service.js";
import { ArtifactStore } from "../src/artifacts/store.js";
import type { ChartSpec } from "../src/artifacts/types.js";
import { ResultStore } from "../src/results/store.js";
import { cleanup, testConfig } from "./support.js";
import { harness, plan } from "./support-phase6.js";

it("uses the same saved axis for auto charts and reviewed dashboards, then preserves the user's choice", async () => {
  const cases = [
    { dimension: "day", expected: "line" },
    { dimension: "region", expected: "bar" },
    { dimension: "day", expected: "bar", explicit: "bar" },
  ];
  const h = await harness((turn, ids, phase) => {
    const { dimension, explicit } = cases[phase]!;
    const result_id = ids.at(-1);
    if (!turn) return plan;
    if (turn === 1) return { name: "query_execute", args: { sql: "SELECT region, amount, day::text AS day FROM sales ORDER BY day" } };
    if (turn === 2) return { name: "chart_create", args: {
      result_id, type: explicit ?? "auto", x: { field: dimension }, value: { field: "amount" },
    } };
    if (turn === 3) return { name: "presentation_publish", args: { dashboard: {
      title: "销售额", result_id, dimension, measure: "amount", rows: [1, 0], kind: explicit,
    } } };
    return { content: "[[dashboard]]" };
  });
  try {
    for (const [phase, { dimension, expected, explicit }] of cases.entries()) {
      h.reset(phase);
      const { task, events } = await h.run("查看销售额的图表和分组明细");
      assert.equal(task.status, "succeeded", JSON.stringify(task.error));
      assert.deepEqual(events.filter(e => e.type === "tool_started").map(e => e.data.tool),
        ["analysis_plan", "query_execute", "chart_create", "presentation_publish"]);
      assert.equal(task.artifacts?.length, 1);
      const sessionId = h.session.id;
      const chart = await h.service.artifacts.ownedBy(task.artifacts![0]!, sessionId);
      const saved = h.service.history.presentation(task.id, h.owner)!;
      const plot = saved.spec.components.find(c => c.component === "ECharts")!;
      assert.equal(plot.kind, expected);
      assert.equal(chart.spec.type, plot.kind);
      assert.equal(chart.source.result_id, plot.result_id);
      assert.equal(chart.data!.rows[0]![1], "123.4500");
      const refs = [1, 0].flatMap(row => [dimension === "day" ? 2 : 0, 1].map(col => plot.result_id + "#row=" + row + "&col=" + col));
      assert.deepEqual(task.analysis_review?.refs, refs);
      const calls = h.declarations.length, queries = h.session.db.snapshot().queries.used;
      const retry = await h.service.artifacts.createChart({ sessionId, spec: { ...chart.spec, type: "bar" }, auto: !explicit });
      assert.equal(retry.reused, true);
      assert.equal(retry.artifact.id, chart.id);
      const read = () => h.service.readPresentation(task.id, h.owner);
      assert.deepEqual((await read()).review.refs, refs);
      if (phase === 0) {
        await assert.rejects(h.service.readPresentation(task.id, h.owner + "-other"), { code: "TASK_NOT_FOUND" });
        const input = { action: "restyle", component_id: plot.id, kind: "bar", surface_id: saved.surface_id,
          revision: saved.revision, idempotency_key: "switch-chart" };
        await assert.rejects(h.service.interactPresentation(task.id, h.owner + "-other", input), { code: "TASK_NOT_FOUND" });
        const reply = await h.service.interactPresentation(task.id, h.owner, input);
        assert.equal(reply.mode, "patch");
        assert.deepEqual(reply.review.refs, refs);
        assert.equal(h.session.db.snapshot().queries.used, queries);
        await h.restart();
        const restored = await read();
        assert.equal(restored.revision, 2);
        const next = h.service.history.presentation(task.id, h.owner)!;
        assert.equal(next.spec.components.find(c => c.component === "ECharts")?.kind, "bar");
        assert.equal((await h.service.artifacts.ownedBy(chart.id, sessionId)).spec.type, "line");
      } else {
        assert.equal(h.session.db.snapshot().queries.used, queries);
      }
      assert.equal(h.declarations.length, calls);
    }
  } finally { await h.close(); }
});

it("resolves auto before deduplication while retaining source, validation, session and budget checks", async () => {
  const app = await testConfig();
  const sessionId = "sess_visualdecision";
  const results = new ResultStore(join(app.dataDir, "results"));
  const artifacts = new ArtifactService(new ArtifactStore(join(app.dataDir, "artifacts")), results,
    { ...app.budgets, maxChartRows: 3, maxArtifactsPerTask: 1 });
  const save = async (rows: unknown[][], truncated: "none" | "rows" = "none") => {
    const writer = await results.create({ sessionId, sql: "SELECT day, region, amount FROM sales", previewRows: 1 });
    writer.setColumns([{ name: "day", type: "text" }, { name: "region", type: "text" }, { name: "amount", type: "numeric" }]);
    for (const row of rows) await writer.append(row);
    return (await writer.finish(truncated, 1)).id;
  };
  try {
    const a = ["2026-12-01", "华东", "9.000"], b = ["2026-12-02", "华南", "11.250"];
    const base: ChartSpec = { type: "bar", result_id: await save([a, b]), x: { field: "day" }, value: { field: "amount" } };
    const create = (spec: Partial<ChartSpec> = {}, taskId?: string) =>
      artifacts.createChart({ sessionId, taskId, auto: true, spec: { ...base, ...spec } });
    const taskId = "task_visualdecision";
    const first = await create({}, taskId);
    assert.equal(first.reused, false);
    assert.equal(first.artifact.spec.type, "line");
    assert.deepEqual(first.artifact.data?.rows, [[a[0], a[2]], [b[0], b[2]]]);
    const explicit = await artifacts.createChart({ sessionId, taskId, spec: { ...base, type: "line" } });
    assert.equal(explicit.reused, true);
    assert.equal(explicit.artifact.id, first.artifact.id);
    await assert.rejects(create({ value_sort: "desc" }, taskId), { code: "ARTIFACT_LIMIT_REACHED" });
    const ranked = await create({ value_sort: "desc" });
    assert.equal(ranked.artifact.spec.type, "bar");
    assert.deepEqual(ranked.artifact.compiled?.point_rows, [[1, 0]]);
    assert.equal((await create({ x: { field: "day", order: [b[0]!, a[0]!] } })).artifact.spec.type, "bar");
    const uneven = await create({ result_id: await save([a, b, ["2026-12-04", "华南", "59.00"]]) });
    assert.equal(uneven.artifact.spec.type, "bar");
    assert.equal((await create({ result_id: await save([a]), x: undefined })).artifact.spec.type, "kpi");
    const heat = await create({ x: { field: "day", sort: "label" }, y: { field: "region", sort: "label" } });
    assert.equal(heat.artifact.spec.type, "heatmap");

    const count = (await artifacts.listBySession(sessionId)).length;
    await assert.rejects(artifacts.createChart({ sessionId: "sess_other", auto: true, spec: base }), { code: "FORBIDDEN" });
    await assert.rejects(create({ x: undefined }), { code: "CHART_SPEC_INVALID" });
    await assert.rejects(create({ x: { field: "missing" } }), { code: "CHART_FIELD_UNKNOWN" });
    await assert.rejects(create({ value: { field: "region" } }), { code: "CHART_VALUE_NOT_NUMERIC" });
    await assert.rejects(create({ y: { field: "region" } }), { code: "CHART_ORDER_REQUIRED" });
    await assert.rejects(create({ result_id: await save([a, a]) }), { code: "CHART_DUPLICATE_CELL" });
    await assert.rejects(create({ result_id: await save([a], "rows") }), { code: "CHART_RESULT_TRUNCATED" });
    await assert.rejects(create({ result_id: await save([a, b, a, b]) }), { code: "CHART_TOO_MANY_ROWS" });
    assert.equal((await artifacts.listBySession(sessionId)).length, count);
  } finally { await cleanup(app); }
});
