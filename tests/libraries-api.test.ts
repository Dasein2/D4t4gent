import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService } from "../src/agent/service.js";
import { HistoryStore } from "../src/agent/history.js";
import { createHttpApp } from "../src/api/http.js";
import { ConnectionConfig } from "../src/db/types.js";
import { data } from "./fixtures/frozen-business.js";
import { cleanup, testConfig, until } from "./support.js";

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

test("private libraries, task glossary snapshots and manual SQL over the PostgreSQL query path", { timeout: 45_000 }, async () => {
  const app = await testConfig();
  app.requireAuth = true;
  app.profileSecretKey = "fixture-stable-key";
  app.adminPassword = "fixture-admin-password";
  app.analysis = { preflight: "off" };
  app.budgets.maxQueries = 2;
  app.budgets.taskTimeoutMs = 10_000;
  app.budgets.queryTimeoutMs = 5_000;
  const db = await data();
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
  const requests: { messages: { role: string; content: string }[]; tools: unknown[] }[] = [];
  const provider = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    requests.push(request);
    const ask = requests.length === 1;
    const delta = ask ? { role: "assistant", tool_calls: [{ index: 0, id: "fixture-question", type: "function", function: {
      name: "ask_user", arguments: JSON.stringify({ question: "统计所有订单吗？", impact: "会影响统计范围。" }),
    } }] } : { role: "assistant", content: "已确认口径。" };
    const send = (payload: object, reason: string | null) => `data: ${JSON.stringify({ id: "library-fixture", model: "local",
      choices: [{ index: 0, delta: payload, finish_reason: reason }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(send(delta, null) + send({}, ask ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });
  let service: AnalysisService | undefined, server: Server | undefined;
  try {
    await socket.start();
    app.model = { provider: "library-fixture", modelId: "local", api: "openai-completions", apiKey: "fixture",
      thinkingLevel: "off", baseUrl: `${await listen(provider)}/v1` };
    service = await AnalysisService.create(app);
    await service.accounts!.setPassword("bob", "fixture-bob-password", "add");
    const base = await listen(server = createServer(await createHttpApp(service)));
    const connection = ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1",
      port: Number(socket.getServerConn().split(":").at(-1)), database: "postgres", user: "postgres", password: "postgres" });
    const request = (path: string, method = "GET", body?: unknown, cookie?: string) => fetch(base + path, { method,
      headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const login = async (username: string, password: string) => {
      const response = await request("/v1/auth/login", "POST", { username, password });
      assert.equal(response.status, 200);
      return response.headers.get("set-cookie")!.split(";")[0]!;
    };
    const alice = await login("admin", app.adminPassword), bob = await login("bob", "fixture-bob-password");
    const adminOwner = service.accounts!.authenticate(alice.split("=")[1]!)!.ownerKey;
    const bobOwner = service.accounts!.authenticate(bob.split("=")[1]!)!.ownerKey;
    const call = async (path: string, status = 200, method = "GET", body?: unknown, cookie = alice) => {
      const response = await request(path, method, body, cookie);
      const raw = await response.text();
      assert.equal(response.status, status, `${method} ${path}: ${raw}`);
      return raw ? JSON.parse(raw) : null;
    };
    const session = await service.createSession(connection, adminOwner);
    const same = await service.createSession(connection, adminOwner);
    const otherOwner = await service.createSession(connection, bobOwner);
    const otherConnection = await service.createSession({ ...connection, environment: "non_production" }, adminOwner);
    const prefix = `/v1/sessions/${session.id}`, glossary = `${prefix}/glossary`, library = `${prefix}/sql-library`;
    const termDraft = { term: "近期", synonyms: ["最近"], definition: "前七个支付日 <fixture-only>", expression: "paid_on >= DATE '2026-11-14'" };
    const sql = "SELECT COUNT(*) AS n FROM sales.orders WHERE tenant = 1";
    const draft = { name: "订单数", sql, group: "支付", description: "付款订单" };
    for (const path of [glossary, library]) {
      assert.equal((await request(path)).status, 401);
      await call(path, 404, "GET", undefined, bob);
    }
    const { term } = await call(glossary, 201, "POST", termDraft);
    const doc = service.businessContext.create(session.businessContextScope, { name: "支付文档", content: "Standard payment data." });
    session.setBusinessContext([doc]);
    assert.equal((await call(`/v1/sessions/${same.id}/glossary?q=最近`)).terms[0].id, term.id);
    assert.deepEqual((await call(`/v1/sessions/${otherOwner.id}/glossary`, 200, "GET", undefined, bob)).terms, []);
    assert.deepEqual((await call(`/v1/sessions/${otherConnection.id}/glossary`)).terms, []);
    const { matches } = await call(`${glossary}/match`, 200, "POST", { text: "近期订单有多少？" });
    assert.equal(matches[0].matched, "近期");
    const { item } = await call(library, 201, "POST", draft);
    const itemPath = `${library}/${item.id}`;
    const listed = await call(`${library}?q=付款&group=支付`);
    assert.equal(listed.items[0].sqlPreview, sql);
    assert.equal("sql" in listed.items[0], false);
    assert.deepEqual(listed.groups, ["支付"]);
    assert.deepEqual((await call(`/v1/sessions/${otherOwner.id}/sql-library`, 200, "GET", undefined, bob)).items, []);
    assert.deepEqual((await call(`/v1/sessions/${otherConnection.id}/sql-library`)).items, []);
    await call(itemPath, 404, "DELETE", { baseRevision: item.revision }, bob);
    const duplicate = await call(library, 400, "POST", { ...draft, sql: ` ${sql} ` });
    assert.equal(duplicate.error.details.item.id, item.id);
    for (const statement of ["DELETE FROM sales.orders", "SELECT * FROM outside.orders", "EXPLAIN SELECT 1", "SELECT * FROM"]) {
      const rejected = await call(library, 400, "POST", { ...draft, sql: statement });
      assert.equal(rejected.error.code, "INVALID_INPUT");
      assert.ok(rejected.error.details.code);
    }
    const task = session.submit("近期订单有多少？");
    await until(() => task.status === "waiting_for_user" || Boolean(task.finished_at), 12_000);
    assert.equal(task.status, "waiting_for_user", JSON.stringify({ error: task.error, requests: requests.length }));
    assert.deepEqual(JSON.parse(JSON.stringify(task.glossary_hits)), matches);
    assert.equal((await call(`${itemPath}/run`, 409, "POST")).error.code, "SESSION_BUSY");
    assert.equal((await call(itemPath)).item.lastRun, undefined);
    const updated = (await call(`${glossary}/${term.id}`, 200, "PUT", { ...termDraft, definition: "新口径", baseRevision: term.revision })).term;
    const conflict = await call(`${glossary}/${term.id}`, 409, "DELETE", { baseRevision: term.revision });
    assert.deepEqual(conflict.error.details, { revision: updated.revision });
    await call(`${glossary}/${term.id}`, 204, "DELETE", { baseRevision: updated.revision });
    await call(glossary, 201, "POST", { term: "全部订单", definition: "This must not match the clarification." });
    session.answerClarification(task.id, { question_id: task.clarifications![0]!.id, text: "全部订单" });
    await until(() => Boolean(task.finished_at) && !session.isBusy, 12_000);
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    for (const providerRequest of requests) {
      const system = providerRequest.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
      assert.match(system, /## Business Context[\s\S]*## Glossary hits/);
      assert.ok(system.includes("\\u003cfixture-only>"));
      assert.doesNotMatch(system, /This must not match|新口径|付款订单/);
      assert.doesNotMatch(JSON.stringify(providerRequest.tools), /sql.library|glossary/);
    }
    const transcripts = join(app.dataDir, "conversations", session.id);
    for (const file of await readdir(transcripts)) {
      assert.doesNotMatch(await readFile(join(transcripts, file), "utf8"), /fixture-only|## Glossary hits/);
    }
    const history = new HistoryStore(join(app.dataDir, "history"));
    assert.deepEqual(history.getTask(task.id, adminOwner).glossary_hits, matches);
    assert.deepEqual((await call(`/v1/tasks/${task.id}`)).task.glossary_hits, matches);
    const miss = session.submit("继续说明结果", { context: { reply_to: task.id } });
    await until(() => Boolean(miss.finished_at) && !session.isBusy, 12_000);
    assert.equal(miss.glossary_hits, undefined);
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /## Glossary hits|fixture-only/);
    const origin = { sessionId: session.id, taskId: task.id };
    const run = await call(`${itemPath}/run`, 200, "POST");
    assert.equal(run.row_count, 1);
    assert.equal(run.queries_remaining, 1);
    assert.equal((await call(`/v1/results/${run.result_id}`)).rows[0][0], "811");
    assert.equal((await service.results.get(run.result_id))?.taskId, undefined);
    assert.deepEqual(task.results, []);
    assert.equal((await call(itemPath)).item.revision, item.revision);
    assert.equal((await call(itemPath)).item.lastRun.resultId, run.result_id);
    const evidence = await call(library, 201, "POST", { ...draft, sql: "SHOW transaction_read_only", source: origin });
    assert.deepEqual(evidence.item.source, origin);
    const readOnly = await call(`${library}/${evidence.item.id}/run`, 200, "POST");
    assert.equal((await call(`/v1/results/${readOnly.result_id}`)).rows[0][0], "on");
    const exhausted = await call(`${itemPath}/run`, 429, "POST");
    assert.equal(exhausted.error.code, "QUERY_BUDGET_EXCEEDED");
    assert.equal((await call(itemPath)).item.lastRun.errorCode, "QUERY_BUDGET_EXCEEDED");
    const path = join(app.dataDir, "sql-library", session.businessContextScope, `${item.id}.json`);
    await writeFile(path, JSON.stringify({ ...item, sql: "DELETE FROM sales.orders" }));
    assert.equal((await call(`${itemPath}/run`, 400, "POST")).error.details.code, "SQL_FORBIDDEN_STATEMENT");
    await call(itemPath, 204, "DELETE", { baseRevision: item.revision });
    await call(itemPath, 404);
    const auditText = await readFile(join(app.dataDir, "audit", "libraries.ndjson"), "utf8");
    const audit = auditText.trim().split("\n").map(line => JSON.parse(line));
    assert.ok(audit.some(entry => entry.action === "run" && entry.item_id === item.id && entry.result_id === run.result_id && entry.owner_key === adminOwner));
    assert.ok(audit.some(entry => entry.action === "run" && entry.code === "QUERY_BUDGET_EXCEEDED"));
    assert.doesNotMatch(auditText, /SELECT COUNT|fixture-only/);
  } finally {
    for (const target of [server, provider]) if (target?.listening) {
      target.closeAllConnections();
      await new Promise<void>(resolve => target.close(() => resolve()));
    }
    await service?.shutdown();
    await socket.stop();
    await db.close();
    await cleanup(app);
  }
});
