// Loopback-only browser acceptance: node --import tsx tests/fixtures/serve-libraries.ts [port]
import { createServer } from "node:http";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService, callerKey } from "../../src/agent/service.js";
import { createHttpApp } from "../../src/api/http.js";
import { ConnectionConfig } from "../../src/db/types.js";
import { testConfig, cleanup } from "../support.js";
import { data } from "./frozen-business.js";

const app = await testConfig();
const db = await data();
const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0 });
const sql = "SELECT COUNT(*) AS n FROM sales.orders WHERE tenant = 1 AND paid_on >= DATE '2026-11-14'";
const provider = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  const run = request.messages.at(-1)?.role === "user" && request.messages.some((m: { role: string; content: unknown }) => m.role === "system" && String(m.content).includes("## Glossary hits"));
  const delta = run ? { role: "assistant", tool_calls: [{ index: 0, id: "fixture-query", type: "function", function: {
    name: "query_execute", arguments: JSON.stringify({ sql, label: "支付订单数" }),
  } }] } : { role: "assistant", content: `按最近七个支付日的口径统计，共 810 单。\n\n\`\`\`sql\n${sql}\n\`\`\`` };
  const event = (part: object, reason: string | null) => `data: ${JSON.stringify({ id: "fixture", model: "local", choices: [{ index: 0, delta: part, finish_reason: reason }] })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(event(delta, null) + event({}, run ? "tool_calls" : "stop") + "data: [DONE]\n\n");
});
await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
await socket.start();
app.model = { provider: "library-fixture", modelId: "local", api: "openai-completions", apiKey: "fixture", thinkingLevel: "off",
  baseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1` };
app.sessionTtlMs = 30 * 60_000;
app.budgets.taskTimeoutMs = 15_000;
app.budgets.queryTimeoutMs = 5_000;
app.analysis = { preflight: "off" };
const service = await AnalysisService.create(app);
const session = await service.createSession(ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1",
  port: Number(socket.getServerConn().split(":").at(-1)), database: "postgres", user: "postgres", password: "fixture" }), callerKey(app.apiToken));
session.setTitle("业务知识验收 · 冻结订单");
const port = Number(process.argv[2] ?? 18764);
const server = createServer(await createHttpApp(service));
await new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));
console.log(`http://127.0.0.1:${port}/`, { token: app.apiToken, session: session.id });
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  server.close(); provider.close(); await service.shutdown(); await socket.stop(); await db.close(); await cleanup(app);
}
process.once("SIGINT", () => void close());
process.once("SIGTERM", () => void close());
