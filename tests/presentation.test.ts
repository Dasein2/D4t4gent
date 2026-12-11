import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import { join } from "node:path";
import { AnalysisWorkspace } from "../src/analysis/workspace.js";
import { SnapshotStore } from "../src/analysis/snapshots.js";
import { DiagramRenderer } from "../src/artifacts/diagram-renderer.js";
import type { SharedAssets } from "../src/db/shared-assets.js";
import { AppError } from "../src/errors.js";
import { DataBindingResolver } from "../src/presentation/bindings.js";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { CreateSurfaceMessageSchema } from "@a2ui/web_core/v1_0";
import { AnalysisService, callerKey } from "../src/agent/service.js";
import { createHttpApp } from "../src/api/http.js";
import { ConnectionConfig } from "../src/db/types.js";
import { parseSpec } from "../src/presentation/spec.js";
import { option } from "../web/presentation/plots.js";
import { cleanup, testConfig, until } from "./support.js";

const dashboard = (result_id: string) => {
  const chart = (id: string, kind: string, fields: string[]) => ({ id, component: "ECharts", kind, fields, result_id });
  return { version: 1, components: [
    { component: "Column", id: "root", children: ["first", "controls", "views"] },
    { component: "Card", id: "first", children: ["title", "metric", "link"] },
    { component: "Text", id: "title", label: "区域销售" },
    { component: "Metric", id: "metric", result_id, field: "amount", row: 0, label: "华东销售额" },
    { component: "EvidenceLink", id: "link", field: "amount", row: 0, result_id },
    { component: "Row", id: "controls", children: ["region", "price", "date"] },
    { component: "Select", id: "region", field: "region", label: "地区", result_id },
    { component: "Slider", id: "price", field: "amount", label: "金额", result_id },
    { component: "DateRange", id: "date", field: "day", label: "日期", result_id },
    { component: "Tabs", id: "views", children: ["main", "charts"] },
    { component: "Grid", id: "main", children: ["combo", "rows"], label: "销售明细" },
    chart("combo", "combo", ["region", "amount", "orders"]),
    { component: "DataTable", id: "rows", fields: ["region", "amount", "orders", "day"], result_id },
    { component: "Grid", id: "charts", children: ["vega", "flow", "sankey", "fall", "box", "bins"], label: "统计图形" },
    { component: "VegaLite", id: "vega", fields: ["region", "amount", "day"], mark: "bar", result_id },
    { component: "Mermaid", id: "flow", fields: ["region", "target"], result_id },
    chart("sankey", "sankey", ["region", "target", "amount"]),
    chart("fall", "waterfall", ["region", "orders", "amount"]),
    chart("box", "boxplot", ["region", "orders", "a", "b", "c", "amount"]),
    chart("bins", "distribution", ["region", "orders"]),
  ] };
};

function addArtifact(result_id: string, artifact_id: string) {
  const spec = dashboard(result_id);
  spec.components[13]!.children?.push("artifact");
  spec.components.push({ component: "Artifact", id: "artifact", result_id, artifact_id } as never);
  return spec;
}

it("rejects untrusted instructions, raw rows, external loaders, invalid topology and unbounded components", () => {
  const good = dashboard("res_abcdefgh");
  assert.equal(parseSpec(good).ids.length, 1);
  for (const patch of [{ html: "<svg/>" }, { url: "https://host" }, { rows: [[999]] }, { formatter: "eval()" },
    { "@path": "/private" }, { __protoUnsafe: {} }, { label: "${call()}" }, { label: "<svg/>" }, { label: "https://attacker" },
    { component: "Image" }, { children: ["root"] }, { children: ["missing"] }, { children: ["main", "main"] }]) {
    const input = structuredClone(good);
    Object.assign(input.components[0]!, patch);
    assert.throws(() => parseSpec(input), { code: "INVALID_INPUT" });
  }
  assert.throws(() => parseSpec({ ...good, components: [...good.components, ...good.components] }));
  for (const c of good.components.filter(c => c.component === "ECharts")) {
    const opts = option(c, [["east", "2", 4, 5, 6, 7]], "#123");
    assert.equal(opts.animation, false);
    if (c.kind === "combo") assert.equal(opts.series[1].yAxisIndex, 1);
    if (c.kind === "boxplot") assert.deepEqual(opts.series[0].data[0], [2,4,5,6,7]);
  }
});

