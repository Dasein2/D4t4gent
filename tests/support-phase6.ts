import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService, callerKey } from "../src/agent/service.js";
import { createHttpApp } from "../src/api/http.js";
import { ConnectionConfig } from "../src/db/types.js";
import type { TaskEvent } from "../src/agent/events.js";
import type { SandboxManager } from "../src/analysis/execution/sandbox-manager.js";
import { cleanup, testConfig, until } from "./support.js";

export type Step = { name: string; args: unknown } | { content: string };
export type Defer = { promise: Promise<void>; resolve: () => void };
export const defer = (): Defer => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};

export const plan = { name: "analysis_plan", args: { kind: "descriptive", delivery: "report", scope_status: "ready", metric: "fixture", definition_basis: "fixture" } };
export const queries = [{ name: "query_execute", args: { sql: "SELECT region, amount, orders, day::text AS day, target FROM sales" } }, { name: "query_execute", args: { sql: "SELECT * FROM stores" } }];
export const view = (sales: string, stores: string, kind = "bar") => ({
  version: 1,
  components: [
    { component: "Column", id: "root", children: ["head", "controls", "grid"] },
    { component: "Card", id: "head", children: ["title", "metric", "whatif"] },
    { component: "Text", id: "title", label: "区域销售" },
    { component: "Metric", id: "metric", result_id: sales, field: "amount", row: 0, label: "华东销售额" },
    { component: "WhatIf", id: "whatif", result_id: sales, field: "amount", row: 0, label: "华东销售额情景" },
    { component: "Row", id: "controls", children: ["region", "price", "date"] },
    { component: "Select", id: "region", field: "region", label: "地区", result_id: sales, link: [{ result_id: stores, field: "region" }] },
    { component: "Slider", id: "price", field: "amount", label: "金额", result_id: sales },
    { component: "DateRange", id: "date", field: "day", label: "日期", result_id: sales },
    { component: "Grid", id: "grid", children: ["chart", "rows", "detail"] },
    { component: "ECharts", id: "chart", kind, fields: ["region", "amount"], result_id: sales },
    { component: "DataTable", id: "rows", fields: ["region", "amount", "orders", "day"], result_id: sales },
    { component: "DataTable", id: "detail", fields: ["region", "store", "amount"], result_id: stores },
  ],
});
export const CHART_SLOT = 10;

/** One service, one loopback model and one HTTP app over a synthetic PGlite source. */
export async function harness(script: (turn: number, ids: string[], phase: number) => Step | Promise<Step>,
  flags: { imageInput?: boolean; onRequest?: (payload: any) => void;
    coreTools?: boolean; presentation?: boolean; canvases?: boolean; leanTools?: boolean; compactTools?: boolean; uiEvents?: boolean; sandbox?: { manager: SandboxManager; owners?: string[]; science?: boolean }; owner?: string } = {}) {
  const app = await testConfig();
  app.analysisWorkspace = true;
  app.presentation = flags.presentation ?? true;
  app.coreTools = flags.coreTools;
  app.uiEvents = flags.uiEvents ?? true;
  app.compactTools = flags.compactTools;
  app.leanTools = flags.leanTools;
  app.measureTools = true;
  app.persistentCanvases = flags.canvases;
  const declarations: Array<{ system: string; names: string[]; bytes: number }> = [];
  if (flags.sandbox) {
    app.pythonSandbox = { science: flags.sandbox.science, owners: flags.sandbox.owners ?? [callerKey(app.apiToken)], url: "https://runner.fixture",
      token: "t".repeat(43), image: "sha256:" + "f".repeat(64) };
  }
  app.budgets.taskTimeoutMs = 20_000;
  app.budgets.queryTimeoutMs = 5_000;
  const owner = flags.owner ?? callerKey(app.apiToken);
  const auth = { Authorization: "Bearer " + app.apiToken };
  const db = await PGlite.create();
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
  await socket.start();
  await db.exec(`CREATE TABLE sales(region text, amount numeric, orders int, day date, target text);
    INSERT INTO sales VALUES ('华东',123.4500,2,'2026-12-01','门店'),('华南',98.1200,4,'2026-12-02','线上');
    CREATE TABLE stores(region text, store text, amount numeric);
    INSERT INTO stores VALUES ('华东','A',60.00),('华南','B',40.00);`);
  let turn = 0, phase = 0;
  const ids: string[] = [];
  const model = createServer(async (req, res) => {
    // A cancelled task aborts its model request; that must not become an unhandled rejection.
    try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    flags.onRequest?.(payload);
    const system = payload.messages.find((m: any) => m.role === "system")?.content ?? "";
    const tools = (payload.tools ?? []).map((t: any) => t.function);
    declarations.push({ system, names: tools.map((t: any) => t.name), bytes: Buffer.byteLength(JSON.stringify(tools.map((t: any) => t.parameters))) });
    const step = await script(turn++, ids, phase);
    const call = "name" in step ? step : undefined;
    const delta = call
      ? { role: "assistant", tool_calls: [{ index: 0, id: "call_" + turn, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: "assistant", content: "content" in step ? step.content : "" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }]) {
      res.write("data: " + JSON.stringify({ id: "fixture", model: "ui-test", choices: [choice] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
    } catch {
      res.destroy();
    }
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  app.model = { provider: "ui-test", modelId: "ui-test", api: "openai-completions", apiKey: "test-fixture", thinkingLevel: "off", imageInput: flags.imageInput,
    baseUrl: "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1" };
  const config = ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1", port: Number(socket.getServerConn().split(":").at(-1)),
    database: "postgres", user: "postgres", password: "test", environment: "non_production" });
  let service: AnalysisService | undefined, server: Server | undefined, base = "";
  const start = async () => {
    service = await AnalysisService.create(app, flags.sandbox ? { sandboxManager: flags.sandbox.manager } : {});
    server = createServer(await createHttpApp(service));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  };
  await start();
  let session = await service!.createSession(config, owner);
  const live = new Map<string, TaskEvent[]>();
  const submit = (goal: string) => {
    const task = session.submit(goal);
    const events: TaskEvent[] = [];
    live.set(task.id, events);
    session.watch(task.id, event => {
      events.push(event);
      if (event.type === "dataset_ready") ids.push(event.data.result_id as string);
    });
    return { task, events };
  };
  const run = async (goal: string) => {
    const started = submit(goal);
    await until(() => Boolean(started.task.finished_at), 22_000);
    return started;
  };
  return {
    app, owner, auth, ids, run, submit, declarations,
    get service() { return service!; },
    get session() { return session; },
    get base() { return base; },
    config,
    events: (taskId: string) => live.get(taskId) ?? [],
    reset(next = 0) { turn = 0; phase = next; },
    async restart() {
      await service!.shutdown();
      server!.closeAllConnections();
      server!.close();
      await start();
      session = await service!.createSession(config, owner, session.id);
    },
    async close() {
      server?.closeAllConnections();
      server?.close();
      model.closeAllConnections();
      model.close();
      await service?.shutdown();
      await socket.stop().catch(() => undefined);
      await db.close();
      await cleanup(app);
    },
  };
}

/** Read SSE frames until `done` accepts one. The caller releases the connection, as the console does. */
export async function readEvents(res: Response, onEvent: (event: any) => void, done: (event: any) => boolean) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: any[] = [];
  let buffer = "";
  for (;;) {
    const { value, done: ended } = await reader.read();
    if (ended) return events;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const chunk = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const payload = chunk.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (!payload) continue;
      const event = JSON.parse(payload);
      events.push(event);
      onEvent(event);
      if (done(event)) return events;
    }
  }
}
