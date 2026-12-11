import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService } from "../src/agent/service.js";
import { createHttpApp } from "../src/api/http.js";
import { AnalysisWorkspace } from "../src/analysis/workspace.js";
import { SnapshotStore } from "../src/analysis/snapshots.js";
import { ArtifactService } from "../src/artifacts/service.js";
import { ArtifactStore } from "../src/artifacts/store.js";
import { DiagramRenderer } from "../src/artifacts/diagram-renderer.js";
import { HistoryStore } from "../src/agent/history.js";
import { ConnectionConfig } from "../src/db/types.js";
import type { SharedAssets } from "../src/db/shared-assets.js";
import { ResultStore, type ResultMeta } from "../src/results/store.js";
import { AppError } from "../src/errors.js";
import { cleanup, testConfig } from "./support.js";

async function saved(store: ResultStore, sessionId: string, patch: Partial<ResultMeta> = {}) {
  const writer = await store.create({ sessionId, sql: "private query", previewRows: 3 });
  writer.setColumns([{ name: "total", type: "numeric" }]);
  await writer.append(["98.76543"]);
  const meta = { ...await writer.finish("none", 1), ...patch };
  await store.saveMeta(meta);
  return meta;
}

it("recovers authorized workspace data and structured/source cache hits after a service restart", async () => {
  const app = await testConfig();
  app.analysisWorkspace = true;
  app.model.apiKey = "local-test-fixture";
  app.analysis = { preflight: "off", resultCacheTtlMs: 120_000 };
  const db = await PGlite.create();
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
  const owner = "workspace-owner";
  let service: AnalysisService | undefined;
  let http: ReturnType<typeof createServer> | undefined;
  try {
    await db.exec("CREATE TABLE public.sales (region text, amount numeric(24,4)); INSERT INTO public.sales VALUES ('A',123.4500),('B',66.5500)");
    await socket.start();
    const config = ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1",
      port: Number(socket.getServerConn().split(":").at(-1)), database: "postgres", user: "postgres",
      password: "test-only", environment: "non_production", timezone: "UTC" });
    service = await AnalysisService.create(app);
    const session = await service.createSession(config, owner);
    const sql = "SELECT region, amount FROM public.sales ORDER BY region";
    const source = await session.db.query(sql, { label: "Sales for comparison" });
    const operation = { aggregates: [{ fn: "sum" as const, field: "amount", as: "total" }] };
    const [first, second] = await Promise.all([
      session.db.resultCompute(source.id, operation),
      session.db.resultCompute(source.id, operation),
    ]);
    assert.equal(second.id, first.id);
    assert.equal([first, second].filter(result => result.cached).length, 1);
    assert.deepEqual((await service.results.read(first.id, 0, 1))?.rows, [["190.0000"]]);
    const snapshot = await service.createSnapshot(session.id, owner, source.id, "Quarter data");
    const chart = await service.artifacts.createChart({ sessionId: session.id, spec: {
      type: "bar", title: "Sales", result_id: source.id, x: { field: "region" }, value: { field: "amount" },
    } });
    assert.equal(chart.artifact.source.result_id, source.id);
    service.history.saveTask(owner, { id: "task_interruptedworkspace", session_id: session.id, goal: "private task",
      status: "running", created_at: new Date().toISOString(), turns: 1, queries_used: 0, results: [first.id] });
    await service.shutdown();
    await db.exec("UPDATE public.sales SET amount = 500 WHERE region = 'A'");
    service = await AnalysisService.create(app);
    const page = await service.listWorkspace(session.id, owner, { limit: 1 });
    assert.ok(page.next_cursor);
    const tail = await service.listWorkspace(session.id, owner, { cursor: page.next_cursor });
    assert.equal(tail.entries.length, 1);
    assert.notEqual(tail.entries[0]?.id, page.entries[0]?.id);
    assert.doesNotMatch(JSON.stringify({ page, tail }), /123\.4500|SELECT|preview/);
    await assert.rejects(service.listWorkspace(session.id, owner, { section: "runs", cursor: page.next_cursor }), { code: "INVALID_INPUT" });
    assert.deepEqual(new Set((await service.listWorkspace(session.id, owner, { result_id: first.id })).entries.map(item => item.id)),
      new Set([source.id, first.id]));
    assert.equal((await service.listWorkspace(session.id, owner, { section: "snapshots" })).entries[0]?.id, snapshot.id);
    assert.equal((await service.listWorkspace(session.id, owner, { section: "artifacts" })).entries[0]?.id, chart.artifact.id);
    assert.deepEqual((await service.listWorkspace(session.id, owner, { section: "runs" })).entries.map(item => [item.status, item.error_code]),
      [["incomplete", "SERVICE_RESTARTED"]]);

    http = createServer(await createHttpApp(service));
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
    const url = `${base}/v1/sessions/${session.id}/workspace?section=datasets&limit=1`;
    const response = (caller: string) => fetch(url, { signal: AbortSignal.timeout(5_000),
      headers: { Authorization: `Bearer ${app.apiToken}`, "x-caller-id": caller } });
    assert.equal((await response("other-owner")).status, 404);
    const own = await response(owner);
    assert.equal(own.status, 200);
    assert.equal((await own.json() as { entries: unknown[] }).entries.length, 1);

    const computed = await service.computeResult(source.id, owner, operation);
    assert.equal(computed.id, first.id);
    assert.equal(computed.cached, true);
    const transformed = await service.transformResult(source.id, owner, "SELECT COUNT(*) AS n FROM data");
    assert.deepEqual((await service.results.read(transformed.id, 0, 1))?.rows, [["2"]]);
    const reopened = await service.createSession(config, owner, session.id);
    const reused = await reopened.db.query(sql, { reuse: true });
    assert.equal(reused.id, source.id);
    assert.equal(reused.cached, true);
    assert.equal(reopened.db.snapshot().queries.used, 0);
    assert.ok(source.reuseKey);
    assert.equal(await service.results.findReusable(session.id, source.reuseKey, 1), undefined);
    const fresh = await reopened.db.query(sql);
    assert.notEqual(fresh.id, source.id);
    assert.match(String(fresh.preview[0]?.[1]), /^500(?:\.0+)?$/);
    const partial = await reopened.db.query(sql, { reuse: true, maxRows: 1 });
    assert.equal(partial.truncated, "rows");
    assert.notEqual((await reopened.db.query(sql, { reuse: true, maxRows: 1 })).id, partial.id);
    await service.deleteSession(session.id, owner);
    await assert.rejects(service.listWorkspace(session.id, owner, {}), { code: "NOT_FOUND" });
    assert.equal(await service.results.get(first.id), undefined);
  } finally {
    http?.closeAllConnections();
    if (http?.listening) await new Promise<void>(resolve => http!.close(() => resolve()));
    await service?.shutdown();
    await socket.stop().catch(() => undefined);
    await db.close();
    await cleanup(app);
  }
});