it("stages a real Pi tool call, publishes only after review, rebinds after restart and enforces owner/flag", async () => {
  const app = await testConfig();
  app.analysisWorkspace = app.presentation = true;
  app.budgets.taskTimeoutMs = 20_000;
  app.budgets.queryTimeoutMs = 5_000;
  const owner = callerKey(app.apiToken);
  const db = await PGlite.create();
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
  let step = 0, ref = "", id = "", bad = false, artifactId = "";
  const captures: any[] = [];
  const model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    captures.push(JSON.parse(raw));
    const call = [
      { name: "analysis_plan", args: { kind: "descriptive", delivery: "report", scope_status: "ready", metric: "fixture", definition_basis: "fixture" } },
      { name: "analysis_review", args: { status: "supported", refs: [ref] } },
      { name: "presentation_publish", args: addArtifact(id, artifactId) },
    ][step++];
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: "call_" + captures.length, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: "assistant", content: bad ? "Wrong citation " + id + "#row=1&col=1" : "华东销售额 123.4500 " + ref };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }]) {
      res.write("data: " + JSON.stringify({ id: "fixture", model: "ui-test", choices: [choice] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  let service: AnalysisService | undefined, server: ReturnType<typeof createServer> | undefined;
  try {
    await socket.start();
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const address = model.address();
    assert.ok(address && typeof address !== "string");
    app.model = { provider: "ui-test", modelId: "ui-test", api: "openai-completions", apiKey: "test-fixture",
      thinkingLevel: "off", baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
    const config = ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1", port: Number(socket.getServerConn().split(":").at(-1)),
      database: "postgres", user: "postgres", password: "test", environment: "non_production" });
    service = await AnalysisService.create(app);
    const session = await service.createSession(config, owner);
    const source = await session.db.query("SELECT * FROM (VALUES ('华东',123.4500,2,'2026-12-01','门店',3,4,5),('华南',98.1200,4,'2026-12-02','线上',5,6,7)) AS sales(region,amount,orders,day,target,a,b,c)");
    id = source.id;
    const { artifact } = await service.artifacts.createChart({ sessionId: session.id, spec: {
      type: "bar", title: "销售额", result_id: id, x: { field: "region" }, value: { field: "amount" },
    } });
    artifactId = artifact.id;
    ref = id + "#row=0&col=1";
    const task = session.submit("区域销售与订单分析");
    await until(() => Boolean(task.finished_at), 22_000);
    assert.ok(captures[0].tools.some((t: any) => t.function.name === "presentation_publish"));
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.ok(task.surface_id, JSON.stringify(captures.at(-1)?.messages.slice(-2)));
    assert.equal(task.queries_used, 0);
    assert.equal(service.history.listEvents(task.id).at(-1)?.data.surface_id, task.surface_id);
    assert.doesNotMatch(JSON.stringify(service.history.presentation(task.id, owner)), /123\.4500|private query/);
    step = 0;
    bad = true;
    const failed = session.submit("错误引用");
    await until(() => Boolean(failed.finished_at), 22_000);
    assert.equal(failed.status, "incomplete");
    assert.equal(failed.surface_id, undefined);
    await assert.rejects(service.readPresentation(failed.id, owner));
    await service.shutdown();
    service = await AnalysisService.create(app);
    server = createServer(await createHttpApp(service));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const url = base + "/v1/tasks/" + task.id + "/presentation";
    const auth = { Authorization: "Bearer " + app.apiToken };
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { ...auth, "x-caller-id": "other" } })).status, 404);
    const response = await fetch(url, { headers: auth });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control")!, /no-store/);
    const data: any = await response.json();
    assert.ok(CreateSurfaceMessageSchema.safeParse(data.messages[0]).success);
    assert.equal(data.messages[0].createSurface.dataModel.tables[0].rows[0][0], "123.4500");
    assert.equal(data.messages[0].createSurface.dataModel.artifacts[0].id, artifactId);
    assert.doesNotMatch(JSON.stringify(data), /SELECT|password/);
    await service.artifacts.archive(artifactId, session.id, true);
    assert.equal((await fetch(url, { headers: auth })).status, 200, "Archiving the library entry preserves its evidence");
    await service.artifacts.archive(artifactId, session.id, false);
    await service.shutdown();
    app.presentation = false;
    service = await AnalysisService.create(app);
    await assert.rejects(service.readPresentation(task.id, owner), { code: "FEATURE_UNSUPPORTED" });
    const restored = await service.createSession(config, owner, session.id);
    assert.ok(!restored.effectiveTools.some(t => t.name === "presentation_publish"));
  } finally {
    server?.closeAllConnections();
    server?.close();
    model.closeAllConnections();
    model.close();
    await service?.shutdown();
    await socket.stop().catch(() => undefined);
    await db.close();
    await cleanup(app);
  }
});

