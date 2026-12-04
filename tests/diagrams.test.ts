import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import { AnalysisService, callerKey } from "../src/agent/service.js";
import type { TaskRecord } from "../src/agent/runtime.js";
import { createHttpApp } from "../src/api/http.js";
import type { DbSession } from "../src/db/session.js";
import type { ObjectDescription } from "../src/db/types.js";
import { cleanup, testConfig } from "./support.js";

const session = "sess_diagram_fixture";
const taskId = "task_diagramfixture";
const testTime = "2026-11-25T01:00:00.000Z";
const nextTime = "2026-11-25T01:00:01.000Z";
const table = (name: string, foreignKeys: ObjectDescription["foreignKeys"] = []): ObjectDescription => ({
  object: { schema: "public", name, kind: "table" },
  primaryKey: ["id"], indexes: [], foreignKeys,
  columns: [{ name: "id", type: "bigint", nullable: false, ordinal: 1 }],
});

it("renders five Archify views from authorized evidence and preserves their sandbox and ownership", { timeout: 65_000 }, async () => {
  const app = await testConfig();
  const service = await AnalysisService.create(app);
  const server = createServer(await createHttpApp(service));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const url = `/v1/sessions/${session}/diagrams`;
  const headers = (caller = "alice") => ({ authorization: "Bearer test-token", "x-caller-id": caller, "content-type": "application/json" });
  try {
    // Use the same owner ID construction as the legacy HTTP adapter.
    const ownerKey = callerKey("test-token", "alice");
    service.history.saveSession(ownerKey, { session_id: session, status: "closed" });
    const sql = "SELECT region AS area, COUNT(*) AS orders\nFROM sales.orders\nWHERE paid_at >= '2026-11-01'\nGROUP BY region";
    const writer = await service.results.create({ sessionId: session, taskId, sql, previewRows: 5 });
    writer.setColumns([{ name: "area", type: "text" }, { name: "orders", type: "bigint" }]);
    await writer.append(["东区", "6"]);
    const result = await writer.finish("none", 1);
    const { artifact: chart } = await service.artifacts.createChart({ sessionId: session, taskId,
      spec: { type: "bar", title: "区域订单", result_id: result.id, x: { field: "area" }, value: { field: "orders" } } });
    const ref = result.id + "#row=0&col=1";
    const task: TaskRecord = {
      id: taskId, session_id: session, goal: "看东区订单", status: "succeeded", created_at: testTime, started_at: testTime,
      finished_at: nextTime, turns: 2, queries_used: 1, results: [result.id], artifacts: [chart.id],
      answer: `东区共有 6 笔订单。 ${ref}\n\n-20% 是减少百分比。按支付时间统计。`,
      analysis_plan: { kind: "lookup", delivery: "answer", scope_status: "ready", metric: "订单数",
        definition_basis: "支付成功", window: "本周", answered_at_lock: 0 },
      analysis_review: { status: "supported", refs: [ref], limitations: [] },
    };
    service.history.saveTask(ownerKey, task);
    service.history.appendEvent({ id: "1", seq: 1, task_id: taskId, type: "tool_started", at: testTime,
      data: { call_id: "q1", tool: "query_execute", args: { sql, label: "按地区统计已支付订单", token: "unused-argument" } } });
    service.history.appendEvent({ id: "2", seq: 2, task_id: taskId, type: "source_request", at: testTime,
      data: { id: 1, kind: "source_select", phase: "started" } });
    service.history.appendEvent({ id: "3", seq: 3, task_id: taskId, type: "source_request", at: nextTime,
      data: { id: 1, kind: "source_select", phase: "finished", duration_ms: 250, code: "QUERY_TIMEOUT" } });
    service.history.appendEvent({ id: "4", seq: 4, task_id: taskId, type: "tool_finished", at: nextTime,
      data: { call_id: "q1", duration_ms: 800, details: { result_id: result.id, row_count: 1 } } });
    const tables = new Map([["orders", table("orders", [
      { name: "fk", columns: ["id"], references: "public.detail", referencedColumns: ["id"] },
      { name: "hidden", columns: ["id"], references: "private.unseen", referencedColumns: ["id"] },
    ])], ["detail", table("detail")]]);
    const db = { engineProfile: { foreignKeys: true }, catalogScopeNames: () => ["public"],
      describeMany: async (objects: Array<{ schema: string; name: string }>) => objects.map(item => tables.has(item.name)
        ? { ...item, description: tables.get(item.name) } : { ...item, error: "missing" }),
    } as unknown as DbSession;
    const erdRequest = { kind: "erd", objects: [{ schema: "public", name: "orders" }], neighbors: 1 } as const;
    const erd = await service.diagrams.create({ sessionId: session, db, task: () => task, events: () => [] },
      { ...erdRequest, objects: [...erdRequest.objects] });
    const erdSource = await service.diagrams.renderer.read(session, erd.id, "source");
    assert.match(erdSource.body, /detail/);
    assert.doesNotMatch(erdSource.body, /private|unseen/);

    async function generate(request: object) {
      const response = await fetch(base + url, { method: "POST", headers: headers(), body: JSON.stringify(request) });
      const body = await response.json();
      assert.equal(response.status, 201, `${JSON.stringify(request)} → ${JSON.stringify(body)}`);
      return body.artifact;
    }
    const target = { type: "task", id: taskId };
    const renders = await Promise.allSettled([
      generate({ kind: "lineage", target }), generate({ kind: "lineage", target }), generate({ kind: "metric", target }),
      generate({ kind: "timing", task_id: taskId }), generate({ kind: "brief", task_id: taskId }),
    ]);
    assert.deepEqual(renders.flatMap(item => item.status === "rejected" ? [String(item.reason)] : []), []);
    const [lineage, repeated, metric, timing, brief] = renders.map(item => item.status === "fulfilled" && item.value);
    assert.equal(lineage.id, repeated.id);
    assert.deepEqual(lineage.links.map((link: { type: string }) => link.type), ["ref", "result", "chart"]);
    assert.equal(metric.kind, "metric");
    assert.equal(timing.kind, "timing");
    const response = await fetch(base + url + `/${brief.id}/html`, { headers: headers() });
    assert.match(response.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
    assert.equal(response.headers.get("content-encoding"), "gzip");
    assert.match(response.headers.get("content-disposition") ?? "", /attachment/);
    const html = await response.text();
    assert.match(html, /东区共有 6 笔订单/);
    assert.match(html, /-20% 是减少百分比/);
    assert.doesNotMatch(html, /#row=0&col=1/);
    assert.match(html, /data:image\/svg\+xml;base64,/);
    assert.match(html, /http-equiv="Content-Security-Policy"/);
    assert.match(html, /<title>分析简报<\/title>/);
    assert.doesNotMatch(html, /<div class="colophon|<link rel="icon"/);
    assert.match(html, /id="archify-software-notices"/);
    for (const diagram of [erd, lineage, metric, timing]) {
      const native = await service.diagrams.renderer.read(session, diagram.id, "html");
      assert.doesNotMatch(native.body, /<(?:a class="diagram-guide-credit|footer class="page-feedback)/);
    }

    const readDetails = async (id: string) => {
      const { body } = await service.diagrams.renderer.read(session, id, "html");
      const data = body.match(/<script id="archify-explanations-data" type="application\/json">(.*?)<\/script>/)?.[1];
      assert.ok(data);
      return Object.values(JSON.parse(data) as Record<string, string>).join("\n");
    };
    const lineageDetails = await readDetails(lineage.id);
    assert.ok(lineageDetails.includes(sql));
    assert.match(lineageDetails, /输出字段：area \(text\)/);
    assert.match(lineageDetails, /X 轴：area/);
    assert.match(lineageDetails, /数值：orders/);
    const timingDetails = await readDetails(timing.id);
    assert.match(timingDetails, /工具：query_execute/);
    assert.match(timingDetails, /记录耗时：800 ms/);
    assert.match(timingDetails, /状态：失败 · QUERY_TIMEOUT/);
    assert.ok(timingDetails.includes(sql));
    assert.ok(timingDetails.includes(result.id));
    assert.doesNotMatch(timingDetails, /unused-argument/);

    const directory = join(app.dataDir, "artifacts", "diagrams", createHash("sha256").update(session).digest("hex"), brief.id);
    const savedHtml = join(directory, "diagram.html");
    const legacy = html.replace("</footer>", '<div class="colophon colophon-has-feedback">Archify Star</div></footer>');
    await writeFile(savedHtml, legacy);
    await rename(join(directory, "diagram.reader.html.gz"), join(directory, "diagram.html.gz"));
    for (const encoding of ["gzip", "identity"]) {
      const response = await fetch(base + url + `/${brief.id}/html`, { headers: { ...headers(), "accept-encoding": encoding } });
      assert.equal(response.headers.get("content-encoding"), encoding === "gzip" ? "gzip" : null);
      assert.equal(await response.text(), html);
    }
    assert.equal(await readFile(savedHtml, "utf8"), legacy);
    assert.equal((await fetch(base + url + `/${brief.id}/html`, { headers: headers("bob") })).status, 404);
    assert.equal((await fetch(base + url + `/${brief.id}/html`)).status, 401);
    const listed = await (await fetch(base + url, { headers: headers() })).json();
    assert.equal(listed.diagrams.length, 5);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await service.shutdown();
    await cleanup(app);
  }
});
