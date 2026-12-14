const FIXTURE = `
CREATE TABLE public.orders(id int PRIMARY KEY, customer_id int NOT NULL, region text NOT NULL, channel text NOT NULL, amount numeric(12,2) NOT NULL, created_at date NOT NULL, status text NOT NULL);
COMMENT ON TABLE public.orders IS '订单主表，一行一单；status=paid 表示已支付。';
INSERT INTO public.orders VALUES
 (1,101,'华东','web',120.50,'2026-01-01','paid'),(2,102,'华东','mobile',80.00,'2026-01-02','paid'),
 (3,103,'华南','web',240.10,'2026-01-03','paid'),(4,101,'华南','partner',310.00,'2026-01-04','paid'),
 (5,104,'华北','web',150.75,'2026-01-05','paid'),(6,102,'华北','mobile',99.99,'2026-01-06','cancelled'),
 (7,105,'华东','web',75.20,'2026-01-07','paid'),(8,103,'华南','partner',410.00,'2026-01-08','paid'),
 (9,104,'华北','web',60.00,'2026-01-09','cancelled'),(10,105,'华东','mobile',185.40,'2026-01-10','paid'),
 (11,101,'华南','web',200.00,'2026-01-11','paid'),(12,102,'华北','partner',90.00,'2026-01-12','paid');
`;
// Opt-in live model regression. Only synthetic records; requires npm run build and a local Pi provider.
import { workerExit } from "../dist/analysis/results.js";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService } from "../dist/agent/service.js";
import { ConnectionConfig } from "../dist/db/types.js";
import { loadConfig } from "../dist/config.js";
import { answerValueRefs } from "../dist/agent/analysis-workflow.js";
import { parseResultValueRef } from "../dist/business/types.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { rm, mkdtemp } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
const log = (kind, info) =>
  console.log("QA " + JSON.stringify({ kind, ...info }));
const failures = [];
let tmp;
let stage = "init",
  db,
  socket,
  svc;