it("rechecks shared asset version, ownership and each lineage parent when listing workspace objects", async () => {
  const app = await testConfig();
  const results = new ResultStore(join(app.dataDir, "results"));
  const history = new HistoryStore(join(app.dataDir, "history"));
  const snapshots = new SnapshotStore(join(app.dataDir, "snapshots"));
  const artifacts = new ArtifactService(new ArtifactStore(join(app.dataDir, "artifacts")), results, app.budgets, 20);
  const diagrams = new DiagramRenderer(join(app.dataDir, "artifacts", "diagrams"));
  const ref = "shared:fixture";
  const sessionId = "sess_workspace";
  let version = 2, active = true;
  const shared = { versionFor(owner: string, id: string) {
    assert.equal(owner, "account/owner");
    assert.equal(id, "fixture");
    if (!active) throw new AppError("ASSET_ACCESS_REVOKED", "fixture revocation");
    return version;
  } } as SharedAssets;
  try {
    history.saveSession("account/owner", { session_id: sessionId, assetRef: ref, status: "closed" });
    const root = await saved(results, sessionId, { sourceAsset: { ref, version: 2 } });
    const stale = await saved(results, sessionId, { sourceAsset: { ref, version: 1 } });
    const foreign = await saved(results, "sess_other");
    await saved(results, sessionId);
    await saved(results, sessionId, { lineage: { parent_result_id: foreign.id, operation: "local_sql" } });
    const child = await saved(results, sessionId, { lineage: { parent_result_id: root.id, operation: "local_sql" } });
    const mixed = await saved(results, sessionId, { lineage_v2: {
      version: 2, execution_id: "run_fixt", operation: "python",
      parents: [{ result_id: root.id, version: root.id, alias: "new" }, { result_id: stale.id, version: stale.id, alias: "old" }],
    } });
    await snapshots.create(sessionId, stale.id, "Original asset");
    const workspace = new AnalysisWorkspace(history, results, snapshots, artifacts, diagrams, shared);
    assert.deepEqual(new Set((await workspace.list(sessionId, "account/owner", {})).entries.map(x => x.id)), new Set([root.id, child.id]));
    assert.deepEqual((await workspace.list(sessionId, "account/owner", { section: "snapshots" })).entries, []);
    await assert.rejects(workspace.authorize(sessionId, "account/owner", mixed.id), { code: "RESULT_NOT_FOUND" });
    await assert.rejects(workspace.list(sessionId, "account/other", {}), { code: "NOT_FOUND" });
    version = 3;
    assert.deepEqual((await workspace.list(sessionId, "account/owner", {})).entries, []);
    active = false;
    await assert.rejects(workspace.list(sessionId, "account/owner", {}), { code: "ASSET_ACCESS_REVOKED" });
  } finally {
    await cleanup(app);
  }
});

it("recovers unfinished writes and preserves published datasets", async () => {
  const app = await testConfig();
  try {
    const root = join(app.dataDir, "results");
    const store = new ResultStore(root);
    const snaps = new SnapshotStore(join(app.dataDir, "snapshots"));
    const ready = await saved(store, "sess_workspace");
    const orphan = join(root, "res_" + "a".repeat(20) + ".ndjson");
    await writeFile(orphan, "[]\n");
    await snaps.create("sess_workspace", ready.id, "Keep");
    const pending = join(app.dataDir, "snapshots", "sess_workspace.json.12345678-1234-1234-1234-123456789abc.tmp");
    await mkdir(join(app.dataDir, "snapshots"), { recursive: true });
    await writeFile(pending, "partial");
    await Promise.all([store.recoverLegacyWrites(Date.now() + 1_000), snaps.recover()]);
    await assert.rejects(readFile(orphan), { code: "ENOENT" });
    await assert.rejects(readFile(pending), { code: "ENOENT" });
    assert.ok(await store.get(ready.id));
    assert.equal((await snaps.list("sess_workspace")).length, 1);
  } finally {
    await cleanup(app);
  }
});
