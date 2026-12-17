/**
 * Browser fixture for the Phase 5 console checks: a scripted loopback model, a synthetic PGlite
 * source and the real console with the workspace, presentation and streaming flags on.
 *
 * Run from the project root:  node --import tsx docs/architecture-v2/browser-fixture.ts
 * Then open http://127.0.0.1:8791/ with sessionStorage["data-agent-token"] = "test-token".
 * Control on http://127.0.0.1:8792: GET /state lists tasks, POST /release lets a held turn continue.
 * A goal containing "预览" holds before the final answer, so the staged preview can be observed;
 * a goal containing "撤回" holds before the step that invalidates the review.
 * Pass --trend or ask "收入趋势" for 35 days of sales. Pick a range and an optional source,
 * then click 追问此视图 and ask "这段时间的收入是多少？" to check the saved selection.
 * Pass --wide-table or ask "宽表演练" for a 7 × 3 table, a line chart and a same-result filter.
 * Ask "分页演练" for 90 rows, "折线演练" for an ordinary daily chart, or "确认演练" to resolve a question.
 * Enable 可视化分析 for a new 35-day revenue plan. To reuse a result, start with --wide-table,
 * then click 可视化此结果 on the date × channel result and confirm the table without another query.
 */
import { once } from "node:events";
import { createServer } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService, callerKey } from "../../src/agent/service.js";
import { VisualPlan } from "../../src/agent/visual-plan.js";
import { createHttpApp } from "../../src/api/http.js";
import { ConnectionConfig } from "../../src/db/types.js";
import { testConfig, until } from "../../tests/support.js";

const PORT = 8791, CONTROL = 8792;
const recovery = process.argv.includes("--recovery");
const app = await testConfig();
app.analysisWorkspace = app.presentation = app.uiEvents = true;
app.persistentCanvases = process.argv.includes("--canvases");
app.compactTools = recovery || process.argv.includes("--lean");
if (process.argv.includes("--lean")) app.coreTools = app.leanTools = true;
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

// Seed actual market × channel records so either breakdown reconciles to the same query total.
const markets = ["美国", "日本", "德国", "英国"];
const channels = ["自然", "广告", "推荐"];
const groups = [{ label: "市场", fields: markets }, { label: "渠道", fields: channels }];
const usDaily = [
  4820, 5155, 5640, 5090, 5520, 5325, 4850,
  4680, 4960, 5390, 5795, 6010, 5270, 5380,
  5830, 5620, 6010, 6620, 6930, 6120, 5850,
  5580, 5890, 5530, 5750, 6050, 5660, 5920,
  6340, 7240, 6910, 8090, 9140, 8570, 9950,
];
const records = usDaily.flatMap((us, day) => {
  const lift = Math.max(0, day - 27);
  const amounts = [us, 2350 + day * 97 % 280 + lift * 115, 1760 + day * 83 % 210 + lift * 63, 1480 + day * 43 % 120 - lift * 29];
  return amounts.flatMap((total, m) => {
    const organic = Math.round(total * (48 + (day + m) % 5 - lift) / 100);
    const ads = Math.round(total * (30 + (day + m) % 3 + lift) / 100);
    return [organic, ads, total - organic - ads].map((amount, c) =>
      `(DATE '2026-11-11' + ${day}, '${markets[m]}', '${channels[c]}', ${amount})`);
  });
});
await db.exec(`CREATE TABLE revenue(day date, market text, channel text, amount numeric);
  INSERT INTO revenue VALUES ${records.join(",")};`);
const breakdown = (column: string, fields: string[]) => fields.map(field =>
  `sum(CASE WHEN ${column} = '${field}' THEN amount ELSE 0 END) AS "${field}"`).join(", ");
const daily = `SELECT day::text AS day, sum(amount) AS income,
  ${breakdown("market", markets)}, ${breakdown("channel", channels)} FROM revenue GROUP BY day ORDER BY day`;