const safeErr = (e) => ({
  code: String(e?.code ?? e?.name ?? "error").slice(0, 40),
  http: /^(\d{3}):/.exec(e?.message ?? "")?.[1],
  at: e?.stack
    ?.split("\n")
    .find((l) => l.includes("file:///app/"))
    ?.slice(0, 100),
});
try {
  tmp = await mkdtemp(join(tmpdir(), "d4-flash-"));
  const app = loadConfig();
  const pi = join(homedir(), ".pi", "agent");
  Object.assign(app, {
    dataDir: tmp,
    analysisWorkspace: true,
    analysisSkills: true,
    presentation: true,
    uiEvents: true,
    leanTools: true,
    pythonSandbox: undefined,
    piModelsPath: join(pi, "models.json"),
    piSettingsPath: join(pi, "settings.json"),
    model: {
      provider: process.argv[2] || "国产-envision",
      modelId: "deepseek-v4.1-flash-1017",
      authPath: join(pi, "auth.json"),
      thinkingLevel: "off",
    },
  });
  app.adminPassword = randomUUID() + randomUUID();
  app.allowPrivateNetwork = true;
  app.measureTools = true;
  app.budgets.maxTurns = 10;
  app.budgets.maxQueries = 18;
  app.budgets.taskTimeoutMs = 115000;
  app.budgets.queryTimeoutMs = 10000;
  stage = "config";
  svc = await AnalysisService.create(app);
  const v = svc.modelView();
  assert.equal(v.model_id, "deepseek-v4.1-flash-1017");
  assert.ok(v.ready);
  log("config", {
    id: v.model_id,
    provider: v.provider,
    api: v.api,
    thinking: v.thinking_level,
    max: v.max_tokens,
    lean: app.leanTools,
  });
  stage = "probe";
  const test = await svc.testModel();
  log("probe", { ok: test.ok, http: test.status, ms: test.latency_ms });
  if (!test.ok) throw new Error("probe");
  stage = "fixture";
  db = await PGlite.create();
  await db.exec(FIXTURE);
  socket = new PGLiteSocketServer({
    db,
    host: "127.0.0.1",
    port: 0,
    maxConnections: 6,
  });
  await socket.start();
  const owner = "account/isolated-eval";
  const config = ConnectionConfig.parse({
    engine: "postgres",
    host: "127.0.0.1",
    port: Number(socket.getServerConn().split(":").at(-1)),
    database: "postgres",
    user: "postgres",
    password: "fixture",
    environment: "non_production",
    timezone: "UTC",
  });
  const create = () => svc.createSession(config, owner);
  const run = async (s, id, goal, options) => {
    stage = id;
    const start = Date.now();
    const t = s.submit(goal, options);
    let first;
    const stop = svc.broker.subscribe(t.id, (e) => {
      if (e.type === "ui_message") first ??= Date.now() - start;
    });
    while (!t.finished_at) {
      if (t.status === "waiting_for_user") {
        await s.cancelTask(t.id);
        break;
      }
      await wait(75);
    }
    stop();
    const events = svc.broker.list(t.id),
      calls = events.filter((e) => e.type === "tool_finished");
    const refs = [...new Set(answerValueRefs(t.answer ?? ""))];
    const cells = [];
    for (const ref of refs.slice(0, 16)) {
      const cell = parseResultValueRef(ref);
      if (!cell) continue;
      const meta = await svc.results.get(cell.id);
      if (meta?.sessionId !== s.id) continue;
      const page = await svc.results.read(cell.id, cell.row, 1, 200);
      if (page?.rows[0])
        cells.push([
          cell.row,
          cell.column,
          String(page.rows[0][cell.column]).slice(0, 48),
        ]);
    }
    const expected = {
      count: [12],
      dashboard: [1160.1, 461.1, 240.75],
      reuse: [1621.2],
      resume: [1621.2],
      statistics: [12, 135.625, 303.01],
    };
    const ok =
      id === "worker-fault"
        ? t.status === "incomplete" &&
          t.error?.code === "COMPUTATION_INCOMPLETE" &&
          !t.queries_used
        : t.status === "succeeded" &&
          expected[id].every((value) =>
            cells.some((cell) => Math.abs(Number(cell[2]) - value) < 1e-9),
          ) &&
          (id !== "dashboard" || t.surface_id) &&
          (!["resume", "reuse"].includes(id) ||
            (!t.source_requests?.source_select?.count &&
              t.deliveries?.local?.length)) &&
          (id !== "statistics" || !!t.analysis_review);
    if (!ok) failures.push(id);
    const result = {
      id,
      worker_reason: t.deliveries?.worker_reason,
      ok: Boolean(ok),
      evidence: t.evidence_status,
      status: t.status,
      err: t.error ? safeErr(t.error) : null,
      review: t.analysis_review?.status,
      ms: t.execution_ms,
      turns: t.turns,
      tools: calls.map((e) =>
        [e.data.tool, e.data.error_code].filter(Boolean).join(":"),
      ),
      selects: t.source_requests?.source_select?.count ?? 0,
      usage: t.usage,
      footprint: t.tool_footprint?.map((p) => [
        p.count,
        p.schema_bytes,
        p.output_limit,
      ]),
      events: events
        .map((e) => e.type)
        .filter((n) =>
          [
            "answer_ready",
            "ui_ready",
            "ui_error",
            "ui_message",
            "dataset_ready",
          ].includes(n),
        ),
      first,
      refs: refs.length,
      cells,
      view: !!t.surface_id,
      answer: (t.answer ?? "")
        .replace(/res_[a-z0-9]+#row=\d+&col=\d+/g, "[ref]")
        .slice(0, 380),
    };
    log("task", result);
    return t;
  };
  let s = await create();
  const a = await run(
    s,
    "count",
    "public.orders 一共有多少笔订单？一行算一笔，不需要图表。请标注精确的结果来源。",
  );
  await svc.closeSession(s.id, owner);
  if (a.status === "failed" && a.error?.code === "MODEL_ERROR")
    throw new Error("upstream");
  s = await create();
  const b = await run(
    s,
    "dashboard",
    "按地区汇总 public.orders 中 status=paid 的 amount 总额，按金额降序。请做一个有地区筛选、最高地区指标、柱状图和明细表的交互式仪表板，列出三个地区的金额和准确的证据。",
  );
  if (b.surface_id) {
    stage = "filter";
    try {
      const before = await svc.readPresentation(b.id, owner);
      const spec = svc.history.presentation(b.id, owner).spec;
      const control = spec.components.find((c) => c.component === "Select");
      const base = s.db.snapshot().queries.used;
      const n = s.listTasks().length;
      const request = {
        action: "filter",
        surface_id: b.surface_id,
        revision: before.revision,
        idempotency_key: "filter-qa-01",
        component_id: control?.id,
        value: "华东",
      };
      const after = await svc.interactPresentation(b.id, owner, request);
      const replay = await svc.interactPresentation(b.id, owner, request);
      const read = await svc.readPresentation(b.id, owner);
      assert.equal(read.view.filters[control.id], "华东");
      assert.ok(replay.replayed);
      assert.equal(s.db.snapshot().queries.used, base);
      assert.equal(s.listTasks().length, n);
      log("filter", {
        components: spec.components.map((c) => c.component),
        before: before.revision,
        after: after.revision,
        replay: replay.replayed,
        filter: read.view.filters[control.id],
        queries: s.db.snapshot().queries.used - base,
        newTasks: s.listTasks().length - n,
      });
    } catch (e) {
      failures.push("filter");
      log("filterError", safeErr(e));
    }
  }
  if (b.results.length && b.status === "succeeded")
    await run(
      s,
      "reuse",
      "只用上一轮已保存的各地区已支付金额结果，不要重新查询源库。金额最高的两个地区合计多少？请用本地计算保存合计并标注精确来源。",
    );
  else failures.push("reuse");
  await svc.closeSession(s.id, owner);
  s = await create();
  await run(
    s,
    "statistics",
    "请先按需加载 statistical-analysis 专业 Skill。使用 public.orders 所有订单的 amount，一行一单，计算总笔数、中位数和 P90（连续线性插值），各项标明精确引用。无需图表。",
  );
  await svc.closeSession(s.id, owner);
  // Inject one worker failure in this throwaway session only. The model, recovery and subsequent calculation are live.
  s = await create();
  const source = await s.db.query(
    "SELECT region,sum(amount) AS total FROM public.orders WHERE status='paid' GROUP BY region ORDER BY total DESC",
  );
  const sql = s.db.resultSql,
    compute = s.db.resultCompute;
  let attempts = 0;
  s.db.resultSql = s.db.resultCompute = async () => {
    attempts++;
    throw workerExit(null, "SIGKILL", true, false);
  };
  const failed = await run(
    s,
    "worker-fault",
    "仅用已保存结果 " +
      source.id +
      "（region, total），不要回源。请用 result_transform 本地计算并保存金额最高两个地区的合计，标注结果引用。",
  );
  s.db.resultSql = sql;
  s.db.resultCompute = compute;
  if (attempts !== 1) failures.push("worker-attempts");
  if (failed.status === "incomplete" && failed.results.length)
    await run(
      s,
      "resume",
      "仅使用已保存的结果继续完成原问题，缺少数据时说明限制。",
      { context: { reply_to: failed.id, recovery: "continue" } },
    );
  else failures.push("resume");
  await svc.closeSession(s.id, owner);
  log("end", { ok: !failures.length, failures });
  if (failures.length) process.exitCode = 1;
} catch (e) {
  log("failure", { stage, ...safeErr(e) });
  process.exitCode = 1;
} finally {
  await svc?.shutdown().catch(() => {});
  await socket?.stop().catch(() => {});
  await db?.close().catch(() => {});
  if (tmp) await rm(tmp, { recursive: true, force: true });
}
