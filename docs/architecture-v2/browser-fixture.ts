/**
 * Browser fixture for the Phase 5 console checks: a scripted loopback model, a synthetic PGlite
 * source and the real console with the workspace, presentation and streaming flags on.
 *
 * Run from the project root:  node --import tsx docs/architecture-v2/browser-fixture.ts
 * Then open http://127.0.0.1:8791/ with sessionStorage["data-agent-token"] = "test-token".
 * Control on http://127.0.0.1:8792: GET /state lists tasks, POST /release lets a held turn continue.
 * A goal containing "预览" holds before the final answer, so the staged preview can be observed;
 * a goal containing "撤回" holds before the step that invalidates the review.
 */
import { once } from "node:events";
import { createServer } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService, callerKey } from "../../src/agent/service.js";
import { createHttpApp } from "../../src/api/http.js";
import { ConnectionConfig } from "../../src/db/types.js";
import { testConfig, until } from "../../tests/support.js";

const PORT = 8791, CONTROL = 8792;
const recovery = process.argv.includes("--recovery");
const app = await testConfig();
app.analysisWorkspace = app.presentation = app.uiEvents = true;
app.persistentCanvases = process.argv.includes("--canvases");
app.compactTools = recovery;
app.budgets.taskTimeoutMs = 180_000;
app.budgets.queryTimeoutMs = 10_000;
app.sessionTtlMs = 30 * 60_000;
const owner = callerKey(app.apiToken);
const db = await PGlite.create();
const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
await socket.start();
await db.exec(`CREATE TABLE sales(region text, amount numeric, orders int, day date, target text);
  INSERT INTO sales VALUES ('华东',123.4500,2,'2026-12-01','门店'),('华南',98.1200,4,'2026-12-02','线上');
  CREATE TABLE stores(region text, store text, amount numeric);
  INSERT INTO stores VALUES ('华东','A',60.00),('华南','B',40.00);`);

