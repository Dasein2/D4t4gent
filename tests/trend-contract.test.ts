import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import { AnalysisService, callerKey } from "../src/agent/service.js";
import { viewSelection } from "../src/agent/task-context.js";
import { resultTrendEligible } from "../src/analysis/workspace.js";
import { createHttpApp } from "../src/api/http.js";
import type { SharedAssets } from "../src/db/shared-assets.js";
import type { ResultMeta } from "../src/results/store.js";
import { cleanup, testConfig, until } from "./support.js";
import { harness, plan } from "./support-phase6.js";

it("publishes reviewed daily totals, validates a range and focus over HTTP, and restores the same selection after restart", async () => {
  const sql = `SELECT day::text AS day, sum(amount) AS amount,
    sum(CASE WHEN target = '门店' THEN amount ELSE 0 END) AS shop,
    sum(CASE WHEN target = '线上' THEN amount ELSE 0 END) AS online,
    sum(CASE WHEN region = '华东' THEN amount ELSE 0 END) AS east,
    sum(CASE WHEN region = '华南' THEN amount ELSE 0 END) AS south
    FROM sales GROUP BY day ORDER BY day`;
  const groups = [{ label: "渠道", fields: ["shop", "online"] }, { label: "区域", fields: ["east", "south"] }];
  const h = await harness((turn, ids) => {
    if (turn === 0) return plan;
    if (turn === 1) return { name: "query_execute", args: { sql } };
    const result_id = ids[0]!;
    if (turn === 2) return { name: "analysis_review", args: { status: "supported", refs: [result_id + "#row=1&col=1"] } };
    if (turn === 3) return { name: "presentation_publish", args: { dashboard: {
      result_id, title: "每日销售额", dimension: "day", measure: "amount", rows: [1, 0],
      trend: { aggregation: "sum", groups, unit: "元" },
    } } };
    return { content: "[[dashboard]]" };
  });
  try {
    const { task, events } = await h.run("每天销售额如何变化？按渠道和区域查看贡献。");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.ok(task.surface_id, task.answer);
    assert.deepEqual(events.filter(e => e.type === "tool_started").map(e => e.data.tool),
      ["analysis_plan", "query_execute", "analysis_review", "presentation_publish"]);
    const result_id = h.ids[0]!;
    const refs = [1, 0].flatMap(row => [0, 1].map(col => result_id + "#row=" + row + "&col=" + col));
    assert.deepEqual(task.analysis_review?.refs, refs);
    assert.ok(task.answer?.includes("2026-12-02（" + refs[0] + "） 98.1200（" + refs[1] + "）"));
    const url = () => h.base + "/v1/tasks/" + task.id;
    const read = async () => {
      const response = await fetch(url() + "/presentation", { headers: h.auth });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control")!, /no-store/);
      return await response.json() as any;
    };
    const before = await read();
    assert.equal(before.status, "published");
    assert.equal(before.revision, 1);
    assert.deepEqual(before.view.filters.root, { start: "2026-12-02", end: "2026-12-02", split: 0, focus: 0 });
    const model = before.messages[0].createSurface.dataModel;
    assert.equal(model.nodes[0].component, "Trend");
    assert.deepEqual(model.nodes[0].groups, groups);
    assert.deepEqual(model.tables[0].fields, ["day", "amount", "shop", "online", "east", "south"]);
    assert.equal(model.tables[0].rows[1][5], "98.1200");
    assert.deepEqual(Object.keys(model).sort(), ["artifacts", "nodes", "tables"]);

    const calls = h.declarations.length, queries = h.session.db.snapshot().queries.used;
    const chosen = { start: "2026-12-01", end: "2026-12-02", split: 1, focus: 2 };
    const post = (value: object, key: string) => fetch(url() + "/interaction", {
      method: "POST", headers: { ...h.auth, "content-type": "application/json" },
      body: JSON.stringify({ surface_id: task.surface_id, revision: before.revision, idempotency_key: key,
        action: "filter", component_id: "root", value }),
    });
    const invalid = await post({ ...chosen, focus: 3 }, "invalid-focus");
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json() as any).error.code, "INVALID_INPUT");
    const applied = await post(chosen, "selected-area");
    assert.equal(applied.status, 200);
    const reply: any = await applied.json();
    assert.equal(reply.mode, "state");
    assert.equal(reply.revision, 2);
    assert.deepEqual(reply.messages, []);
    assert.deepEqual(reply.view.filters, { root: chosen });
    assert.deepEqual(reply.review.refs, refs);
    const replay = await post(chosen, "selected-area");
    assert.deepEqual(await replay.json(), { ...reply, replayed: true });
    const original = await h.service.results.get(result_id);
    assert.ok(original);
    await h.service.results.saveMeta({ ...original, truncated: "rows" });
    const stale = await post(chosen, "selected-area");
    assert.equal(stale.status, 400, "replaying a request must still check the current evidence");
    assert.equal((await stale.json() as any).error.code, "INVALID_INPUT");
    await h.service.results.saveMeta(original);
    assert.equal(h.declarations.length, calls);
    assert.equal(h.session.db.snapshot().queries.used, queries);
    await h.restart();
    const restored = await read();
    assert.equal(restored.revision, 2);
    assert.deepEqual(restored.messages, before.messages);
    assert.deepEqual(restored.view, reply.view);
    const saved = h.service.history.presentation(task.id, h.owner)!;
    assert.doesNotMatch(JSON.stringify(saved), /98\.1200|123\.4500|SELECT/);
    const [filter] = viewSelection(saved, task.goal).filters;
    assert.equal(filter?.field, "day");
    assert.deepEqual(filter?.value, { start: chosen.start, end: chosen.end });
    assert.match(filter!.label, /区域.*south/);
    assert.deepEqual(filter?.trend, {
      measure: "amount", aggregation: "sum", unit: "元", breakdown: "区域", selected_field: "south",
    });
    await assert.rejects(h.service.readPresentation(task.id, h.owner + "-other"));
  } finally { await h.close(); }
});

