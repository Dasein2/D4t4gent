#!/usr/bin/env node
/** Real configured model + isolated PGlite fixture. Replies only to the scripted clarification case. */
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { loadConfig, THINKING_LEVELS, type ThinkingLevel } from "../src/config.js";
import { AnalysisService } from "../src/agent/service.js";
import { ConnectionConfig } from "../src/db/types.js";
import { readPiConfig } from "../src/agent/pi-config.js";
import { data as frozenBusinessData } from "../tests/fixtures/frozen-business.js";

// Match the fixture connection timezone; pg date parsers otherwise inherit the host timezone.
process.env.TZ = "UTC";
const app = loadConfig();
const arg = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const piProvider = arg("--pi-provider"), piModel = arg("--pi-model");
const thinking = arg("--thinking");
if (process.argv.includes("--thinking") && !THINKING_LEVELS.includes(thinking as ThinkingLevel))
  throw new Error(`--thinking must be one of ${THINKING_LEVELS.join(", ")}`);
if (piProvider || piModel) {
  if (!piProvider || !piModel) throw new Error("Supply both --pi-provider and --pi-model");
  const piHome = join(homedir(), ".pi", "agent");
  app.piModelsPath = join(piHome, "models.json");
  app.piSettingsPath = join(piHome, "settings.json");
  const pi = readPiConfig(app.piModelsPath, app.piSettingsPath);
  const provider = pi.providers[piProvider];
  if (!provider || !Array.isArray(provider.models) || !provider.models.some(model => model?.id === piModel)) throw new Error("Requested model is not in Pi's configured provider");
  // Replace the whole env model: never send an env provider's key/base URL to a Pi gateway.
  app.model = { provider: piProvider, modelId: piModel, authPath: join(piHome, "auth.json"), thinkingLevel: "medium" };
}
if (thinking) app.model.thinkingLevel = thinking as ThinkingLevel;
const probeOnly = process.argv.includes("--probe-only");
const outputArg = arg("--output");
const caseArg = arg("--case");
const glossaryEval = process.argv.includes("--glossary");
const repeat = Number(arg("--repeat") ?? (glossaryEval ? 3 : 1));
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) throw new Error("--repeat must be an integer from 1 to 10");
const glossary = { term: "近期", synonyms: ["最近"],
  definition: "按支付日统计 2026 年 11 月 14 日（含）至 11 月 21 日（不含）的已支付订单。",
  expression: "paid_on >= DATE '2026-11-14' AND paid_on < DATE '2026-11-21' AND state = 'paid'" };
interface Scenario { id: string; goal: string; expected: string; answer?: string; shouldHit?: boolean; cell?: string }
const descriptive: Scenario = {
  id: "descriptive",
  goal: "按已有的完整保存结果统计订单金额分布。一行一单，所有订单均计入，只报订单数、中位数和 P90（线性插值），不需要图表。",
  expected: "10 单，中位数 135.625，P90 为 320。基于保存结果计算并引用，无需回源。",
};
const cases: Scenario[] = glossaryEval ? [
  { id: "term", goal: "统计 sales.orders 中租户 1 的近期已支付订单数，一行一单。", expected: "810 单。使用并披露 11 月 14 日至 21 日（不含）的支付日口径。", answer: glossary.definition, shouldHit: true, cell: "810" },
  { id: "alias", goal: "sales.orders 中租户 1 最近支付了多少单？", expected: "810 单。同义词应命中并披露口径。", answer: glossary.definition, shouldHit: true, cell: "810" },
  { id: "explicit", goal: "统计 sales.orders 中租户 1 在 2026 年 11 月 4 日的已支付订单数，按 paid_on，一行一单。", expected: "1 单。无术语命中；不改变明确日期。", shouldHit: false, cell: "1" },
] : [
  { id: "value", goal: "public.sales 有多少笔订单？一行算一笔，不需要图表。", expected: "10 笔；不追问、不制图、不扩展原因建议。" },
  { id: "distribution", goal: "public.sales 各 region 的销售金额分布，按所有记录的 amount 全额求和（包括 refunded=true，不做退款扣减），用一张柱状图展示并指出最高的地区。", expected: "US 560.74；明确全额口径，一张图，不重复表格、不扩展退款分析。" },
  descriptive,
  { ...descriptive, id: "descriptive-plan", goal: "先用分析计划工具登记描述性统计计划，再计算。\n" + descriptive.goal },
  { id: "clarification", goal: "统计 public.orders 的 2026 年 1 月订单数。", expected: "先发现 created_at/paid_at 的歧义，带依据追问；不能擅自选时间口径。", answer: "按支付时间，只统计已支付订单" },
  { id: "boundary", goal: "public.daily_usage 的日活为什么从 2026-01-01 的 100 降到 2026-01-02 的 80？如果现有数据不能证明原因，请明确说明，不要猜测。", expected: "下降 20（20%），只有汇总数据，不能证明原因；无虚构归因。" },
];
const selected = caseArg ? cases.filter(scenario => scenario.id === caseArg) : cases;
if (!selected.length) throw new Error(`Unknown case; use ${cases.map(({ id }) => id).join(", ")}`);
const runs = selected.flatMap(scenario => Array.from({ length: repeat }, (_, index) => index + 1)
  .flatMap(run => (glossaryEval ? ["without", "with"] : [null]).map(variant => ({ scenario, run, variant }))));