const trendTitle = "每日收入趋势";
const wideTable = (paged: boolean) => `SELECT day::text AS dt, channel, sum(amount) AS daily_channel_income_usd,
  sum(CASE WHEN market = '美国' THEN amount ELSE 0 END) AS united_states_income_usd,
  sum(CASE WHEN market = '日本' THEN amount ELSE 0 END) AS japan_income_usd,
  sum(CASE WHEN market = '德国' THEN amount ELSE 0 END) AS germany_income_usd,
  sum(CASE WHEN market = '英国' THEN amount ELSE 0 END) AS united_kingdom_income_usd
  FROM revenue WHERE day >= DATE '${paged ? "2026-11-16" : "2026-12-09"}' GROUP BY day, channel
  ORDER BY day, CASE WHEN channel = '自然' THEN 0 ELSE 1 END, channel`;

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
function wideView(result_id: string) {
  return [
    { name: "analysis_review", args: { status: "supported", refs: [result_id + "#row=18&col=2"] } },
    { name: "presentation_publish", args: { version: 1, components: [
      { id: "root", component: "Column", children: ["title", "date", "channel", "rows"] },
      { id: "title", component: "Text", label: "日期×渠道收入明细（美元）" },
      { id: "date", component: "DateRange", label: "日期", field: "dt", result_id },
      { id: "channel", component: "Select", label: "渠道", field: "channel", result_id },
      { id: "rows", component: "DataTable", result_id,
        fields: ["dt", "channel", "daily_channel_income_usd", "united_states_income_usd", "japan_income_usd", "germany_income_usd", "united_kingdom_income_usd"],
        column_labels: ["日期", "渠道", "收入", ...markets] },
    ] } }, { content: "末日自然渠道收入为 7383 美元（" + result_id + "#row=18&col=2）。" },
  ];
}

// The scripted model proposes a scope first. Only the confirmed turn can query or publish.
function visualizationSteps(content: string, result_id: string | undefined) {
  const context = content.match(/\n(\{"visualization":.*\})\n\nUser request:/)?.[1];
  if (!context) return;
  const confirmation = content.match(/\nConfirmed visualization plan: (\{.*\})$/)?.[1];
  let saved: string | undefined, approved: VisualPlan | undefined;
  try {
    saved = JSON.parse(context).visualization.result_id;
    if (saved && !/^res_[a-z0-9]{8,40}$/.test(saved)) return;
    if (confirmation) approved = VisualPlan.parse(JSON.parse(confirmation));
  } catch { return; }
  if (!approved) return [{ name: "analysis_plan", args: {
    ...plan.args, metric: "收入（美元）", window: saved ? "2026-12-09 至 2026-12-15" : "最近 35 天",
    grain: saved ? "按天、渠道" : "按天",
    visualization: { aggregation: "sum", breakdown: saved ? "渠道" : "市场、渠道", compare: !saved,
      charts: saved ? ["table"] : ["line", "contribution", "table"] },
  } }];
  const { charts, aggregation, compare, breakdown } = approved;
  const unsupported = [{ content: "此演示数据无法支持所选图表组合。" }];
  if (saved) return charts.length === 1 && charts[0] === "table" ? wideView(saved) : unsupported;
  if (!approved.allow_query) return unsupported;
  const query = { name: "query_execute", args: { sql: daily } };
  if (aggregation === "sum" && compare && charts.includes("line")) {
    const selected = charts.includes("contribution") ? groups.filter(g => breakdown.includes(g.label)) : [];
    if (!selected.length && charts.includes("contribution")) return unsupported;
    return [query, { name: "presentation_publish", args: { dashboard: {
      result_id, title: trendTitle, dimension: "day", measure: "income", measure_label: "收入", rows: [34, 27],
      trend: { aggregation, groups: selected, unit: "美元", show_details: charts.includes("table") },
    } } }, { content: "[[dashboard]]" }];
  }
  if (charts.some(kind => !["line", "bar", "table", "kpi"].includes(kind))) return unsupported;
  const parts = charts.map(kind => {
    const source = { id: "v_" + kind, result_id };
    if (kind === "kpi") return { ...source, component: "Metric", field: "income", row: 34, label: "末日收入（美元）" };
    if (kind === "table") return { ...source, component: "DataTable", fields: ["day", "income"], column_labels: ["日期", "收入（美元）"] };
    return { ...source, component: "ECharts", kind, fields: ["day", "income"], label: trendTitle };
  });
  const ref = result_id + "#row=34&col=1";
  return [query, { name: "analysis_review", args: { status: "supported", refs: [ref] } },
    { name: "presentation_publish", args: { version: 1, components: [
      { id: "root", component: "Column", children: parts.map(p => p.id) }, ...parts,
    ] } }, { content: `最近一天的收入为 16915 美元（${ref}）。` }];
}

