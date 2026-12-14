import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService } from "../src/agent/service.js";
import { HistoryStore } from "../src/agent/history.js";
import { ConnectionConfig } from "../src/db/types.js";
import { SkillLoadRequest, SkillRegistry, TaskSkills } from "../src/skills/registry.js";
import { cleanup, testConfig, until } from "./support.js";

it("packages six versioned skills with hashed text and rejects unregistered selectors or modified assets", async () => {
  const registry = await SkillRegistry.load();
  for (const id of ["data-analysis", "business-analysis", "statistical-analysis", "data-validation", "data-visualization", "generative-ui"]) {
    assert.match(registry.prompt, new RegExp(id));
    assert.equal(registry.resource(id, "main").version, id === "statistical-analysis" ? "1.2.0" : ["business-analysis", "data-validation", "data-visualization"].includes(id) ? "1.1.0" : "1.0.0");
  }
  assert.ok(!SkillLoadRequest.safeParse({ id: "data-analysis", resource: "../../secret" }).success);
  assert.throws(() => registry.resource("data-analysis", "protocol"), { code: "SKILL_NOT_FOUND" });
  const app = await testConfig();
  try {
    const copy = join(app.dataDir, "skills");
    await cp(new URL("../skills", import.meta.url), copy, { recursive: true });
    await writeFile(join(copy, "data-analysis", "SKILL.md"), "Unsigned replacement");
    await assert.rejects(SkillRegistry.load(copy), /does not match its manifest/);
  } finally {
    await cleanup(app);
  }
});

it("accounts for skill resources per task and writes audit receipts without resource bodies", async () => {
  const app = await testConfig();
  const registry = await SkillRegistry.load();
  const dir = join(app.dataDir, "audit");
  const identity = { ownerKey: "account/internal", sessionId: "sess_skills", taskId: "task_one" };
  try {
    const task = new TaskSkills(registry, identity, dir);
    const receipt = await task.load("first", { id: "statistical-analysis" });
    assert.ok(receipt.bytes > 0);
    assert.match(task.body("first")!, /confidence intervals/);
    const repeated = await task.load("repeat", { id: "statistical-analysis" });
    assert.equal(repeated.bytes, 0);
    assert.equal(repeated.reused, true);
    assert.equal(task.body("repeat"), undefined);
    await task.load("second", { id: "statistical-analysis", resource: "exact-percentile" });
    await task.load("third", { id: "data-validation" });
    await assert.rejects(task.load("fourth", { id: "generative-ui" }), { code: "SKILL_BUDGET_EXCEEDED" });
    await assert.rejects(task.load("bad", { id: "statistical-analysis", resource: "repo-secret" }), { code: "SKILL_NOT_FOUND" });
    const next = new TaskSkills(registry, { ...identity, taskId: "task_two" }, dir);
    assert.equal((await next.load("first", { id: "generative-ui" })).reused, false);
    const log = await readFile(join(dir, "skill-loads.ndjson"), "utf8");
    assert.match(log, /SKILL_BUDGET_EXCEEDED/);
    assert.match(log, /"sha256":"[a-f0-9]{64}"/);
    assert.doesNotMatch(log, /percentile_cont|confidence intervals/i);
  } finally {
    await cleanup(app);
  }
});