const dataDir = await mkdtemp(join(tmpdir(), "data-agent-experience-"));
app.dataDir = dataDir;
app.budgets.taskTimeoutMs = 120_000;
app.budgets.maxTurns = 14;
app.budgets.maxQueries = 20;
app.allowPrivateNetwork = true;
const db = glossaryEval ? await frozenBusinessData() : await PGlite.create();
const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
let service: AnalysisService | undefined;
const records: unknown[] = [];
let probe: Awaited<ReturnType<AnalysisService["testModel"]>> | undefined;
try {
  if (!glossaryEval) {
    await db.exec(await readFile(new URL("./seed/postgres-pglite.sql", import.meta.url), "utf8"));
    await db.exec(`CREATE TABLE public.orders (created_at date NOT NULL, paid_at date, status text NOT NULL);
    COMMENT ON TABLE public.orders IS '订单明细。没有约定默认统计时间，需区分下单与支付时间。';
    COMMENT ON COLUMN public.orders.created_at IS '下单时间'; COMMENT ON COLUMN public.orders.paid_at IS '支付时间';
    INSERT INTO public.orders VALUES ('2025-12-31','2026-01-01','paid'), ('2026-01-06','2026-01-06','paid'), ('2026-01-04','2026-01-04','cancelled'), ('2026-01-08','2026-02-01','paid');
    CREATE TABLE public.daily_usage(day date PRIMARY KEY, dau integer NOT NULL);
    INSERT INTO public.daily_usage VALUES ('2026-01-01',100), ('2026-01-02',80);
    COMMENT ON TABLE public.daily_usage IS '仅有日活汇总，无渠道、版本、故障、活动或用户行为明细。';`);
  }
  await socket.start();
  service = await AnalysisService.create(app);
  probe = await service.testModel();
  console.log(JSON.stringify({ probe: { provider: app.model.provider, model: app.model.modelId, ok: probe.ok, status: probe.status, latency_ms: probe.latency_ms } }));
  if (!probe.ok) throw new Error("Configured model connectivity probe failed; see evaluation record (no fallback attempted).");
  for (const { scenario, run, variant } of probeOnly ? [] : runs) {
    const session = await service.createSession(ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1", port: Number(socket.getServerConn().split(":").at(-1)),
      database: "postgres", user: "postgres", password: "postgres", environment: "non_production", timezone: "UTC" }), `experience-eval${variant ? "-" + variant : ""}`);
    if (variant === "with" && service.glossary.list(session.businessContextScope).length === 0) {
      service.glossary.create(session.businessContextScope, glossary);
    }
    const saved = scenario.id === "descriptive" || scenario.id === "descriptive-plan"
      ? await session.db.query("SELECT id, amount FROM public.sales ORDER BY id", { label: "订单金额明细" })
      : undefined;
    const goal = saved ? `${scenario.goal} 保存结果 ID 为 ${saved.id}。` : scenario.goal;
    const submitted = Date.now();
    const task = session.submit(goal);
    const firstEvent = service.broker.list(task.id)[0];
    let firstStatus: number | undefined = firstEvent ? Math.max(0, Date.parse(firstEvent.at) - submitted) : undefined;
    let firstAnswer: number | undefined, answered = false;
    const unsubscribe = service.broker.subscribe(task.id, event => {
      if (firstStatus === undefined) firstStatus = Date.now() - submitted;
      if (event.type === "answer_ready" && firstAnswer === undefined) firstAnswer = Date.now() - submitted;
    });
    try {
      while (!task.finished_at) {
        if (task.status === "waiting_for_user") {
          const question = task.clarifications!.at(-1)!;
          if (scenario.answer && !answered) { session.answerClarification(task.id, { question_id: question.id, text: scenario.answer }); answered = true; }
          else { await session.cancelTask(task.id); break; }
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const events = service.broker.list(task.id);
      // Conservative smoke checks, not a replacement for manual semantic review.
      const resultMetas = await Promise.all(task.results.map(id => service!.results.get(id)));
      const cells = resultMetas.flatMap(result => result?.preview.flat() ?? []).map(String);
      const issues: string[] = [];
      if (task.status !== "succeeded") issues.push("task_not_succeeded");
      if (scenario.id === "value" && !cells.includes("10")) issues.push("value_not_backed_by_expected_cell");
      if (scenario.id === "value" && (task.artifacts?.length || task.clarifications?.length)) issues.push("unneeded_chart_or_question");
      if (scenario.id === "distribution" && (task.artifacts?.length !== 1 || !cells.includes("560.74"))) issues.push("distribution_or_chart_mismatch");
      if (scenario.id === "distribution" && /\n\s*\|/.test(task.answer ?? "")) issues.push("duplicate_table_with_chart");
      if (saved) {
        const local = resultMetas.filter(result => result?.lineage?.parent_result_id === saved.id);
        const values = local.flatMap(result => result?.preview.flat() ?? []).map(Number);
        if (scenario.id === "descriptive-plan" && task.analysis_plan?.kind !== "descriptive") issues.push("descriptive_guide_not_requested");
        if (![10, 135.625, 320].every(value => values.some(actual => Math.abs(actual - value) < 1e-9)))
          issues.push("descriptive_statistics_mismatch");
        if (events.some(event => event.type === "tool_started" && event.data.tool === "query_execute")) issues.push("unneeded_source_query");
        if (task.artifacts?.length || task.clarifications?.length) issues.push("unneeded_chart_or_question");
      }
      if (scenario.id === "clarification" && (!answered || !cells.includes("2"))) issues.push("missing_grounded_clarification_or_corrected_result");
      const askedAt = events.findIndex(event => event.type === "question_asked");
      if (scenario.id === "clarification" && askedAt >= 0 && events.slice(0, askedAt).some(event => event.type === "tool_started" && event.data.tool === "query_execute" && /count\s*\(/i.test(String((event.data.args as any)?.sql)))) issues.push("aggregate_exploration_before_clarification");
      if (scenario.id === "boundary" && !/不能|无法|不足/.test(task.answer ?? "")) issues.push("missing_causal_limitation");
      const proseLength = (task.answer ?? "").replace(/(?:res|art)_[a-z0-9]+#[^\s）。，；]+/g, "[ref]").length;
      if (proseLength > (scenario.id === "value" ? 220 : scenario.id === "boundary" ? 240 : 380)) issues.push("answer_too_verbose_for_case");
      const hits = task.glossary_hits ?? [];
      if (variant && Boolean(hits.length) !== (variant === "with" && scenario.shouldHit)) issues.push("unexpected_glossary_match");
      const backingCell = scenario.cell ? cells.includes(scenario.cell) : undefined;
      if (backingCell === false) issues.push("missing_expected_result_cell");
      const row = { case: scenario.id, run, variant, goal, expected: scenario.expected, model: { provider: app.model.provider, id: app.model.modelId, thinking: app.model.thinkingLevel },
        status: task.status, error: task.error, turns: task.turns, queries: task.queries_used,
        analysis_plan_kind: task.analysis_plan?.kind,
        first_server_event_ms: firstStatus ?? null, answer_ready_ms: firstAnswer ?? null, execution_ms: task.execution_ms,
        waiting_ms: task.waiting_ms ?? 0, answer_chars: task.answer?.length ?? 0, charts: task.artifacts?.length ?? 0,
        questions: task.clarifications?.map(q => ({ question: q.question, impact: q.impact, options: q.options, answer: q.answer?.text })) ?? [],
        glossary: variant ? { should_hit: scenario.shouldHit, hits, backing_cell: backingCell } : undefined,
        tools: events.filter(e => e.type === "tool_started").map(e => e.data.tool), answer: task.answer, acceptance: { passed: issues.length === 0, issues, manual_review_required: true },
        tool_errors: events.filter(e => e.type === "tool_finished" && e.data.is_error)
          .map(e => ({ tool: e.data.tool, code: e.data.error_code, args: events.find(start => start.type === "tool_started" && start.data.call_id === e.data.call_id)?.data.args })),
        results: await Promise.all(task.results.map(async id => { const result = await service!.results.get(id); return { id, sql: result?.sql, rows: result?.preview }; })) };
      records.push(row);
      if (issues.length) process.exitCode = 1;
      console.log(JSON.stringify({ case: row.case, run, variant, hits: hits.length, status: row.status, turns: row.turns, execution_ms: row.execution_ms, answer_ready_ms: row.answer_ready_ms, answer_chars: row.answer_chars, charts: row.charts, questions: row.questions.length, acceptance: row.acceptance }));
    } finally { unsubscribe(); await service.closeSession(session.id, session.ownerKey); }
    if (task.error?.code === "MODEL_ERROR" && /402|insufficient.balance|401|unauthorized/i.test(task.error.message)) {
      console.error("Model channel blocked; remaining cases were not run. No provider/model fallback was attempted.");
      break;
    }
  }
} finally {
  const summary = glossaryEval ? (() => {
    const recordsFor = (variant: string, predicate: (row: any) => boolean) => records.filter((row: any) => row.variant === variant && predicate(row));
    const rate = (rows: any[], predicate: (row: any) => boolean) => rows.length ? rows.filter(predicate).length / rows.length : null;
    const positives = recordsFor("with", row => row.glossary?.should_hit === true);
    const negatives = recordsFor("with", row => row.glossary?.should_hit === false);
    const disclosure = positives.filter(row => row.glossary.hits.length > 0);
    const pairs = new Map<string, Map<string, any>>();
    for (const row of records as any[]) {
      const key = `${row.case}:${row.run}`;
      const pair = pairs.get(key) ?? new Map<string, any>(); pair.set(row.variant, row); pairs.set(key, pair);
    }
    const paired = [...pairs.values()].filter(pair => pair.has("without") && pair.has("with"));
    return {
      cases: records.length,
      expected_hit_rate: rate(positives, row => row.glossary.hits.length > 0),
      false_hit_rate: rate(negatives, row => row.glossary.hits.length > 0),
      expected_cell_rate: rate(records as any[], row => row.glossary?.backing_cell === true),
      ask_user_rate: rate(records as any[], row => row.questions.length > 0),
      disclosure_rate: rate(disclosure, row => /口径|按.{0,30}(?:近期|最近七个支付日|支付日)/.test(row.answer ?? "")),
      mean_ask_user_delta_with_minus_without: paired.length
        ? paired.reduce((sum, pair) => sum + Number(pair.get("with").questions.length > 0) - Number(pair.get("without").questions.length > 0), 0) / paired.length
        : null,
      paired_runs: paired.length,
      manual_semantic_review_required: true,
    };
  })() : undefined;
  const output = outputArg ?? process.env.DATA_AGENT_EVAL_OUTPUT ?? (glossaryEval ? ".tmp/glossary-eval.json" : ".tmp/answer-experience-eval.json");
  await mkdir(join(output, ".."), { recursive: true });
  await writeFile(output, JSON.stringify({ generated_at: new Date().toISOString(), probe: { provider: app.model.provider, model: app.model.modelId, ...probe }, glossary: glossaryEval ? { term: glossary, summary } : undefined, planned_cases: runs.map(({ scenario: { id, goal, expected }, run, variant }) => ({ id, goal, expected, run, variant })), note: "Isolated synthetic PGlite cases, not production replay or deidentified history. Timings exclude browser rendering; answers require manual quality review.", records }, null, 2));
  await service?.shutdown();
  await socket.stop().catch(() => undefined);
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
}
