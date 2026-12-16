import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { TaskRecord } from "../src/agent/runtime.js";
import { AnalysisService } from "../src/agent/service.js";
import { SnapshotStore } from "../src/analysis/snapshots.js";
import { AnalysisWorkspace } from "../src/analysis/workspace.js";
import { DiagramRenderer } from "../src/artifacts/diagram-renderer.js";
import type { SharedAssets } from "../src/db/shared-assets.js";
import { AppError } from "../src/errors.js";
import { DataBindingResolver } from "../src/presentation/bindings.js";
import { InteractionRequest } from "../src/presentation/interaction.js";
import { PresentationRuntime } from "../src/presentation/runtime.js";
import { cleanup, testConfig } from "./support.js";

const owner = "account/fixture", session = "sess_presentationpatch";
const date = "2026-12-01";
const selection = { start: date, end: "2026-12-02", split: 0, focus: 1 };

async function fixture(t: TestContext) {
  const app = await testConfig();
  const service = await AnalysisService.create(app);
  t.after(async () => { await service.shutdown(); await cleanup(app); });
  const ref = "shared:fixture", access = { active: true, version: 1 };
  const shared = { versionFor() {
    if (!access.active) throw new AppError("ASSET_ACCESS_REVOKED", "fixture revocation");
    return access.version;
  } } as unknown as SharedAssets;
  service.history.saveSession(owner, { session_id: session, assetRef: ref, status: "closed" });
  const workspace = new AnalysisWorkspace(service.history, service.results, new SnapshotStore(join(app.dataDir, "snapshots")),
    service.artifacts, new DiagramRenderer(join(app.dataDir, "diagrams")), shared);
  const runtime = new PresentationRuntime(new DataBindingResolver(workspace, service.results, service.artifacts));
  const writer = await service.results.create({ sessionId: session, previewRows: 1, sql: "private" });
  writer.setColumns(["day", "amount", "online", "extra"].map(name => ({ name, type: name === "day" ? "text" : "numeric" })));
  await writer.append([date, "31.20", "11.20", "20.00"]);
  await writer.append(["2026-12-02", "35.90", "13.90", "22.00"]);
  const meta = await writer.finish("none", 1);
  await service.results.saveMeta({ ...meta, sourceAsset: { ref, version: access.version } });
  const result_id = meta.id;
  const citation = result_id + "#row=0&col=0";
  const task: TaskRecord = {
    id: "task_0123456789abcdefghij", session_id: session, goal: "每日销售", status: "running", results: [result_id],
    created_at: new Date().toISOString(), turns: 0, queries_used: 0,
    analysis_plan: { kind: "comparison", delivery: "chart", scope_status: "ready", metric: "销售额",
      definition_basis: "每日合计", answered_at_lock: 0 },
    analysis_review: { status: "supported", limitations: [], refs: [citation] },
  };
  const published: TaskRecord = { ...task, status: "succeeded", answer: date + " " + citation, surface_id: "ui_" + task.id };
  const request = (body: object) => InteractionRequest.parse({
    revision: 1, surface_id: published.surface_id, idempotency_key: "fixture0001", ...body,
  });
  const view = (fields = ["day", "amount"], kind = "bar", children = ["range", "plot"]) => ({
    version: 1, components: [
      { component: "Column", id: "root", children },
      { component: "DateRange", id: "range", result_id, field: "day" },
      { component: "ECharts", id: "plot", result_id, fields, kind },
    ],
  });
  return { runtime, task, published, request, view, result_id, access, file: service.results.dataPath(result_id) };
}