it("projects requested skills into live Pi tool results only and preserves session version pins", async () => {
  const app = await testConfig();
  app.analysisSkills = true;
  app.analysisWorkspace = true;
  app.budgets.taskTimeoutMs = 15_000;
  const db = await PGlite.create();
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
  const captures: { tools?: { function: { name: string } }[]; messages: object[] }[] = [];
  const stages = [
    { name: "workspace_list", args: { section: "datasets" } },
    { name: "analysis_plan", args: { kind: "descriptive", delivery: "answer", scope_status: "ready", metric: "fixture", definition_basis: "the user requested a methodological answer" } },
    { name: "skill_load", args: { id: "statistical-analysis" } },
    { name: "skill_load", args: { id: "statistical-analysis", resource: "exact-percentile" } },
    { name: "analysis_review", args: { status: "limited", refs: [], limitations: ["The user requested a method without running statistics."] } },
  ];
  const model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    captures.push(JSON.parse(raw));
    const call = stages[captures.length - 1];
    const delta = call ? { role: "assistant", tool_calls: [{
      index: 0, id: `call_${captures.length}`, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    }] } : { role: "assistant", content: "The method is documented." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    function write(choice: object) {
      res.write(`data: ${JSON.stringify({ id: "skills-fixture", model: "skills-test", choices: [choice] })}\n\n`);
    }
    write({ index: 0, delta, finish_reason: null });
    write({ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" });
    res.end("data: [DONE]\n\n");
  });
  let service: AnalysisService | undefined;
  try {
    await socket.start();
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const address = model.address();
    assert.ok(address && typeof address !== "string");
    app.model = { provider: "skills-test", modelId: "skills-test", api: "openai-completions", apiKey: "test-fixture",
      thinkingLevel: "off", baseUrl: `http://127.0.0.1:${address.port}/v1` };
    const config = ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1", port: Number(socket.getServerConn().split(":").at(-1)),
      database: "postgres", user: "postgres", password: "test-fixture", environment: "non_production" });
    const owner = "account/skills-test";
    service = await AnalysisService.create(app);
    const session = await service.createSession(config, owner);
    const task = session.submit("Document the methodology without querying.");
    await until(() => Boolean(task.finished_at), 18_000);
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.equal(task.queries_used, 0);
    const names = captures[0]?.tools?.map(tool => tool.function.name) ?? [];
    assert.ok(names.includes("skill_load") && names.includes("workspace_list"));
    assert.ok(!names.some(name => /^(read|bash|edit|write|mcp__.*)$/.test(name)));
    assert.match(JSON.stringify(captures[0]?.messages), /Installed analysis skills/);
    assert.doesNotMatch(JSON.stringify(captures.slice(0, 3)), /Descriptive statistics guide|unit of independence|Exact percentile on saved rows/);
    assert.match(JSON.stringify(captures[3]?.messages), /unit of independence/);
    assert.match(JSON.stringify(captures[4]?.messages), /Exact percentile on saved rows/);
    assert.doesNotMatch(JSON.stringify(session.unsubscribeAll(task.id)), /unit of independence|Exact percentile on saved rows/);
    const follow = session.submit("A separate direct answer.");
    await until(() => Boolean(follow.finished_at), 18_000);
    assert.equal(follow.status, "succeeded");
    assert.doesNotMatch(JSON.stringify(captures.at(-1)?.messages), /unit of independence|Exact percentile on saved rows/);
    const ledger = await readFile(join(app.dataDir, "audit", "skill-loads.ndjson"), "utf8");
    assert.equal(ledger.trim().split("\n").length, 2);
    assert.doesNotMatch(ledger, /unit of independence|Exact percentile on saved rows/);

    await service.shutdown();
    const restored = new HistoryStore(join(app.dataDir, "history"));
    const previous = restored.getSession(session.id, owner).snapshot;
    restored.saveSession(owner, { ...previous, skills_revision: "different-package-revision" });
    service = await AnalysisService.create(app);
    const reopened = await service.createSession(config, owner, session.id);
    assert.ok(reopened.effectiveTools.some(tool => tool.name === "workspace_list"));
    assert.ok(!reopened.effectiveTools.some(tool => tool.name === "skill_load"));
    assert.equal(service.history.getSession(reopened.id, owner).snapshot.skills_revision, "different-package-revision");
  } finally {
    model.closeAllConnections();
    if (model.listening) await new Promise<void>(resolve => model.close(() => resolve()));
    await service?.shutdown();
    await socket.stop().catch(() => undefined);
    await db.close();
    await cleanup(app);
  }
});