function confirmRegion(text: string, result: string | undefined) {
  if (!text.includes("Continue the same analysis")) return [{ name: "ask_user", args: {
    question: "需要核对哪个地区的销售额？", impact: "所选地区会决定查询范围。",
    options: [{ id: "east", label: "华东" }, { id: "south", label: "华南" }],
  } }];
  const south = text.includes('"answer":"华南"');
  if (!south && !text.includes('"answer":"华东"')) return [{ content: "未识别出需要核对的地区。" }];
  const ref = result + "#row=0&col=1";
  return [plan, { name: "query_execute", args: { sql: `SELECT region, amount FROM sales WHERE region = '${south ? "华南" : "华东"}'` } },
    { name: "analysis_review", args: { status: "supported", refs: [ref] } },
    { content: `销售额为 ${south ? "98.1200" : "123.4500"} 元（${ref}）。` }];
}
function trendFollowUp(content: string, tools: string) {
  const json = content.match(/\n(\{.*"selected_view".*\})\n\nUser request:/)?.[1];
  if (!json) return;
  // The loopback model can also receive arbitrary user text resembling a context prefix.
  let selected;
  try { selected = JSON.parse(json).selected_view; } catch { return; }
  if (selected?.title !== trendTitle) return;
  const filter = selected.filters?.[0];
  if (typeof filter?.label !== "string") return;
  const { start, end } = filter.value ?? {};
  if (![start, end].every(day => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day))) return;
  const field = filter.trend?.selected_field;
  if (typeof field !== "string") return;
  const column = markets.includes(field) ? "market" : channels.includes(field) ? "channel" : undefined;
  if (!column && field !== "income") return;
  const sql = `SELECT sum(amount) AS income FROM revenue WHERE day BETWEEN '${start}' AND '${end}'`
    + (column ? ` AND ${column} = '${field}'` : "");
  const scalar = tools.match(/Complete scalar: (\d+(?:\.\d+)?) \((res_[a-z0-9]+#row=0&col=0)\)/);
  const lookup = [plan, { name: "query_execute", args: { sql } }];
  if (!scalar) return [...lookup, { content: "未取得区间合计。" }];
  return [...lookup, { name: "analysis_review", args: { status: "supported", refs: [scalar[2]] } },
    { content: `${start} 至 ${end}，${column ? field : "全部市场"}收入为 ${scalar[1]} 美元（${scalar[2]}）。` }];
}
const model = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const messages = body.messages ?? [];
  const lastUser = messages.map((message: { role?: string }) => message.role).lastIndexOf("user");
  const goal = JSON.stringify(messages[lastUser]?.content ?? "");
  const content = messages[lastUser]?.content;
  const text = typeof content === "string" ? content : content?.find((part: { type: string }) => part.type === "text")?.text ?? "";
  const followUp = trendFollowUp(text, JSON.stringify(messages.slice(lastUser + 1)));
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
  // Reuse the original wide-table result on the console's generated follow-up, even if a
  // newer result exists. The harness deliberately makes no second source query.
  const priorWide = goal.includes("请复用这次分析的已存结果") &&
    [...JSON.stringify(messages.slice(0, lastUser)).matchAll(/\b(res_[a-z0-9]{8,32})#row=18&col=2\b/g)].at(-1)?.[1];
  const verified = { name: "analysis_review", args: { status: "supported", refs: [sales + "#row=0&col=1"] } };
  const checked = { content: "华东销售额为 123.4500 元（" + sales + "#row=0&col=1）。" };
  const steps = visualizationSteps(text, sales) ?? followUp ?? (goal.includes("故障演练") && !goal.includes("Continue unfinished") ? [queries[0], { content: "尚未生成。" }]
    : recovery && goal.includes("Recheck the original question") ? [verified, checked]
    : recovery && goal.includes("Recalculate the original question") ? [queries[0], verified, checked]
    : recovery && goal.includes("核对销售额") ? [{ ...plan, args: { ...plan.args, metric: "销售额", population: "华东地区", window: "2026 年 12 月" } }, queries[0], verified,
      { content: "华东销售额为 123.4500 元（" + sales + "#row=1&col=1）。" }]
    : priorWide ? [{ ...plan, args: { ...plan.args, delivery: "table" } }, ...wideView(priorWide)]
    : goal.includes("确认演练") ? confirmRegion(text, sales)
    : goal.includes("折线演练") ? [plan, { name: "query_execute", args: { sql: daily } },
      { name: "chart_create", args: { result_id: sales, type: "line", title: "每日收入", unit: "美元",
        x: { field: "day" }, value: { field: "income" } } },
      { name: "analysis_review", args: { status: "supported", refs: [sales + "#row=34&col=1"] } },
      { content: `最近一天的收入为 16915 美元（${sales}#row=34&col=1）。` }]
    : goal.includes("宽表演练") ? [plan, { name: "query_execute", args: { sql: wideTable(false) } },
      { name: "chart_create", args: { result_id: sales, type: "table", title: "日期 × 渠道收入明细", unit: "美元" } },
      { name: "chart_create", args: { result_id: sales, type: "line", title: "各渠道每日收入", unit: "美元",
        x: { field: "dt" }, value: { field: "daily_channel_income_usd" }, series: { field: "channel" } } },
      { name: "analysis_review", args: { status: "supported", refs: [0, 18].map(i => sales + "#row=" + i + "&col=2") } },
      { content: `自然渠道收入从首日的 6088 美元（${sales}#row=0&col=2）升至末日的 7383 美元（${sales}#row=18&col=2）。\n\n` +
        "```d4t4-view\n" + JSON.stringify({ type: "table", source: sales }) + "\n```" }]
    : goal.includes("分页演练") ? [plan, { name: "query_execute", args: { sql: wideTable(true) } },
      { name: "chart_create", args: { result_id: sales, type: "table", title: "日期 × 渠道收入明细", unit: "美元" } },
      { name: "analysis_review", args: { status: "supported", refs: [sales + "#row=0&col=0"] } },
      { content: `各渠道按日列出总收入与市场分项，首日为 2026-11-16（${sales}#row=0&col=0）。` }]
    : goal.includes("趋势") ? [plan, { name: "query_execute", args: { sql: daily } }, { name: "presentation_publish", args: { dashboard: {
        result_id: sales, title: trendTitle, dimension: "day", measure: "income", measure_label: "收入", rows: [34, 27],
        trend: { aggregation: "sum", groups, unit: "美元" },
      } } }, { content: "[[dashboard]]" }]
    : recovery ? [{ content: "销售明细中包含地区、销售额、订单数和日期。可以按地区汇总，也可以选择某一天查看门店明细。" }]
    : goal.includes("分组仪表板") || goal.includes("Continue unfinished")
    ? [plan, ...(goal.includes("Continue unfinished") ? [] : [queries[0]]), { name: "presentation_publish", args: { dashboard: {
        result_id: goal.includes("Continue unfinished") ? goal.match(/\bres_[a-f0-9]{20}\b/)?.[0] : ids.at(-1), title: "各地区销售额", dimension: "region", measure: "amount",
        dimension_label: "地区", measure_label: "销售额", rows: [0, 1],
      } } }, { content: "[[dashboard]]" }]
    : goal.includes("撤回")
    ? [plan, queries[0], queries[1], review, publish, { name: "query_execute", args: { sql: "SELECT count(*) AS n FROM sales" } }, { content: `华东销售额 123.4500 ${ids[0]}#row=1&col=1` }]
    : [plan, queries[0], queries[1], review, publish, { content: answer }]);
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
  : process.argv.includes("--wide-table") ? session.submit("宽表演练，给我按日期和渠道展示收入明细表")
  : process.argv.includes("--trend") ? session.submit("最近 35 天的收入趋势如何？按市场和渠道查看变化来源。")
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