it("fails closed on session, shared asset, lineage, data and evidence mismatches", async () => {
  const app = await testConfig();
  const service = await AnalysisService.create(app);
  try {
    const session = "sess_presentationshared", owner = "account/fixture";
    const ref = "shared:fixture";
    let version = 2, active = true;
    const shared = { versionFor() {
      if (!active) throw new AppError("ASSET_ACCESS_REVOKED", "fixture revocation");
      return version;
    } } as SharedAssets;
    service.history.saveSession(owner, { session_id: session, assetRef: ref, status: "closed" });
    const workspace = new AnalysisWorkspace(service.history, service.results, new SnapshotStore(join(app.dataDir, "snapshots")),
      service.artifacts, new DiagramRenderer(join(app.dataDir, "diagrams")), shared);
    const resolver = new DataBindingResolver(workspace, service.results, service.artifacts);
    async function save(sessionId: string, patch = {}, raw: unknown = "123.4500") {
      const writer = await service.results.create({ sessionId, previewRows: 1, sql: "private" });
      writer.setColumns([{ name: "amount", type: "numeric" }]);
      await writer.append([raw]);
      const meta = { ...await writer.finish("none", 1), sourceAsset: { ref, version: 2 }, ...patch };
      await service.results.saveMeta(meta);
      return meta;
    }
    const source = await save(session);
    const foreign = await save("sess_different");
    const stale = await save(session, { sourceAsset: { ref, version: 1 } });
    const partial = await save(session, { truncated: "rows" });
    const synthetic = await save(session, { synthetic: true });
    const derived = await save(session, { lineage: { parent_result_id: stale.id, operation: "local_sql" } });
    const unsafe = await save(session, {}, 9007199254740992);
    const inert = await save(session, {}, '<img src="https://example.invalid/x">');
    function bind(id: string, field = "amount", reviewed = id + "#row=0&col=0", caller = owner) {
      return resolver.resolve(caller, session, { status: "supported", refs: [reviewed], limitations: [] }, [id],
        [{ component: "Metric", id: "root", result_id: id, field, row: 0 }]);
    }
    const data = await bind(source.id);
    assert.deepEqual(data.tables[0]!.rows, [["123.4500"]]);
    assert.equal((await bind(inert.id)).tables[0]!.rows[0]![0], '<img src="https://example.invalid/x">');
    await assert.rejects(bind(source.id, "amount", source.id + "#row=1&col=0"), { code: "INVALID_INPUT" });
    await assert.rejects(bind(source.id, "missing"), { code: "INVALID_INPUT" });
    await assert.rejects(bind(source.id, "amount", source.id + "#row=0&col=0", "account/other"), { code: "NOT_FOUND" });
    for (const result of [foreign, stale, derived]) await assert.rejects(bind(result.id), { code: "RESULT_NOT_FOUND" });
    for (const result of [partial, synthetic, unsafe]) await assert.rejects(bind(result.id), { code: "INVALID_INPUT" });
    version++;
    await assert.rejects(bind(source.id), { code: "RESULT_NOT_FOUND" });
    active = false;
    await assert.rejects(bind(source.id), { code: "ASSET_ACCESS_REVOKED" });
  } finally {
    await service.shutdown();
    await cleanup(app);
  }
});