const plan = { name: "analysis_plan", args: { kind: "descriptive", delivery: "report", scope_status: "ready", metric: "fixture", definition_basis: "fixture" } };
const queries = [{ name: "query_execute", args: { sql: "SELECT region, amount, orders, day::text AS day, target FROM sales" } }, { name: "query_execute", args: { sql: "SELECT * FROM stores" } }];
const view = (sales: string, stores: string, kind = "bar") => ({ version: 1, components: [
  { component: "Column", id: "root", children: ["head", "controls", "grid"] },
  { component: "Card", id: "head", children: ["title", "metric", "link", "whatif"] },
  { component: "Text", id: "title", label: "区域销售" },
  { component: "Metric", id: "metric", result_id: sales, field: "amount", row: 0, label: "华东销售额" },
  { component: "EvidenceLink", id: "link", result_id: sales, field: "amount", row: 0, label: "华东销售额证据" },
  { component: "WhatIf", id: "whatif", result_id: sales, field: "amount", row: 0, label: "华东销售额情景" },
  { component: "Row", id: "controls", children: ["region", "price", "date"] },
  { component: "Select", id: "region", field: "region", label: "地区", result_id: sales, link: [{ result_id: stores, field: "region" }] },
  { component: "Slider", id: "price", field: "amount", label: "金额", result_id: sales },
  { component: "DateRange", id: "date", field: "day", label: "日期", result_id: sales },
  { component: "Grid", id: "grid", children: ["chart", "rows", "detail"] },
  { component: "ECharts", id: "chart", kind, fields: ["region", "amount"], result_id: sales, label: "区域销售额" },
  { component: "DataTable", id: "rows", fields: ["region", "amount", "orders", "day"], result_id: sales, label: "销售明细" },
  { component: "DataTable", id: "detail", fields: ["region", "store", "amount"], result_id: stores, label: "门店明细" },
] });
const releases: Array<() => void> = [];
const model = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const messages = body.messages ?? [];
  const lastUser = messages.map((message: { role?: string }) => message.role).lastIndexOf("user");
  const goal = JSON.stringify(messages[lastUser]?.content ?? "");
  const step = messages.slice(lastUser + 1).filter((message: { role?: string }) => message.role === "tool").length;
  if (process.argv.includes("--model-error") && goal.includes("故障演练") && !goal.includes("Continue unfinished") && step) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "fixture rejected request", type: "invalid_request_error" } }));
    return;
  }
  const ids = [...new Set([...raw.matchAll(/\bres_[a-z0-9]{8,32}\b/g)].map(match => match[0]))].slice(-2);
  const review = { name: "analysis_review", args: { status: "supported", refs: [`${ids[0]}#row=0&col=1`, `${ids[1]}#row=0&col=2`] } };
  const publish = { name: "presentation_publish", args: view(ids[0]!, ids[1]!) };
  const answer = `华东销售额 123.4500 ${ids[0]}#row=0&col=1；门店明细 60.00 ${ids[1]}#row=0&col=2`;
  const sales = ids.at(-1);
  const verified = { name: "analysis_review", args: { status: "supported", refs: [sales + "#row=0&col=1"] } };
  const checked = { content: "华东销售额为 123.4500 元（" + sales + "#row=0&col=1）。" };
  const steps = goal.includes("故障演练") && !goal.includes("Continue unfinished") ? [queries[0], { content: "尚未生成。" }]
    : recovery && goal.includes("Recheck the original question") ? [verified, checked]
    : recovery && goal.includes("Recalculate the original question") ? [queries[0], verified, checked]
    : recovery && goal.includes("核对销售额") ? [{ ...plan, args: { ...plan.args, metric: "销售额", population: "华东地区", window: "2026 年 12 月" } }, queries[0], verified,
      { content: "华东销售额为 123.4500 元（" + sales + "#row=1&col=1）。" }]
    : recovery ? [{ content: "销售明细中包含地区、销售额、订单数和日期。可以按地区汇总，也可以选择某一天查看门店明细。" }]
    : goal.includes("分组仪表板") || goal.includes("Continue unfinished")
    ? [plan, ...(goal.includes("Continue unfinished") ? [] : [queries[0]]), { name: "presentation_publish", args: { dashboard: {
        result_id: goal.includes("Continue unfinished") ? goal.match(/\bres_[a-f0-9]{20}\b/)?.[0] : ids.at(-1), title: "各地区销售额", dimension: "region", measure: "amount",
        dimension_label: "地区", measure_label: "销售额", rows: [0, 1],
      } } }, { content: "[[dashboard]]" }]
    : goal.includes("撤回")
    ? [plan, queries[0], queries[1], review, publish, { name: "query_execute", args: { sql: "SELECT count(*) AS n FROM sales" } }, { content: `华东销售额 123.4500 ${ids[0]}#row=1&col=1` }]
    : [plan, queries[0], queries[1], review, publish, { content: answer }];
  let call = steps[step];
  if (call === undefined) call = { content: answer };
  if (step === 5 && !goal.includes("撤回") && goal.includes("预览")) {
    await new Promise<void>(resolve => releases.push(resolve));
    call = { content: answer };
  }
  // Hold the step that invalidates the review, so the withdrawn preview can be observed.
  if (step === 5 && goal.includes("撤回")) await new Promise<void>(resolve => releases.push(resolve));
  const tool = "name" in call ? call : undefined;
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: "call_" + step, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
    : { role: "assistant", content: "content" in call ? call.content : "" };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }]) {
    res.write("data: " + JSON.stringify({ id: "fixture", model: "ui-test", choices: [choice] }) + "\n\n");
  }
  res.end("data: [DONE]\n\n");
});
model.listen(0, "127.0.0.1");
await once(model, "listening");
app.model = { provider: "ui-test", modelId: "ui-test", api: "openai-completions", apiKey: "test-fixture", thinkingLevel: "off",
  baseUrl: "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1" };
const service = await AnalysisService.create(app);
const session = await service.createSession(ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1", port: Number(socket.getServerConn().split(":").at(-1)),
  database: "postgres", user: "postgres", password: "test", environment: "non_production" }), owner);
if (recovery) {
  for (const goal of ["有哪些数据？", "按地区怎么汇总？", "能看订单数吗？", "有哪些日期？", "可以继续看门店明细吗？"]) {
    const prior = session.submit(goal);
    await until(() => Boolean(prior.finished_at), 15_000);
  }
}
const task = process.argv.includes("--resume") ? session.submit("故障演练，生成仪表板")
  : recovery ? session.submit("核对销售额，看看华东地区的情况", { maxTurns: 4 })
  : session.submit(process.argv.includes("--dashboard") ? "分组仪表板" : "区域销售与门店分析");
await until(() => Boolean(task.finished_at), 60_000);
const server = createServer(await createHttpApp(service));
server.listen(PORT, "127.0.0.1");
await once(server, "listening");
const control = createServer((req, res) => {
  if (req.url === "/release") {
    for (const release of releases.splice(0)) release();
    res.end(JSON.stringify({ released: true, pending: releases.length }));
  } else if (req.url === "/state") {
    res.end(JSON.stringify({ session: session.id, task: task.id, status: task.status, tasks: session.listTasks().map(item => ({ id: item.id, status: item.status, surface: item.surface_id, goal: item.goal })) }));
  } else res.statusCode = 404, res.end("{}");
});
control.listen(CONTROL, "127.0.0.1");
await once(control, "listening");
console.log(JSON.stringify({ base: `http://127.0.0.1:${PORT}`, control: `http://127.0.0.1:${CONTROL}`, token: app.apiToken, session: session.id, task: task.id, status: task.status, surface: task.surface_id }));
