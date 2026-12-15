import assert from "node:assert/strict";
import { createServer } from "node:http";
import { it } from "node:test";
import { AnalysisService, callerKey } from "../src/agent/service.js";
import type { TaskRecord } from "../src/agent/runtime.js";
import { createHttpApp } from "../src/api/http.js";
import type { DiagramArtifact, DiagramRequest } from "../src/artifacts/diagram-types.js";
import { AppError } from "../src/errors.js";
import { cleanup, testConfig } from "./support.js";

it("checks shared versions on report creation, listing, metadata and downloads while preserving private history", async () => {
  const app = await testConfig();
  const service = await AnalysisService.create(app);
  const owner = callerKey("test-token", "alice");
  const session = "sess_shared_diagrams", personal = "sess_private_diagrams", ref = "shared:fixture";
  let version = 2, active = true;
  // Only substitute the account grant. Keep the HTTP owner, history, result store and renderer real.
  Object.defineProperty(service, "sharedAssets", { value: { versionFor(account: string, id: string) {
    assert.equal(account, owner);
    assert.equal(id, "fixture");
    if (!active) throw new AppError("ASSET_ACCESS_REVOKED", "fixture revocation");
    return version;
  } } });
  const server = createServer(await createHttpApp(service));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/sessions/`;
  const get = (suffix = "", id = session) => fetch(base + id + "/diagrams" + suffix,
    { headers: { authorization: "Bearer test-token", "x-caller-id": "alice" } });
  const list = async () => {
    const response = await get();
    assert.equal(response.status, 200);
    return (await response.json() as { diagrams: DiagramArtifact[] }).diagrams.map(item => item.id).sort();
  };
  const check = async (artifact: DiagramArtifact, status: number) => {
    for (const path of ["", "/html", "/source"]) {
      const response = await get("/" + artifact.id + path, artifact.session_id);
      assert.equal(response.status, status, artifact.kind + path);
      await response.arrayBuffer();
    }
  };
  try {
    service.history.saveSession(owner, { session_id: session, assetRef: ref, status: "closed" });
    service.history.saveSession(owner, { session_id: personal, status: "closed" });
    const taskId = "task_sharedreport";
    const writer = await service.results.create({ sessionId: session, taskId, sql: "SELECT 1 AS n", previewRows: 1 });
    writer.setColumns([{ name: "n", type: "bigint" }]);
    await writer.append(["1"]);
    const result = await writer.finish("none", 1);
    result.sourceAsset = { ref, version };
    await service.results.saveMeta(result);
    const at = "2026-11-11T00:00:00.000Z";
    const task: TaskRecord = { id: taskId, session_id: session, status: "succeeded", goal: "统计数量", answer: "已完成统计。",
      created_at: at, started_at: at, finished_at: at, turns: 1, queries_used: 1, results: [result.id] };
    service.history.saveTask(owner, task);
    const target = { type: "task", id: taskId } as const;
    const requests: DiagramRequest[] = [
      { kind: "metric", target }, { kind: "lineage", target }, { kind: "timing", task_id: taskId },
      { kind: "brief", task_id: taskId }, { kind: "lineage", target: { type: "result", id: result.id } },
    ];
    const entitled: DiagramArtifact[] = [];
    for (const request of requests) {
      const artifact = await service.createDiagram(session, owner, request);
      assert.equal(artifact.asset_version, version, JSON.stringify(request));
      entitled.push(artifact);
    }

    // Reproduce a pre-version artifact without editing the session or saved metadata.
    const legacy = (sessionId: string) => service.diagrams.create({ sessionId, events: () => [],
      task: () => ({ ...task, session_id: sessionId, results: [] }) }, { kind: "metric", target });
    const oldShared = await legacy(session), oldPrivate = await legacy(personal);
    assert.equal(oldShared.asset_version, undefined);
    assert.deepEqual(await list(), entitled.map(item => item.id).sort());
    await check(oldShared, 409);
    await check(entitled[0]!, 200);

    version++;
    assert.deepEqual(await list(), []);
    await check(entitled[0]!, 409);
    for (const request of [...requests, { kind: "metric", target: { type: "result", id: result.id } } as const]) {
      await assert.rejects(service.createDiagram(session, owner, request), { code: "RESULT_NOT_FOUND" });
    }

    // A stale source beyond the ten displayed results must still block a new brief.
    const current: string[] = [];
    for (let i = 0; i < 10; i++) {
      const row = await service.results.create({ sessionId: session, taskId, sql: "SELECT 1 AS n", previewRows: 1 });
      row.setColumns(result.columns);
      await row.append(["1"]);
      const meta = await row.finish("none", 1);
      await service.results.saveMeta({ ...meta, sourceAsset: { ref, version } });
      current.push(meta.id);
    }
    service.history.saveTask(owner, { ...task, results: [...current, result.id] });
    await assert.rejects(service.createDiagram(session, owner, { kind: "brief", task_id: taskId }), { code: "RESULT_NOT_FOUND" });
    active = false;
    assert.equal((await get()).status, 403);
    await check(entitled[0]!, 403);
    await assert.rejects(service.createDiagram(session, owner, requests[0]!), { code: "ASSET_ACCESS_REVOKED" });
    await check(oldPrivate, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await service.shutdown();
    await cleanup(app);
  }
});