it("keeps a saved trend bound to its restricted connection when resuming a session", async t => {
  const sql = "SELECT day::text AS day, sum(amount) AS income FROM public.sales GROUP BY day ORDER BY day";
  let resultId = "";
  const h = await harness(turn => {
    if (turn === 0) return plan;
    if (turn === 1) return { name: "query_execute", args: { sql } };
    if (turn === 2) return { name: "presentation_publish", args: { dashboard: {
      result_id: resultId, title: "每日收入", dimension: "day", measure: "income", rows: [1],
      trend: { aggregation: "sum", groups: [] },
    } } };
    return { content: "[[dashboard]]" };
  });
  t.after(() => h.close());
  const profile = "销售分析";
  const connection = { ...h.config, analysisScopes: ["public"], productionScopes: ["public"], color: "blue" };
  const send = (path: string, body: object, method = "POST") => fetch(h.base + path, {
    method, headers: { ...h.auth, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const saved = await send("/v1/connections/profiles/" + encodeURIComponent(profile), { connection, rememberSecret: false }, "PUT");
  assert.equal(saved.status, 200);
  const request = { profile, draft: { ...connection, password: "" }, credentials: { password: h.config.password } };
  const created = await send("/v1/sessions", request);
  assert.equal(created.status, 201);
  const { session: { session_id: id } } = await created.json() as { session: { session_id: string } };
  const session = h.service.getSession(id, h.owner);
  assert.deepEqual(session.db.scopesView, ["public"]);
  await assert.rejects(session.db.query("SELECT * FROM sales"), { code: "SQL_SCOPE_VIOLATION" });
  const task = session.submit("查看每日收入趋势");
  session.watch(task.id, event => {
    if (event.type === "dataset_ready") resultId = String(event.data.result_id);
  });
  await until(() => Boolean(task.finished_at), 22_000);
  assert.equal(task.status, "succeeded", JSON.stringify(task.error));
  assert.ok(task.surface_id);
  const result = await fetch(h.base + "/v1/results/" + resultId, { headers: h.auth });
  assert.equal((await result.json() as { trend_eligible: boolean }).trend_eligible, true);
  const value = { start: "2026-12-01", end: "2026-12-01", split: 0, focus: 0 };
  const changed = await h.service.interactPresentation(task.id, h.owner, {
    surface_id: task.surface_id, revision: 1, idempotency_key: "scoped-trend", component_id: "root", action: "filter", value,
  });
  await h.service.closeSession(id, h.owner);
  const path = "/v1/sessions/" + id + "/reconnect";
  const mismatch = await send(path, { connection: h.config });
  assert.equal((await mismatch.json() as { error: { code: string } }).error.code, "INVALID_INPUT");
  const resumed = await send(path, request);
  assert.equal(resumed.status, 200);
  const restored = await h.service.readPresentation(task.id, h.owner);
  assert.equal(restored.revision, changed.revision);
  assert.deepEqual(restored.view.filters.root, value);
  assert.deepEqual(restored.review.refs, [resultId + "#row=1&col=0", resultId + "#row=1&col=1"]);
});

it("checks trend eligibility through every parent without scanning the catalog or changing legacy page access", async t => {
  const app = await testConfig();
  const service = await AnalysisService.create(app);
  const server = createServer(await createHttpApp(service));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await service.shutdown();
    await cleanup(app);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sessionId = "sess_resulttrend";
  const owner = callerKey(app.apiToken);
  service.history.saveSession(owner, { session_id: sessionId, status: "closed" });
  const get = (id: string, headers = {}) => fetch("http://127.0.0.1:" + address.port + "/v1/results/" + id + "?limit=1&columns=amount",
    { headers: { Authorization: "Bearer " + app.apiToken, ...headers } });
  const verify = async (meta: ResultMeta, expected: boolean) => {
    const response = await get(meta.id);
    assert.equal(response.status, 200);
    const page: any = await response.json();
    assert.deepEqual(page.rows, [["31.20"]]);
    assert.equal(page.nextOffset, 1);
    assert.equal(page.trend_eligible, expected);
  };
  const save = async (patch: Partial<ResultMeta> = {}) => {
    const writer = await service.results.create({ sessionId, previewRows: 1, sql: "fixture" });
    writer.setColumns([{ name: "day", type: "text" }, { name: "amount", type: "numeric" }]);
    await writer.append(["2026-12-01", "31.20"]);
    await writer.append(["2026-12-02", "35.90"]);
    const meta = { ...await writer.finish("none", 1), ...patch };
    await service.results.saveMeta(meta);
    return meta;
  };
  const a = await save(), b = await save();
  const combined = await save({ lineage_v2: { version: 2, operation: "python", execution_id: "run_" + "a".repeat(22),
    parents: [a, b].map(({ id }, i) => ({ alias: "data" + i, result_id: id, version: "b".repeat(64) })) } });
  const derived = await save({ lineage: { operation: "local_sql", parent_result_id: combined.id } });
  const list = t.mock.method(service.results, "listBySession");
  await verify(a, true);
  await verify(derived, true);
  const other = await get(derived.id, { "x-caller-id": "other" });
  assert.equal(other.status, 404);
  await other.text();
  for (const patch of [
    { truncated: "rows" as const }, { synthetic: true as const }, { error: "failed" }, { sessionId: "sess_other" },
    { lineage: { operation: "local_sql", parent_result_id: "res_unknown123" } },
    { lineage: { operation: "local_sql", parent_result_id: derived.id } },
    { sourceAsset: { ref: "shared:fixture", version: 1 } },
  ]) {
    await service.results.saveMeta({ ...b, ...patch });
    await verify(derived, false);
  }
  await service.results.saveMeta(b);
  await verify(derived, true);
  await service.results.saveMeta({ ...derived, synthetic: true });
  await verify(derived, false);
  await service.results.saveMeta({ ...derived, truncated: "bytes" });
  await verify(derived, false);
  service.history.saveSession(owner, { session_id: sessionId, assetRef: "shared:fixture", status: "closed" });
  await verify(a, false);
  const sourceAsset = { ref: "shared:fixture", version: 1 };
  await service.results.saveMeta({ ...a, sourceAsset });
  await service.results.saveMeta({ ...b, sourceAsset });
  await service.results.saveMeta(derived);
  const sharedCheck = (versionFor: () => number) => resultTrendEligible({
    history: service.history, results: service.results, sharedAssets: { versionFor } as unknown as SharedAssets,
  }, owner, derived);
  assert.equal(await sharedCheck(() => 1), true);
  assert.equal(await sharedCheck(() => 2), false);
  let version = 1;
  assert.equal(await sharedCheck(() => version++), false, "a version change during lineage resolution must invalidate the action");
  assert.equal(list.mock.callCount(), 0);
});