it("only emits node updates that recreate the entire new preview, including columns and ordered children", async t => {
  const { runtime, task, view, result_id } = await fixture(t);
  const first = await runtime.stage(owner, task, view());
  const second = await runtime.stage(owner, task, view(undefined, "line"), first.saved);
  assert.equal(second.patch?.length, 1);
  const applied = structuredClone(first.message);
  const update = second.patch![0]!.updateDataModel;
  assert.equal(update.path, "/nodes/2");
  applied.createSurface.dataModel!.nodes[2] = update.value;
  assert.deepEqual(applied, second.message);
  const digest = createHash("sha256")
    .update(JSON.stringify([owner, session, task.analysis_plan, task.analysis_review, second.message])).digest("hex");
  assert.equal(second.saved.digest, digest, "existing persisted digests stay readable");

  for (const [fields, columns] of [
    [["day", "extra"], [0, 3]],
    [["day", "amount", "extra"], [0, 1, 3]],
    [["day", "extra", "amount"], [0, 3, 1]],
  ] as const) {
    const next = await runtime.stage(owner, task, view([...fields]), second.saved);
    assert.equal(next.patch, undefined);
    const table = next.message.createSurface.dataModel!.tables[0];
    assert.deepEqual(table.fields, fields);
    assert.deepEqual(table.columns, columns);
    assert.equal(table.rows[1][fields.indexOf("extra")], "22.00");
    assert.deepEqual((await runtime.preview(owner, task, next.saved)).messages, [next.message]);
  }
  const reorder = await runtime.stage(owner, task, view(undefined, "line", ["plot", "range"]), second.saved);
  assert.equal(reorder.patch, undefined);
  assert.deepEqual(reorder.message.createSurface.components![0]!.children, ["plot", "range"]);
  const linked = (field: string) => ({
    version: 1, components: [
      { component: "Column", id: "root", children: ["choose", "table"] },
      { component: "Select", id: "choose", result_id, field: "day", link: [{ result_id, field }] },
      { component: "DataTable", id: "table", result_id, fields: ["day", "amount"] },
    ],
  });
  const original = await runtime.stage(owner, task, linked("online"));
  const relinked = await runtime.stage(owner, task, linked("extra"), original.saved);
  assert.equal(relinked.patch, undefined);
  assert.deepEqual(relinked.message.createSurface.dataModel!.tables[0].columns, [0, 1, 3]);
  for (const ref of ["#row=00&col=0", "#row=2&col=0", "#row=0&col=3"]) {
    const analysis_review = { ...task.analysis_review!, refs: [result_id + ref] };
    await assert.rejects(runtime.stage(owner, { ...task, analysis_review }, view()), { code: "INVALID_INPUT" });
  }
});

it("rechecks access and evidence before state or style changes, even for a same-size change outside the row preview", async t => {
  const { runtime, task, published, request, view, access, file } = await fixture(t);
  const { saved } = await runtime.stage(owner, task, view());
  const filter = request({ action: "filter", component_id: "range", value: { start: date } });
  const restyle = request({ action: "restyle", component_id: "plot", kind: "line" });
  const run = () => runtime.interact(owner, published, saved, filter);
  assert.equal((await run()).snapshot.mode, "state");
  await assert.rejects(runtime.interact(owner, published, saved, request({
    action: "filter", component_id: "range", value: selection,
  })), { code: "INVALID_INPUT" });
  await assert.rejects(runtime.interact(owner, { ...published, answer: "missing evidence" }, saved, filter), { code: "TASK_NOT_FOUND" });
  await assert.rejects(runtime.interact("account/other", published, saved, filter), { code: "NOT_FOUND" });
  access.version++;
  await assert.rejects(run(), { code: "RESULT_NOT_FOUND" });
  access.version--;
  access.active = false;
  await assert.rejects(run(), { code: "ASSET_ACCESS_REVOKED" });
  access.active = true;
  const original = await readFile(file, "utf8");
  await writeFile(file, original.replace("35.90", "35.91"));
  await assert.rejects(run(), { code: "RESULT_FAILED" });
  await assert.rejects(runtime.interact(owner, published, saved, restyle), { code: "RESULT_FAILED" });
  const next = await runtime.stage(owner, task, view(undefined, "line"), saved);
  assert.equal(next.patch, undefined);
  assert.equal(next.message.createSurface.dataModel!.tables[0].rows[1][1], "35.91");
});

it("accepts Trend state only for a valid saved range and breakdown, then restores and clears it", async t => {
  const { runtime, task, published, request, result_id } = await fixture(t);
  const { saved } = await runtime.stage(owner, task, { version: 1, components: [
    { component: "Trend", id: "root", result_id, fields: ["day", "amount", "online", "extra"], aggregation: "sum",
      groups: [{ label: "渠道", fields: ["online", "extra"] }] },
  ] });
  const select = (value: object) => runtime.interact(owner, published, saved, request({ action: "filter", component_id: "root", value }));
  for (const invalid of [{ start: date }, { ...selection, end: "2026-12-03" }, { ...selection, split: 1 }, { ...selection, focus: 3 }]) {
    await assert.rejects(select(invalid), { code: "INVALID_INPUT" });
  }
  const applied = await select(selection);
  assert.equal(applied.snapshot.mode, "state");
  assert.deepEqual(applied.snapshot.messages, []);
  assert.deepEqual((await runtime.read(owner, published, applied.saved)).view.filters, { root: selection });
  const cleared = await runtime.interact(owner, published, applied.saved, request({ revision: 2, action: "clear", component_id: "root" }));
  // Clearing a range returns the chart and the trusted follow-up to the same default dates.
  assert.deepEqual(cleared.snapshot.view.filters, {
    root: { start: "2026-12-02", end: "2026-12-02", split: 0, focus: 0 },
  });
  assert.deepEqual((await runtime.read(owner, published, cleared.saved)).view, saved.view);
  assert.notDeepEqual(cleared.saved.view, applied.saved.view);
});
