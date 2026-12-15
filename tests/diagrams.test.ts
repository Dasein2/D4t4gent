import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import type { TaskEvent } from "../src/agent/events.js";
import { AnalysisService, callerKey } from "../src/agent/service.js";
import type { TaskRecord } from "../src/agent/runtime.js";
import { createHttpApp } from "../src/api/http.js";
import type { DiagramArtifact, DiagramRequest } from "../src/artifacts/diagram-types.js";
import { cellRef } from "../src/artifacts/refs.js";
import type { TaskReport } from "../src/artifacts/task-report.js";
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

it("renders task reports and Archify diagrams for authorized history", { timeout: 65_000 }, async t => {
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
    const amount = "12345678901234567890.123456789000";
    const sql = "SELECT region AS area, COUNT(*) AS orders, SUM(amount) AS paid\nFROM sales.orders\nWHERE paid_at >= '2026-11-01'\nGROUP BY region";
    const writer = await service.results.create({ sessionId: session, taskId, sql, previewRows: 5 });
    writer.setColumns([{ name: "area", type: "text" }, { name: "orders", type: "bigint" }, { name: "paid", type: "decimal" }]);
    await writer.append(["东区", "6", amount]);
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
    function log(id: string) {
      let seq = 0;
      return (ms: number, type: TaskEvent["type"], data: TaskEvent["data"]) => {
        const at = new Date(Date.parse(testTime) + ms).toISOString();
        service.history.appendEvent({ id: `${id}:${++seq}`, seq, task_id: id, at, type, data });
      };
    }
    const event = log(taskId);
    event(0, "turn_started", { turn: 1, model: "test-model", thinking_level: "xhigh" });
    event(30, "reasoning_delta", { text: "private-reasoning" });
    event(100, "model_response", { turn: 1, has_tools: true, input_tokens: 500, output_tokens: 60 });
    event(100, "tool_started", { call_id: "q1", tool: "query_execute",
      args: { sql: sql + " /* private-query */", label: "按地区统计已支付订单", token: "unused-argument" } });
    event(200, "source_request", { id: 1, kind: "source_select", phase: "started" });
    event(210, "source_request", { id: 2, kind: "control", phase: "started" });
    event(215, "source_request", { id: 2, kind: "control", phase: "finished", duration_ms: 5 });
    event(450, "source_request", { id: 1, kind: "source_select", phase: "finished", duration_ms: 250, code: "QUERY_TIMEOUT" });
    event(900, "tool_finished", { call_id: "q1", duration_ms: 800,
      details: { result_id: result.id, row_count: 1, preview: [["private-preview"]] } });
    event(900, "usage", {});
    event(900, "turn_started", { turn: 2 });
    event(1000, "model_response", { turn: 2, stop_reason: "stop" });
    event(1000, "usage", {});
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

    async function generate(request: object): Promise<DiagramArtifact> {
      const response = await fetch(base + url, { method: "POST", headers: headers(), body: JSON.stringify(request) });
      const body = await response.json() as { artifact: DiagramArtifact };
      assert.equal(response.status, 201, JSON.stringify(body));
      return body.artifact;
    }
    async function readReport(artifact: DiagramArtifact) {
      const page = base + url + "/" + artifact.id;
      const response = await fetch(page + "/html", { headers: headers() });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
      assert.equal(response.headers.get("content-encoding"), "gzip");
      assert.match(response.headers.get("content-disposition") ?? "", /attachment/);
      const html = await response.text();
      assert.match(html, /http-equiv="Content-Security-Policy"/);
      assert.ok(html.includes('data-report="' + artifact.kind + '"'));
      assert.doesNotMatch(html, /<div class="colophon|<link rel="icon"|<a class="diagram-guide-credit|<footer class="page-feedback/);

      const download = await fetch(page + "/source", { headers: headers() });
      assert.equal(download.status, 200);
      assert.match(download.headers.get("content-disposition") ?? "", artifact.kind === "brief" ? /\.bundle\.json/ : /\.json/);
      const source = await download.text();
      assert.doesNotMatch(source + html + JSON.stringify(artifact), /private-reasoning|private-preview|private-query|unused-argument/);
      const bundle = JSON.parse(source);
      const data: TaskReport = artifact.kind === "brief" ? bundle.report : bundle;
      assert.equal(data.schema_version, 2);
      assert.equal(data.view, artifact.kind);
      return { html, data, figures: bundle.figures };
    }
    const target = { type: "task", id: taskId };
    const [lineage, repeated, metric, timing, brief] = await Promise.all([
      generate({ kind: "lineage", target }), generate({ kind: "lineage", target }), generate({ kind: "metric", target }),
      generate({ kind: "timing", task_id: taskId }), generate({ kind: "brief", task_id: taskId }),
    ]);
    assert.equal(lineage.id, repeated.id);
    assert.deepEqual(lineage.links.map(link => link.type), ["ref", "result", "chart"]);
    assert.equal(metric.kind, "metric");
    assert.equal(timing.kind, "timing");
    const listed = await (await fetch(base + url, { headers: headers() })).json() as { diagrams: DiagramArtifact[] };
    assert.equal(listed.diagrams.length, 5);

    await t.test("keeps authorized SQL, chart fields and nested SDK timings separate from raw event payloads", async () => {
      for (const diagram of [lineage, timing]) {
        const { html, data } = await readReport(diagram);
        assert.equal(data.task_id, taskId);
        assert.equal(data.status, "succeeded");
        const output = data.outputs?.[0];
        assert.equal(output?.id, result.id);
        assert.equal(output.sql, sql);
        assert.match(output.fields, /area \(text\)/);
        assert.ok(output.figures[0]?.includes("区域订单"));
        assert.ok(html.includes(sql.replaceAll(">", "&gt;").replaceAll("'", "&#39;")));
        assert.match(html, /输出字段：area \(text\)/);
        assert.match(html, /X 轴：area/);
        assert.match(html, /数值：orders/);
        assert.ok(!html.includes(amount));

        const trace = data.trace!;
        assert.deepEqual(trace.steps.map(step => step.kind), ["turn", "tool", "source", "source", "turn"]);
        const [turn, tool, source] = trace.steps;
        assert.equal(turn?.thinkingLevel, "xhigh");
        assert.equal(turn?.reasoningObserved, true);
        assert.equal(turn?.responseMs, 100);
        assert.equal(tool?.tool, "query_execute");
        assert.equal(tool?.resultId, result.id);
        assert.equal(tool?.reportedMs, 800);
        assert.equal(source?.code, "QUERY_TIMEOUT");
        assert.equal(source?.status, "error");
        assert.equal(source?.reportedMs, 250);
        assert.equal(trace.timing.elapsedMs, 1000);
        assert.equal(trace.timing.modelMs, 200);
        assert.equal(trace.timing.toolMs, 800);
        assert.equal(trace.timing.sourceMs, 250);
        assert.equal(trace.timing.otherMs, 0);
        if (diagram === timing) {
          assert.match(html, /工具：query_execute/);
          assert.match(html, /记录耗时：800 ms/);
          assert.match(html, /状态：失败 · QUERY_TIMEOUT/);
          assert.match(html, /已完成的数据源请求 · 1 次/);
        } else {
          assert.match(html, /按地区统计已支付订单/);
          assert.match(html, /xhigh/);
          assert.match(html, /data-mode="issues"/);
          assert.match(html, /data-filter="key"/);
          assert.match(html, /Pi 第 1 轮 · 只读查询/);
          assert.match(html, /data-jump="turn-1"/);
          assert.match(html, /id="turn-1" tabindex="-1"/);
          assert.match(html, /data-link="1">查看结果/);
        }
      }
    });

    await t.test("distinguishes planned scope and reviewed fields without reprinting raw values", async () => {
      const { html, data } = await readReport(metric);
      const plan = data.scope?.find(section => section.source === "分析计划");
      const saved = data.scope?.find(section => section.resultId === result.id);
      assert.equal(plan?.title, "订单数");
      assert.ok(plan.rows.some(row => row.value === "支付成功"));
      assert.ok(saved?.rows.some(row => row.label === "复核引用字段" && row.value === "orders"));
      assert.match(html, /支付成功/);
      assert.match(html, /本周/);
      assert.ok(!html.includes(amount));
      assert.doesNotMatch(html + JSON.stringify(data), /SELECT region|#row=/);
    });

    await t.test("embeds the chart and links the cited figure to the same source online and offline", async () => {
      const { html, data, figures } = await readReport(brief);
      assert.equal(figures[0].title, "区域订单");
      assert.match(data.brief!.lead, /东区共有 6 笔订单。 ?\[1\]/);
      assert.equal(data.values?.[0]?.value, "6");
      assert.equal(brief.links[0]?.id, ref);
      assert.match(html, /东区共有 6 笔订单/);
      assert.match(html, /-20% 是减少百分比/);
      assert.doesNotMatch(html, /#row=0&col=1/);
      assert.match(html, /data:image\/svg\+xml;base64,/);
      assert.match(html, /<title>分析简报<\/title>/);
      assert.match(html, /href="#value-1" data-link="0"[^>]*><sup>\[1\]<\/sup>/);
      assert.match(html, /id="value-1"/);
      assert.match(html, /统计范围与依据/);
      assert.match(html, /支付成功/);
      assert.match(html, /data-ask/);
    });

    await t.test("keeps table-only findings, citation order and exact decimals as old sources disappear", async () => {
      const id = "task_tableonly";
      const paid = result.id + "#row=0&col=2";
      const stale = result.id + "#row=99&col=1";
      const missing = "res_deletedrecord#row=0&col=0";
      service.history.saveTask(ownerKey, { ...task, id, results: [], reused_results: [result.id], artifacts: ["art_deletedchart"],
        answer: "| 区域 | 实付金额 | 笔数 | 其它 |\n|---|---|---|---|\n| 东区 | " + amount + " " + paid + " | 6 " + ref + " | " + stale + " " + missing + " |",
        analysis_review: { status: "limited", refs: [ref, missing, stale, paid], limitations: ["仅统计支付成功的订单"] },
      });
      const artifact = await generate({ kind: "brief", task_id: id });
      const { data, html } = await readReport(artifact);
      assert.deepEqual(artifact.links.filter(link => link.type === "ref").map(link => link.id), [paid, ref]);
      assert.deepEqual(data.values?.map(cell => [cell.field, cell.value, cell.row]), [["paid", amount, 1], ["orders", "6", 1]]);
      assert.ok(data.brief?.lead.includes("实付金额 " + amount + " [1]"));
      assert.match(html, /href="#value-2" data-link="1"[^>]*><sup>\[2\]<\/sup>/);
      assert.ok(html.includes("<b>" + amount + "</b>"));
      assert.match(html, /仅统计支付成功的订单/);
      assert.match(html, /依据不可用/);
      assert.doesNotMatch(html + JSON.stringify(data), /#row=|res_deletedrecord|art_deletedchart|value-3/);
    });

    await t.test("resolves a reviewed chart cell but keeps unchecked result refs out of the brief", async () => {
      const id = "task_chartref";
      const point = cellRef(chart.id, [["area", "东区"]]);
      service.history.saveTask(ownerKey, { ...task, id, results: [], artifacts: [],
        answer: "东区订单为 6 笔 " + point + "。其它口径 " + result.id + "#row=0&col=2",
        analysis_review: { status: "supported", refs: [point], limitations: [] } });
      const artifact = await generate({ kind: "brief", task_id: id });
      const { data, html } = await readReport(artifact);
      assert.deepEqual(artifact.links.map(link => link.id), [point, result.id, chart.id]);
      assert.deepEqual(data.values, [{ field: "orders", value: "6", source: "区域订单", row: 1 }]);
      assert.match(html, /class="cited-value">6 笔 <a href="#value-1"/);
      assert.doesNotMatch(html, /#cell|#row=|value-2/);
      assert.ok(!html.includes(amount));
    });

    await t.test("distinguishes missing history from an actual tool-free response", async () => {
      const old: TaskRecord = { id: "task_nohistory", session_id: session, status: "succeeded", goal: "介绍助手",
        created_at: testTime, finished_at: nextTime, turns: 1, queries_used: 0, results: [], answer: "可以帮你分析订单。" };
      service.history.saveTask(ownerKey, old);
      const target = { type: "task", id: old.id };
      const lineage = await readReport(await generate({ kind: "lineage", target }));
      assert.deepEqual(lineage.data.trace?.steps, []);
      assert.match(lineage.html, /未保存逐轮调用明细/);
      const timing = await readReport(await generate({ kind: "timing", task_id: old.id }));
      assert.equal(timing.data.trace?.timing.elapsedMs, undefined);
      assert.match(timing.html, /无法计算总历时/);
      const metric = await readReport(await generate({ kind: "metric", target }));
      assert.deepEqual(metric.data.scope, []);
      assert.match(metric.html, /没有可核实的指标定义/);

      const id = "task_plainchat";
      service.history.saveTask(ownerKey, { ...old, id, started_at: testTime, goal: "<script>bad()</script>" });
      const chat = log(id);
      chat(0, "turn_started", { turn: 1 });
      chat(1000, "model_response", { turn: 1, stop_reason: "stop" });
      chat(1000, "usage", {});
      const reply = await readReport(await generate({ kind: "lineage", target: { type: "task", id } }));
      assert.equal(reply.data.trace?.calls, 0);
      assert.equal(reply.data.trace?.timing.modelMs, 1000);
      assert.doesNotMatch(reply.html, /未保存逐轮调用明细|data-mode="tools"|<script>bad/);
      const brief = await readReport(await generate({ kind: "brief", task_id: id }));
      assert.match(brief.html, /可以帮你分析订单/);
      assert.deepEqual(brief.data.values, []);
    });

    await t.test("rejects cross-session task generation and unauthorized HTML or JSON downloads", async () => {
      for (const file of ["html", "source"]) {
        const path = base + url + "/" + brief.id + "/" + file;
        assert.equal((await fetch(path, { headers: headers("bob") })).status, 404);
        assert.equal((await fetch(path)).status, 401);
      }
      const other = "sess_other_diagram_fixture";
      service.history.saveSession(ownerKey, { session_id: other, status: "closed" });
      const body = JSON.stringify({ kind: "brief", task_id: taskId });
      const response = await fetch(base + "/v1/sessions/" + other + "/diagrams", { method: "POST", headers: headers(), body });
      assert.equal(response.status, 404);
      assert.equal((await fetch(base + url, { method: "POST", headers: headers("bob"), body })).status, 404);
    });

    await t.test("rechecks result access before returning any cached task report", async () => {
      const requests: DiagramRequest[] = [
        { kind: "lineage", target: { type: "task", id: taskId } }, { kind: "metric", target: { type: "task", id: taskId } },
        { kind: "brief", task_id: taskId }, { kind: "timing", task_id: taskId },
      ];
      for (const request of requests) {
        await assert.rejects(service.diagrams.create({
          sessionId: session, task: () => task, events: () => service.history.listEvents(taskId),
          authorizeResults: async ids => {
            assert.deepEqual(ids, [result.id]);
            throw new Error("access revoked");
          },
        }, request), /access revoked/);
      }
    });

    await t.test("keeps the ERD and result and chart lineage in the Archify reader", async () => {
      const resultView = await generate({ kind: "lineage", target: { type: "result", id: result.id } });
      const chartView = await generate({ kind: "lineage", target: { type: "chart", id: chart.id } });
      for (const diagram of [erd, resultView, chartView]) {
        const { body } = await service.diagrams.renderer.read(session, diagram.id, "html");
        assert.doesNotMatch(body, /<(?:a class="diagram-guide-credit|footer class="page-feedback)/);
        if (diagram === erd) continue;
        const data = body.match(/<script id="archify-explanations-data" type="application\/json">(.*?)<\/script>/)?.[1];
        assert.ok(data);
        const details = Object.values(JSON.parse(data) as Record<string, string>).join("\n");
        assert.ok(details.includes(sql));
        assert.match(details, /输出字段：area \(text\)/);
        if (diagram === chartView) {
          assert.match(details, /X 轴：area/);
          assert.match(details, /数值：orders/);
        }
      }
    });

    await t.test("reopens archived Archify briefs in gzip and identity without rewriting the original", async () => {
      const markdown = "# 分析简报\n\n东区共有 6 笔订单。\n\n@meta locale=zh-CN quality_profile=standard style=product\n\n" +
        "## 分析口径\n\n订单数 · 本周\n\n## 主要发现\n\n按支付时间统计。\n";
      const archived = await service.diagrams.renderer.create(session, "brief",
        { type: "explainer", title: "分析简报", source: markdown, links: [], notes: [] });
      const original = await service.diagrams.renderer.read(session, archived.id, "source");
      assert.equal(JSON.parse(original.body).markdown, markdown);
      const { body: html } = await service.diagrams.renderer.read(session, archived.id, "html");
      assert.match(html, /东区共有 6 笔订单/);
      assert.match(html, /id="archify-software-notices"/);
      assert.doesNotMatch(html, /<div class="colophon|<link rel="icon"/);
      const directory = join(app.dataDir, "artifacts", "diagrams", createHash("sha256").update(session).digest("hex"), archived.id);
      const savedHtml = join(directory, "diagram.html");
      const legacy = html.replace("</footer>", '<div class="colophon colophon-has-feedback">Archify Star</div></footer>');
      assert.notEqual(legacy, html);
      await writeFile(savedHtml, legacy);
      await rename(join(directory, "diagram.reader.html.gz"), join(directory, "diagram.html.gz"));
      for (const encoding of ["gzip", "identity"]) {
        const response = await fetch(base + url + "/" + archived.id + "/html", { headers: { ...headers(), "accept-encoding": encoding } });
        assert.equal(response.headers.get("content-encoding"), encoding === "gzip" ? "gzip" : null);
        assert.equal(await response.text(), html);
      }
      assert.equal(await readFile(savedHtml, "utf8"), legacy);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await service.shutdown();
    await cleanup(app);
  }
});
