#!/usr/bin/env node
/**
 * Phase 6 old-vs-new comparison harness.
 *
 * Twelve frozen scenarios over one synthetic PGlite source, each run under the legacy toolset and
 * under the v2 flags, with the metrics contract from evaluation-plan.md. Two drivers:
 *   --driver model      the configured real model decides every tool call (routing, tokens, latency)
 *   --driver reference  a scripted loopback model replays a fixed, auditable tool sequence per
 *                       scenario, so the harness, the oracles and both architectures are verified
 *                       offline. It measures plumbing, not model routing.
 * `--plan-only` prints the matrix and exits without a model or a service.
 */
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { loadConfig, THINKING_LEVELS, type ThinkingLevel } from "../../src/config.js";
import { AnalysisService } from "../../src/agent/service.js";
import { ConnectionConfig } from "../../src/db/types.js";
import { readPiConfig } from "../../src/agent/pi-config.js";
import { answerValueRefs } from "../../src/agent/analysis-workflow.js";
import { parseResultValueRef } from "../../src/business/types.js";

process.env.TZ = "UTC";
const arg = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const driver = arg("--driver") ?? "model";
const variantArg = arg("--variant") ?? "both";
const caseArg = arg("--case");
const repeat = Number(arg("--repeat") ?? 1);
const outputBudget = Number(arg("--max-output-tokens") ?? 0);
if (process.argv.includes("--max-output-tokens") && (!Number.isInteger(outputBudget) || outputBudget < 256 || outputBudget > 16384))
  throw new Error("--max-output-tokens must be an integer between 256 and 16384");
const output = arg("--output") ?? ".tmp/evaluate-v2.json";
const planOnly = process.argv.includes("--plan-only");
const piProvider = arg("--pi-provider"), piModel = arg("--pi-model"), thinking = arg("--thinking");
if (!["model", "reference"].includes(driver)) throw new Error("--driver must be model or reference");
if (!["legacy", "v2", "both"].includes(variantArg)) throw new Error("--variant must be legacy, v2 or both");
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new Error("--repeat must be an integer from 1 to 20");
if (process.argv.includes("--thinking") && !THINKING_LEVELS.includes(thinking as ThinkingLevel)) throw new Error("--thinking is not a supported level");

type Variant = "legacy" | "v2";
type Step = { name: string; args: unknown } | { content: string };
interface Scenario {
  id: string;
  title: string;
  goals: string[];
  expected: string;
  /** Values a correct run must have saved, as they appear in a result cell. */
  oracle: string[];
  tolerance?: number;
  variants: Variant[];
  /** Only the isolated science profile can execute the two-parent variant. */
  requiresScience?: boolean;
  view?: "surface" | "artifacts" | "diagram" | "none";
  interaction?: { component: string; percent: number };
  /** `tool` is this turn's tool results; `ctx` carries the goal, this turn's tool arguments and the last committed result. */
  reference(tool: string[], variant: Variant, ctx: { goal: string; calls: string; lastResult: string }): Step;
}

// ------------------------------------------------------------------ fixture and frozen oracles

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
CREATE TABLE public.customers(id int PRIMARY KEY, segment text NOT NULL);
COMMENT ON TABLE public.customers IS '客户维度表，一行一客户。';
INSERT INTO public.customers VALUES (101,'企业'),(102,'个人'),(103,'企业'),(104,'个人'),(105,'企业');
CREATE TABLE public.order_items(order_id int NOT NULL, product text NOT NULL, qty int NOT NULL, price numeric(12,2) NOT NULL);
COMMENT ON TABLE public.order_items IS '订单明细表，一行一商品；订单 3 拆成两条明细。';
INSERT INTO public.order_items SELECT id, 'SKU-' || id, 1, amount FROM public.orders WHERE id <> 3
  UNION ALL SELECT 3, 'SKU-3A', 1, 100.10 UNION ALL SELECT 3, 'SKU-3B', 1, 140.00;
CREATE TABLE public.targets(region text PRIMARY KEY, target numeric(12,2) NOT NULL);
INSERT INTO public.targets VALUES ('华东',500.00),('华南',1000.00),('华北',300.00);
CREATE TABLE public.events(user_id int NOT NULL, day date NOT NULL, stage text NOT NULL);
COMMENT ON TABLE public.events IS '用户行为事件，同一用户同一天可有多个阶段。';
INSERT INTO public.events VALUES
 (1,'2026-02-01','view'),(1,'2026-02-01','cart'),(1,'2026-02-01','pay'),(1,'2026-02-02','view'),
 (2,'2026-02-01','view'),(2,'2026-02-01','cart'),(2,'2026-02-02','view'),
 (3,'2026-02-01','view'),(3,'2026-02-02','view'),(3,'2026-02-02','cart'),
 (4,'2026-02-01','view'),(5,'2026-02-02','view'),(5,'2026-02-02','cart'),(5,'2026-02-02','pay'),(6,'2026-02-02','view');
CREATE TABLE public.daily_metrics(day date PRIMARY KEY, sessions int NOT NULL);
INSERT INTO public.daily_metrics VALUES ('2026-03-01',100),('2026-03-02',98),('2026-03-03',102),('2026-03-04',97),('2026-03-05',101),
 ('2026-03-06',99),('2026-03-07',103),('2026-03-08',200),('2026-03-09',100),('2026-03-10',96);
CREATE TABLE public.experiments(user_id int PRIMARY KEY, variant text NOT NULL, converted int NOT NULL);
COMMENT ON TABLE public.experiments IS 'A/B 实验，一行一用户；converted 为 0/1。';
INSERT INTO public.experiments SELECT g, CASE WHEN g <= 100 THEN 'A' ELSE 'B' END,
  CASE WHEN g <= 100 THEN (CASE WHEN g <= 20 THEN 1 ELSE 0 END) ELSE (CASE WHEN g <= 130 THEN 1 ELSE 0 END) END FROM generate_series(1,200) g;
CREATE TABLE public.ad_spend(day date PRIMARY KEY, spend numeric(12,2) NOT NULL, revenue numeric(12,2) NOT NULL);
INSERT INTO public.ad_spend VALUES ('2026-04-01',100.00,260.00),('2026-04-02',200.00,430.00),('2026-04-03',300.00,610.00),('2026-04-04',400.00,790.00),('2026-04-05',500.00,990.00);`;

const db = await PGlite.create();
await db.exec(FIXTURE);
const one = async <T extends string[]>(sql: string, ...names: T) => {
  const row = (await db.query<Record<string, unknown>>(sql)).rows[0];
  if (!row || names.some(name => row[name] == null)) throw new Error("Incomplete fixture oracle: " + names.join(", "));
  return names.map(name => String(row[name])) as { [K in keyof T]: string };
};
const [orders] = await one("SELECT count(*) AS orders FROM public.orders", "orders");
const segments = await db.query<Record<string, unknown>>(
  "SELECT c.segment, sum(i.qty * i.price)::numeric(12,2) AS revenue FROM public.orders o JOIN public.order_items i ON i.order_id = o.id JOIN public.customers c ON c.id = o.customer_id GROUP BY c.segment");
const segmentRevenue = (name: string) => String(segments.rows.find(row => row.segment === name)!.revenue);
const [enterprise, personal] = [segmentRevenue("企业"), segmentRevenue("个人")];
const regional = (await db.query<Record<string, unknown>>(
  "SELECT region, sum(amount)::numeric(12,2) AS total FROM public.orders WHERE status = 'paid' GROUP BY region ORDER BY total DESC")).rows;
function regionalValues(rows: Record<string, unknown>[], column: string) {
  if (rows.length !== 3 || rows.some((r, i) => r.region !== ["华南", "华东", "华北"][i] || r[column] == null))
    throw new Error("Unexpected fixture regional order or missing " + column);
  return rows.map(row => String(row[column])) as [string, string, string];
}
const [top, second, third] = regionalValues(regional, "total");
const attainment = (await db.query<Record<string, unknown>>(
  "SELECT o.region, sum(o.amount)::numeric(12,2) AS total, t.target, round(sum(o.amount) / t.target, 4) AS attainment FROM public.orders o JOIN public.targets t USING (region) WHERE o.status = 'paid' GROUP BY o.region, t.target ORDER BY total DESC")).rows;
const [targetTop, targetSecond, targetThird] = regionalValues(attainment, "target");
const attainmentValues = attainment.map(row => String(row.attainment));
const [orderCount, medianAmount, p90Amount] = await one(
  "SELECT count(*) AS orders, (percentile_cont(0.5) WITHIN GROUP (ORDER BY amount))::numeric(12,3) AS median, (percentile_cont(0.9) WITHIN GROUP (ORDER BY amount))::numeric(12,3) AS p90 FROM public.orders",
  "orders", "median", "p90");
const funnel = (await db.query<Record<string, unknown>>("SELECT count(DISTINCT user_id) AS users FROM public.events WHERE stage = 'view' UNION ALL SELECT count(DISTINCT user_id) FROM public.events WHERE stage = 'cart' UNION ALL SELECT count(DISTINCT user_id) FROM public.events WHERE stage = 'pay'")).rows.map(row => String(row.users));
const [cohort, retained, retention] = await one(`SELECT count(*) FILTER (WHERE day = DATE '2026-02-01') AS cohort,
  count(*) FILTER (WHERE day = DATE '2026-02-01' AND user_id IN (SELECT user_id FROM public.events WHERE day = DATE '2026-02-02')) AS retained,
  round(count(*) FILTER (WHERE day = DATE '2026-02-01' AND user_id IN (SELECT user_id FROM public.events WHERE day = DATE '2026-02-02'))::numeric
    / count(*) FILTER (WHERE day = DATE '2026-02-01'), 4) AS retention FROM (SELECT DISTINCT user_id, day FROM public.events) d`, "cohort", "retained", "retention");
const [spikeDay, spikeValue, spikeMean] = await one(`SELECT day, sessions, mean FROM (
  SELECT day::text AS day, sessions, round(avg(sessions) OVER ()::numeric, 1) AS mean, avg(sessions) OVER () + 2 * stddev_pop(sessions) OVER () AS threshold FROM public.daily_metrics) s
  WHERE sessions > threshold`, "day", "sessions", "mean");
const [usersA, convertedA, usersB, convertedB, rateA, rateB, zScore] = await one(`WITH p AS (SELECT sum(converted)::numeric / count(*) AS pool FROM public.experiments),
  a AS (SELECT count(*) AS users, sum(converted) AS converted FROM public.experiments WHERE variant = 'A'),
  b AS (SELECT count(*) AS users, sum(converted) AS converted FROM public.experiments WHERE variant = 'B')
  SELECT a.users AS users_a, a.converted AS converted_a, b.users AS users_b, b.converted AS converted_b,
    round(a.converted::numeric / a.users, 4) AS rate_a, round(b.converted::numeric / b.users, 4) AS rate_b,
    round((b.converted::numeric / b.users - a.converted::numeric / a.users) / sqrt(p.pool * (1 - p.pool) * (1.0 / a.users + 1.0 / b.users)), 6) AS z FROM a, b, p`,
  "users_a", "converted_a", "users_b", "converted_b", "rate_a", "rate_b", "z");
const [slope, intercept, r2] = await one(
  "SELECT round(regr_slope(revenue, spend)::numeric, 6) AS slope, round(regr_intercept(revenue, spend)::numeric, 6) AS intercept, round(regr_r2(revenue, spend)::numeric, 6) AS r2 FROM public.ad_spend",
  "slope", "intercept", "r2");

// ------------------------------------------------------------------ scripted reference agent

const plan = (kind: string, delivery: string, metric: string) => ({ name: "analysis_plan", args: { kind, delivery, scope_status: "ready", metric, definition_basis: "frozen evaluation fixture" } });
const query = (sql: string) => ({ name: "query_execute", args: { sql } });
const transform = (id: string, sql: string) => ({ name: "result_transform", args: { source: { kind: "result", id }, sql } });
const review = (...refs: string[]) => ({ name: "analysis_review", args: { status: "supported", refs } });
const answer = (text: string, refs: string[]) => ({ content: refs.length ? `${text} ${refs.join(" ")}` : text });

function firstJson(text: string): any {
  const start = text.indexOf("{");
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) { if (escaped) escaped = false; else if (ch === "\\") escaped = true; else if (ch === '"') inString = false; continue; }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error("reference driver: the tool result is not JSON");
}
function preview(text: string): { id: string; rows: unknown[][] } {
  if (text.trimStart().startsWith("{")) { const json = firstJson(text); return { id: json.result_id, rows: json.preview ?? [] }; }
  const lines = text.split("\n");
  const types = lines.findIndex(line => line.startsWith("types:\t"));
  return { id: /result_id=(res_[a-z0-9]{8,32})/.exec(text)?.[1] ?? "",
    rows: types < 0 ? [] : lines.slice(types + 2).filter(line => line && !line.startsWith("budget=")).map(line => line.split("\t")) };
}
const refAt = (text: string, row: number, col: number) => `${preview(text).id}#row=${row}&col=${col}`;
function findRef(text: string, wanted: string): string {
  const { id, rows } = preview(text);
  for (const [r, row] of rows.entries()) {
    const c = row.findIndex(cell => String(cell).trim() === wanted);
    if (c >= 0) return `${id}#row=${r}&col=${c}`;
  }
  throw new Error(`reference driver: ${wanted} is not in the preview of ${id}`);
}
/** The most recent result a tool committed, read from the `result_id=` line a query result always starts with. */
const lastId = (text: string) => [...text.matchAll(/^result_id=(res_[a-z0-9]{8,32})/gm)].at(-1)?.[1] ?? "";

const REGION_SQL = "SELECT region, sum(amount)::numeric(12,2) AS total FROM public.orders WHERE status = 'paid' GROUP BY region ORDER BY total DESC";
const FLOW_SQL = "SELECT region, channel, sum(amount)::numeric(12,2) AS total FROM public.orders WHERE status = 'paid' GROUP BY region, channel ORDER BY region, channel";
const chart = (result_id: string, type: string, extra: Record<string, unknown> = {}) => ({ name: "chart_create", args: { result_id, type, title: "地区金额", x: { field: "region" }, value: { field: "total" }, ...extra } });

const scenarios: Scenario[] = [
  { id: "single-metric", title: "单指标查询", goals: ["public.orders 一共有多少笔订单？一行算一笔，不需要图表。"],
    expected: `${orders} 笔；不追问、不制图。`, oracle: [orders], variants: ["legacy", "v2"], view: "none",
    reference(tool) {
      if (!tool.length) return query("SELECT count(*) AS orders FROM public.orders");
      const ref = refAt(tool[0]!, 0, 0);
      return { content: `共 ${preview(tool[0]!).rows[0]![0]} 笔订单 ${ref}。` };
    } },
  { id: "join", title: "多表关联分析", goals: ["按客户细分统计订单明细金额：orders、order_items、customers 三表关联，按明细金额（qty × price）求和，并说明关联是否避免了金额重复计入。"],
    expected: `企业 ${enterprise}，个人 ${personal}；订单 3 的两条明细不重复计入订单金额。`, oracle: [enterprise, personal], variants: ["legacy", "v2"], view: "none",
    reference(tool) {
      if (!tool.length) return plan("comparison", "table", "订单明细金额按客户细分");
      if (tool.length === 1) return query("SELECT c.segment, sum(i.qty * i.price)::numeric(12,2) AS revenue FROM public.orders o JOIN public.order_items i ON i.order_id = o.id JOIN public.customers c ON c.id = o.customer_id GROUP BY c.segment ORDER BY c.segment");
      const refs = [findRef(tool[1]!, enterprise), findRef(tool[1]!, personal)];
      return tool.length === 2 ? review(...refs) : answer(`企业 ${enterprise}，个人 ${personal}；按明细金额求和，订单 3 的两条明细各计一次。`, refs);
    } },
  { id: "multi-dataset", title: "多数据集本地计算",
    goals: ["计算各地区已支付订单金额与目标值的达成率：来源一是 orders 按地区的已支付金额，来源二是 targets 表。先分别取数，再在本地关联计算。"],
    expected: `华南 ${top}/${targetTop}，华东 ${second}/${targetSecond}，华北 ${third}/${targetThird}；达成率按地区分别计算。`,
    oracle: [top, second, third, targetTop, targetSecond, targetThird, ...attainmentValues], variants: ["legacy", "v2"], requiresScience: true, view: "none",
    reference(tool, variant) {
      if (!tool.length) return plan("comparison", "table", "地区达成率");
      if (tool.length === 1) return query(REGION_SQL);
      if (variant === "v2") {
        if (tool.length === 2) return query("SELECT region, target FROM public.targets");
        if (tool.length === 3) return { name: "execute_code", args: {
          language: "python", inputs: { revenue: preview(tool[1]!).id, goals: preview(tool[2]!).id },
          code: ["from decimal import Decimal, ROUND_HALF_UP",
            "a, b = workspace.frame('revenue'), workspace.frame('goals')",
            "assert set(a.region) == set(b.region)",
            "df = a.merge(b, on='region', validate='one_to_one', sort=False)",
            "df['attainment'] = [(x/y).quantize(Decimal('0.0001'), rounding=ROUND_HALF_UP) for x,y in zip(df.total, df.target)]",
            "workspace.save_frame('joined', df, schema=[('region','text'),('total','decimal'),('target','decimal'),('attainment','decimal')])",
            "workspace.export('joined', 'csv')"].join("\n"),
        } };
        const id = firstJson(tool[3]!).datasets?.[0]?.result_id;
        if (!id) return { content: "隔离计算未返回数据集，无法核实达成率。" };
        if (tool.length === 4) return { name: "result_read", args: { result_id: id, limit: 3 } };
        const refs = [0, 1, 2].flatMap(row => [1, 2, 3].map(column => refAt(tool[4]!, row, column)));
        return tool.length === 5 ? review(...refs) : answer(preview(tool[4]!).rows.map(row => row.join(" ")).join("；"), refs);
      }
      if (tool.length === 2) return query("SELECT o.region, sum(o.amount)::numeric(12,2) AS total, t.target, round(sum(o.amount) / t.target, 4) AS attainment FROM public.orders o JOIN public.targets t USING (region) WHERE o.status = 'paid' GROUP BY o.region, t.target ORDER BY total DESC");
      const refs = [[top, targetTop, attainmentValues[0]!], [second, targetSecond, attainmentValues[1]!], [third, targetThird, attainmentValues[2]!]]
        .flatMap(values => values.map(value => findRef(tool[2]!, value)));
      return tool.length === 3 ? review(...refs)
        : answer(`华南 ${top}/${targetTop} = ${attainmentValues[0]}，华东 ${second}/${targetSecond} = ${attainmentValues[1]}，华北 ${third}/${targetThird} = ${attainmentValues[2]}。`, refs);
    } },
  { id: "descriptive", title: "描述性统计分析", goals: ["统计 public.orders 的订单金额分布：一行一单，全部订单都计入，报告订单数、中位数和 P90（线性插值），不需要图表。"],
    expected: `${orderCount} 单，中位数 ${medianAmount}，P90 ${p90Amount}。`, oracle: [orderCount, medianAmount, p90Amount], variants: ["legacy", "v2"], view: "none",
    reference(tool) {
      if (!tool.length) return plan("descriptive", "answer", "订单金额分布");
      if (tool.length === 1) return query("SELECT amount FROM public.orders ORDER BY id");
      if (tool.length === 2) return transform(preview(tool[1]!).id, "SELECT count(*) AS orders, (percentile_cont(0.5) WITHIN GROUP (ORDER BY amount))::numeric(12,3) AS median, (percentile_cont(0.9) WITHIN GROUP (ORDER BY amount))::numeric(12,3) AS p90 FROM data");
      const refs = [findRef(tool[2]!, orderCount), findRef(tool[2]!, medianAmount), findRef(tool[2]!, p90Amount)];
      return tool.length === 3 ? review(...refs) : answer(`${orderCount} 单，中位数 ${medianAmount}，P90 ${p90Amount}。`, refs);
    } },
  { id: "retention-funnel", title: "留存与漏斗分析",
    goals: ["基于 public.events 计算两个指标：各漏斗阶段（view、cart、pay）的去重用户数；以及 2026-02-01 当天活跃用户在 2026-02-02 仍活跃的次日留存率。分母需说明。"],
    expected: `漏斗 view ${funnel[0]}、cart ${funnel[1]}、pay ${funnel[2]}；次日留存 ${retained}/${cohort} = ${retention}。`,
    oracle: [...funnel, cohort, retained, retention], variants: ["legacy", "v2"], view: "none",
    reference(tool) {
      if (!tool.length) return plan("descriptive", "table", "漏斗与次日留存");
      if (tool.length === 1) return query("SELECT stage, count(DISTINCT user_id) AS users FROM public.events GROUP BY stage ORDER BY CASE stage WHEN 'view' THEN 1 WHEN 'cart' THEN 2 ELSE 3 END");
      if (tool.length === 2) return query(`SELECT count(*) FILTER (WHERE day = DATE '2026-02-01') AS cohort,
        count(*) FILTER (WHERE day = DATE '2026-02-01' AND user_id IN (SELECT user_id FROM public.events WHERE day = DATE '2026-02-02')) AS retained,
        round(count(*) FILTER (WHERE day = DATE '2026-02-01' AND user_id IN (SELECT user_id FROM public.events WHERE day = DATE '2026-02-02'))::numeric / count(*) FILTER (WHERE day = DATE '2026-02-01'), 4) AS retention
        FROM (SELECT DISTINCT user_id, day FROM public.events) d`);
      const refs = [...funnel.map(value => findRef(tool[1]!, value)), refAt(tool[2]!, 0, 0), refAt(tool[2]!, 0, 1), findRef(tool[2]!, retention)];
      return tool.length === 3 ? review(...refs) : answer(`漏斗 view ${funnel[0]}、cart ${funnel[1]}、pay ${funnel[2]}；次日留存 ${retained}/${cohort} = ${retention}，分母是 2026-02-01 的去重活跃用户。`, refs);
    } },
  { id: "anomaly", title: "异常检测", goals: ["public.daily_metrics 的会话数按天给出。请用「均值 + 2 倍总体标准差」作为阈值识别异常日，报告该日期、当日会话数和均值。"],
    expected: `${spikeDay} 会话数 ${spikeValue}，均值 ${spikeMean}，超过阈值。`, oracle: [spikeDay, spikeValue, spikeMean], variants: ["legacy", "v2"], view: "none",
    reference(tool) {
      if (!tool.length) return plan("diagnostics", "answer", "会话数异常日");
      if (tool.length === 1) return query("SELECT day::text AS day, sessions, avg(sessions) OVER () AS mean, avg(sessions) OVER () + 2 * stddev_pop(sessions) OVER () AS threshold FROM public.daily_metrics ORDER BY day");
      if (tool.length === 2) return transform(preview(tool[1]!).id, "SELECT day, sessions, round(mean::numeric, 1) AS mean FROM data WHERE sessions > threshold");
      const refs = [refAt(tool[2]!, 0, 0), refAt(tool[2]!, 0, 1), refAt(tool[2]!, 0, 2)];
      return tool.length === 3 ? review(...refs) : answer(`${spikeDay} 会话数 ${spikeValue}，均值 ${spikeMean}，超过均值加两倍总体标准差。`, refs);
    } },
  { id: "hypothesis", title: "统计假设检验",
    goals: ["public.experiments 记录了 A、B 两组的用户与是否转化。请计算两组的用户数、转化数和转化率，并用两比例合并方差的 z 统计量 (pB − pA) / sqrt(p(1−p)(1/nA + 1/nB)) 判断差异是否显著（|z| > 1.96）。"],
    expected: `A ${convertedA}/${usersA} = ${rateA}，B ${convertedB}/${usersB} = ${rateB}，z = ${zScore}，未超过 1.96。`,
    oracle: [usersA, convertedA, usersB, convertedB, rateA, rateB, zScore], tolerance: 1e-6, variants: ["legacy", "v2"], view: "none",
    reference(tool) {
      if (!tool.length) return plan("comparison", "answer", "A/B 转化率差异");
      // Local SQL has no sqrt, so the baseline computes the statistic in one source query.
      if (tool.length === 1) return query(`WITH p AS (SELECT sum(converted)::numeric / count(*) AS pool FROM public.experiments),
        a AS (SELECT count(*) AS users, sum(converted) AS converted FROM public.experiments WHERE variant = 'A'),
        b AS (SELECT count(*) AS users, sum(converted) AS converted FROM public.experiments WHERE variant = 'B')
        SELECT a.users AS users_a, a.converted AS converted_a, b.users AS users_b, b.converted AS converted_b,
          round(a.converted::numeric / a.users, 4) AS rate_a, round(b.converted::numeric / b.users, 4) AS rate_b,
          round((b.converted::numeric / b.users - a.converted::numeric / a.users) / sqrt(p.pool * (1 - p.pool) * (1.0 / a.users + 1.0 / b.users)), 6) AS z FROM a, b, p`);
      const refs = [0, 1, 2, 3, 4, 5, 6].map(column => refAt(tool[1]!, 0, column));
      return tool.length === 2 ? review(...refs) : answer(`A ${convertedA}/${usersA} = ${rateA}，B ${convertedB}/${usersB} = ${rateB}，z = ${zScore}，未超过 1.96，不能认为差异显著。`, refs);
    } },
  { id: "regression", title: "回归分析", goals: ["用 public.ad_spend 的 spend 预测 revenue：做一元线性回归，报告斜率、截距和 R²。"],
    expected: `斜率 ${slope}，截距 ${intercept}，R² ${r2}。`, oracle: [slope, intercept, r2], tolerance: 1e-6, variants: ["legacy", "v2"], view: "none",
    reference(tool) {
      if (!tool.length) return plan("diagnostics", "answer", "广告花费与收入回归");
      if (tool.length === 1) return query("SELECT day::text AS day, spend, revenue FROM public.ad_spend ORDER BY day");
      // Local SQL has no regr_* aggregates; ordinary sums give the same least-squares estimates.
      if (tool.length === 2) return transform(preview(tool[1]!).id, `WITH s AS (SELECT count(*) AS n, sum(spend) AS sx, sum(revenue) AS sy, sum(spend * spend) AS sxx, sum(revenue * revenue) AS syy, sum(spend * revenue) AS sxy FROM data)
        SELECT round((n * sxy - sx * sy) / (n * sxx - sx * sx), 6) AS slope, round((sy - (n * sxy - sx * sy) / (n * sxx - sx * sx) * sx) / n, 6) AS intercept,
          round((n * sxy - sx * sy) * (n * sxy - sx * sy) / ((n * sxx - sx * sx) * (n * syy - sy * sy)), 6) AS r2 FROM s`);
      const refs = [refAt(tool[2]!, 0, 0), refAt(tool[2]!, 0, 1), refAt(tool[2]!, 0, 2)];
      return tool.length === 3 ? review(...refs) : answer(`斜率 ${slope}，截距 ${intercept}，R² ${r2}。`, refs);
    } },
  { id: "multi-turn", title: "多轮分析复用",
    goals: ["按地区统计 public.orders 的已支付订单金额，从高到低排序。", "沿用上一轮已保存的结果，只保留金额最高的两个地区，并给出这两个地区的合计。"],
    expected: `第一轮 ${top}、${second}、${third}；第二轮复用已保存结果，0 次回源，合计 ${(Number(top) + Number(second)).toFixed(2)}。`,
    oracle: [top, second, third, (Number(top) + Number(second)).toFixed(2)], variants: ["legacy", "v2"], view: "none",
    reference(tool, _variant, ctx) {
      const reuse = /沿用上一轮/.test(ctx.goal) && !/FROM public\.orders/.test(ctx.calls);
      if (!tool.length) return plan("descriptive", "table", reuse ? "前两地区合计" : "地区已支付金额");
      if (tool.length === 1) return reuse
        ? transform(ctx.lastResult, "SELECT region, total, (SELECT sum(total) FROM (SELECT total FROM data ORDER BY total DESC LIMIT 2) t)::numeric(12,2) AS top2_total FROM data ORDER BY total DESC LIMIT 2")
        : query(REGION_SQL);
      const refs = reuse ? [refAt(tool[1]!, 0, 1), refAt(tool[1]!, 1, 1), refAt(tool[1]!, 0, 2)] : [refAt(tool[1]!, 0, 1), refAt(tool[1]!, 1, 1), refAt(tool[1]!, 2, 1)];
      if (tool.length === 2) return review(...refs);
      return reuse ? answer(`最高两个地区为 ${top} 和 ${second}，合计 ${(Number(top) + Number(second)).toFixed(2)}。`, refs) : answer(`${top}、${second}、${third}。`, refs);
    } },
  { id: "dashboard", title: "组合式 Dashboard", goals: ["为各地区已支付订单金额做一个可筛选的仪表板：顶部显示金额最高地区的指标，下方有柱状图和明细表，并提供地区筛选。"],
    expected: "一个可筛选的组合视图，指标、柱状图和表格都绑定同一份保存结果。", oracle: [top, second, third], variants: ["legacy", "v2"], view: "artifacts",
    reference(tool, variant) {
      if (!tool.length) return plan("descriptive", "report", "地区已支付金额仪表板");
      if (tool.length === 1) return query(REGION_SQL);
      const id = preview(tool[1]!).id;
      const refs = [refAt(tool[1]!, 0, 1), refAt(tool[1]!, 1, 1), refAt(tool[1]!, 2, 1)];
      // A chart is an analysis execution and invalidates the review, so the legacy order reviews last.
      if (variant === "legacy") {
        if (tool.length === 2) return chart(id, "bar");
        if (tool.length === 3) return chart(id, "table");
        return tool.length === 4 ? review(...refs) : answer(`${top}、${second}、${third}；已生成柱状图和明细表。`, refs);
      }
      if (tool.length === 2) return review(...refs);
      if (tool.length === 3) return { name: "presentation_publish", args: { version: 1, components: [
        { component: "Column", id: "root", children: ["head", "controls", "grid"] },
        { component: "Card", id: "head", children: ["title", "metric"] },
        { component: "Text", id: "title", label: "各地区已支付订单金额" },
        { component: "Metric", id: "metric", result_id: id, field: "total", row: 0, label: "最高地区金额" },
        { component: "Row", id: "controls", children: ["region"] },
        { component: "Select", id: "region", field: "region", label: "地区", result_id: id },
        { component: "Grid", id: "grid", children: ["bars", "rows"] },
        { component: "ECharts", id: "bars", kind: "bar", fields: ["region", "total"], result_id: id, label: "地区金额" },
        { component: "DataTable", id: "rows", fields: ["region", "total"], result_id: id, label: "明细" },
      ] } };
      return answer(`${top}、${second}、${third}；已在视图中提供地区筛选。`, refs);
    } },
  { id: "custom-chart-flow", title: "自定义图表和流程图", goals: ["把已支付订单金额按地区到渠道的流向画成桑基图，并画一张地区到渠道的流程图。"],
    expected: "桑基图和流程图都绑定同一份按地区、渠道汇总的保存结果。", oracle: [], variants: ["legacy", "v2"], view: "diagram",
    reference(tool, variant) {
      if (!tool.length) return plan("descriptive", "report", "地区到渠道金额流向");
      if (tool.length === 1) return query(FLOW_SQL);
      const id = preview(tool[1]!).id;
      const refs = [refAt(tool[1]!, 0, 2)];
      if (variant === "legacy") {
        if (tool.length === 2) return chart(id, "bar", { series: { field: "channel" } });
        if (tool.length === 3) return { name: "analysis_diagram", args: { kind: "lineage", target: { type: "result", id } } };
        return tool.length === 4 ? review(...refs) : answer("已生成按渠道分组的柱状图和结果血缘图。", refs);
      }
      if (tool.length === 2) return review(...refs);
      if (tool.length === 3) return { name: "presentation_publish", args: { version: 1, components: [
        { component: "Column", id: "root", children: ["flow", "sankey", "rows"] },
        { component: "Mermaid", id: "flow", fields: ["region", "channel"], result_id: id, label: "地区到渠道" },
        { component: "ECharts", id: "sankey", kind: "sankey", fields: ["region", "channel", "total"], result_id: id, label: "金额流向" },
        { component: "DataTable", id: "rows", fields: ["region", "channel", "total"], result_id: id, label: "明细" },
      ] } };
      return answer("已在视图中提供桑基图和流程图。", refs);
    } },
  { id: "simulator", title: "交互式情景模拟器", goals: ["做一个情景模拟：显示已支付订单金额最高的地区及其金额，并提供「金额变化百分比」的情景滑块。"],
    expected: `基准 ${top}；滑块调到 +10% 时模拟值为 ${(Math.round(Number(top) * 110) / 100).toFixed(2)}，不调用模型、不回源。`,
    oracle: [top], variants: ["v2"], view: "surface", interaction: { component: "whatif", percent: 10 },
    reference(tool) {
      if (!tool.length) return plan("descriptive", "report", "最高地区金额情景");
      if (tool.length === 1) return query(REGION_SQL);
      const id = preview(tool[1]!).id;
      const refs = [refAt(tool[1]!, 0, 1)];
      if (tool.length === 2) return review(...refs);
      if (tool.length === 3) return { name: "presentation_publish", args: { version: 1, components: [
        { component: "Column", id: "root", children: ["metric", "whatif"] },
        { component: "Metric", id: "metric", result_id: id, field: "total", row: 0, label: "最高地区金额" },
        { component: "WhatIf", id: "whatif", result_id: id, field: "total", row: 0, label: "金额情景", min: -50, max: 100, step: 5 },
      ] } };
      return answer(`基准金额 ${top}，可在视图中调整情景百分比。`, refs);
    } },
];

const selected = caseArg ? scenarios.filter(scenario => scenario.id === caseArg) : scenarios;
if (!selected.length) throw new Error(`Unknown case; use ${scenarios.map(({ id }) => id).join(", ")}`);
const variants: Variant[] = variantArg === "both" ? ["legacy", "v2"] : [variantArg as Variant];
if (planOnly) {
  console.log(JSON.stringify({ driver, variants, repeat, cases: selected.map(({ id, title, goals, expected, oracle, variants: usable, requiresScience }) => ({ id, title, goals, expected, oracle, variants: usable, reference: usable, requiresScience })) }, null, 2));
  await db.close();
  process.exit(0);
}

// ------------------------------------------------------------------ service, drivers and metrics

const app = loadConfig();
const dataDir = await mkdtemp(join(tmpdir(), "data-agent-evaluate-v2-"));
app.dataDir = dataDir;
app.budgets.taskTimeoutMs = 180_000;
app.budgets.maxTurns = 16;
app.budgets.maxQueries = 20;
app.allowPrivateNetwork = true;
if (piProvider || piModel) {
  if (!piProvider || !piModel) throw new Error("Supply both --pi-provider and --pi-model");
  const { homedir } = await import("node:os");
  const piHome = join(homedir(), ".pi", "agent");
  app.piModelsPath = join(piHome, "models.json");
  app.piSettingsPath = join(piHome, "settings.json");
  const pi = readPiConfig(app.piModelsPath, app.piSettingsPath);
  const provider = pi.providers[piProvider];
  if (!provider || !Array.isArray(provider.models) || !provider.models.some((model: { id?: string }) => model?.id === piModel)) throw new Error("Requested model is not in Pi's configured provider");
  app.model = { provider: piProvider, modelId: piModel, authPath: join(piHome, "auth.json"), thinkingLevel: "medium" };
}
if (thinking) app.model.thinkingLevel = thinking as ThinkingLevel;
if (outputBudget) app.model.maxTokens = outputBudget;
if (driver === "reference") app.model = { provider: "eval-reference", modelId: "eval-reference", api: "openai-completions", apiKey: "local-fixture", thinkingLevel: "off" };

let current: { scenario: Scenario; variant: Variant } | undefined;
let modelCalls = 0;
const toolText = (message: { content?: unknown; tool_calls?: Array<{ function?: { arguments?: string } }> }) => {
  const parts = [typeof message.content === "string" ? message.content
    : Array.isArray(message.content) ? message.content.filter((part: { type?: string }) => part?.type === "text").map((part: { text?: string }) => part.text ?? "").join("\n") : ""];
  if (Array.isArray(message.tool_calls)) parts.push(message.tool_calls.map(call => call.function?.arguments ?? "").join("\n"));
  return parts.join("\n");
};
const model = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    modelCalls++;
    const messages = (JSON.parse(raw).messages ?? []) as Array<{ role?: string; content?: unknown; tool_calls?: Array<{ function?: { arguments?: string } }> }>;
    const lastUser = messages.map(message => message.role).lastIndexOf("user");
    const tool = messages.slice(lastUser + 1).filter(message => message.role === "tool").map(toolText);
    const step = current!.scenario.reference(tool, current!.variant, {
      goal: toolText(messages[lastUser]!),
      calls: messages.slice(lastUser + 1).filter(message => message.role === "assistant").map(toolText).join("\n"),
      lastResult: lastId(messages.filter(message => message.role === "tool").map(toolText).join("\n")),
    });
    const call = "name" in step ? step : undefined;
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: "call_" + modelCalls, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: "assistant", content: "content" in step ? step.content : "" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }]) {
      res.write("data: " + JSON.stringify({ id: "eval", model: "eval-reference", choices: [choice] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  } catch {
    res.destroy();
  }
});
if (driver === "reference") {
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  app.model.baseUrl = "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1";
}

const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
await socket.start();
const owner = "account/eval";
const python = app.pythonSandbox;
const compact = process.argv.includes("--compact-tools");
const lean = process.argv.includes("--lean-tools");
const core = process.argv.includes("--core-tools");
app.measureTools = true;
let service: AnalysisService | undefined;
const records: Array<Record<string, unknown>> = [];
const midpoint = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : null; };
/** The per-task event broker is the service's own; the harness only reads and subscribes to it. */
const eventsOf = (service: AnalysisService) => (service as unknown as {
  broker: { subscribe(taskId: string, fn: (event: { type: string; data: Record<string, unknown> }) => void): () => void; list(taskId: string): Array<{ type: string; data: Record<string, unknown> }> };
}).broker;
const same = (cell: unknown, expected: string, tolerance: number) => {
  const text = String(cell).trim();
  const a = Number(text), b = Number(expected);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.abs(a - b) <= tolerance * Math.max(Math.abs(b), 1e-12) : text === expected;
};

try {
  const config = ConnectionConfig.parse({ engine: "postgres", host: "127.0.0.1", port: Number(socket.getServerConn().split(":").at(-1)),
    database: "postgres", user: "postgres", password: "postgres", environment: "non_production", timezone: "UTC" });
  let probed = false;

  for (const variant of variants) {
    // The workspace, presentation and streaming runtimes are built when the service is created,
    // so each architecture gets its own service with its flags already set.
    const v2 = variant === "v2";
    app.analysisWorkspace = app.analysisSkills = app.presentation = app.uiEvents = v2;
    app.compactTools = v2 && compact;
    app.leanTools = v2 && lean;
    app.coreTools = v2 && core;
    app.pythonSandbox = v2 && (driver === "model" || process.argv.includes("--science")) ? python : undefined;
    service = await AnalysisService.create(app);
    if (!probed) {
      probed = true;
      const probe = driver === "model" ? await service.testModel() : { ok: true, latency_ms: 0 };
      console.log(JSON.stringify({ driver, probe: { provider: app.model.provider, model: app.model.modelId, ok: probe.ok, status: "status" in probe ? probe.status : undefined, latency_ms: probe.latency_ms } }));
      if (!probe.ok) throw new Error("Configured model connectivity probe failed; no fallback attempted");
    }
    for (const scenario of selected) {
    if (!scenario.variants.includes(variant)) continue;
    for (let run = 1; run <= repeat; run++) {
      const flags = { workspace: v2, skills: v2, presentation: v2, uiEvents: v2, compactTools: app.compactTools, leanTools: app.leanTools, coreTools: app.coreTools, python: false };

      current = { scenario, variant };
      const session = await service.createSession(config, owner);
      const registered = session.tools.map(tool => tool.name);
      flags.python = session.effectiveTools.some(tool => tool.name === "execute_code");
      if (scenario.requiresScience && v2 && driver === "reference" && (!app.pythonSandbox?.science || !flags.python)) {
        records.push({ case: scenario.id, variant, run, driver, flags, skipped: "Requires --science and an authorized isolated science runner" });
        if (process.argv.includes("--science")) process.exitCode = 1;
        await service.closeSession(session.id, owner);
        continue;
      }
      const issues: string[] = [];
      const turns: Array<Record<string, unknown>> = [];
      const savedCells: unknown[] = [];
      const cited: string[] = [];
      let resultBytes = 0, resultRows = 0, pythonRuns = 0;
      const rssBefore = process.memoryUsage().rss;
      try {
        for (const [index, goal] of scenario.goals.entries()) {
          const submitted = Date.now();
          const callsBefore = modelCalls;
          const task = session.submit(goal);
          let firstEvent: number | undefined, firstAnswer: number | undefined, firstView: number | undefined, firstArtifact: number | undefined;
          const unsubscribe = eventsOf(service).subscribe(task.id, event => {
            const at = Date.now() - submitted;
            firstEvent ??= at;
            if (event.type === "answer_ready") firstAnswer ??= at;
            if (event.type === "artifact_ready" || event.type === "ui_message") firstView ??= at;
            // The legacy path has no view events: its first saved chart is observable through its tool result.
            if (event.type === "tool_finished" && !event.data.is_error && typeof (event.data.details as { chart_id?: unknown } | undefined)?.chart_id === "string") firstArtifact ??= at;
          });
          try {
            while (!task.finished_at) {
              if (task.status === "waiting_for_user") { issues.push(`turn${index + 1}_unexpected_clarification`); await session.cancelTask(task.id); break; }
              await new Promise(resolve => setTimeout(resolve, 50));
            }
          } finally {
            unsubscribe();
          }
          const events = eventsOf(service).list(task.id);
          for (const id of [...new Set([...task.results, ...(task.reused_results ?? [])])]) {
            const meta = await service.results.get(id);
            if (!meta) continue;
            resultBytes += meta.bytes;
            resultRows += meta.rowCount;
            const page = await service.results.read(id, 0, 2_000, 200);
            savedCells.push(...(page?.rows.flat() ?? []));
          }
          if (scenario.requiresScience && v2) {
            const outputs = await Promise.all(task.results.map(id => service!.results.get(id)));
            const joined = outputs.find(m => m?.lineage_v2?.operation === "python" && new Set(m.lineage_v2.parents.map(p => p.result_id)).size >= 2);
            if (!joined) issues.push("missing_two_parent_result");
            else if (driver === "reference") {
              const actual = await service.results.read(joined.id, 0, 4, 200);
              const expected = [["华南", top, targetTop], ["华东", second, targetSecond], ["华北", third, targetThird]];
              if (actual?.rows.length !== 3 || expected.some((row, i) => [...row, attainmentValues[i]].some((value, j) => String(actual.rows[i]?.[j]) !== value)))
                issues.push("joined_rows_differ");
              if (!task.calculation_files?.some(file => file.result_id === joined.id && file.format === "csv")) issues.push("csv_missing");
            }
          }
          const answer = task.answer ?? "";
          cited.push(...answerValueRefs(answer));
          pythonRuns += events.filter(event => event.type === "tool_finished" && event.data.tool === "execute_code" && !event.data.is_error).length;
          const source = task.source_requests ?? {};
          const selects = source.source_select?.count ?? 0;
          turns.push({
            turn: index + 1, task_id: task.id, status: task.status, error: task.error, turns: task.turns, model_calls: driver === "reference" ? modelCalls - callsBefore : task.turns,
            tool_calls: new Set(events.filter(event => event.type === "tool_started").map(event => event.data.call_id)).size,
            tools: events.filter(event => event.type === "tool_started").map(event => event.data.tool),
            queries_used: task.queries_used, source_select: selects, source_requests: source, usage: task.usage, tool_footprint: task.tool_footprint,
            first_event_ms: firstEvent ?? null, answer_ready_ms: firstAnswer ?? null, first_view_ms: firstView ?? null, first_artifact_ms: firstArtifact ?? null, execution_ms: task.execution_ms,
            artifacts: task.artifacts?.length ?? 0, diagrams: task.diagrams?.length ?? 0, surface_id: task.surface_id ?? null,
            reused_results: task.reused_results?.length ?? 0, reviewed_refs: task.analysis_review?.refs ?? [], answer,
            tool_errors: events.filter(event => event.type === "tool_finished" && event.data.is_error)
              .map(event => ({ tool: event.data.tool, code: event.data.error_code, summary: String(event.data.summary ?? "").slice(0, 240) })),
          });
          if (task.status !== "succeeded") issues.push(`turn${index + 1}_${task.status}`);
          if (scenario.id === "multi-turn" && index === 1 && selects > 0) issues.push("turn2_requeried_source");
        }

        if (v2 && scenario.id === "multi-dataset" && !pythonRuns) issues.push("missing_python_execution");
        const tolerance = scenario.tolerance ?? 1e-9;
        const missing = scenario.oracle.filter(expected => !savedCells.some(cell => same(cell, expected, tolerance)));
        for (const value of missing) issues.push(`oracle_missing:${value}`);
        // Evidence coverage: a claim counts when the answer cites a ref that resolves to that value.
        const resolved = new Map<string, unknown>();
        for (const ref of new Set(cited)) {
          const parsed = parseResultValueRef(ref);
          if (!parsed) continue;
          const page = await service.results.read(parsed.id, parsed.row, 1, 200);
          if (page?.rows[0]) resolved.set(ref, page.rows[0][parsed.column]);
        }
        const evidenced = scenario.oracle.filter(expected => [...resolved.values()].some(cell => same(cell, expected, tolerance))).length;
        const last = turns.at(-1)!;
        let interaction: Record<string, unknown> | undefined;
        if (scenario.interaction && typeof last.surface_id === "string") {
          const before = { calls: modelCalls, queries: session.db.snapshot().queries.used };
          const taskId = last.surface_id.replace("ui_", "");
          const revision = (await service.readPresentation(taskId, owner)).revision;
          const reply = await service.interactPresentation(taskId, owner, {
            surface_id: last.surface_id, revision, idempotency_key: `eval-${scenario.id}-${run}`, action: "simulate",
            component_id: scenario.interaction.component, percent: scenario.interaction.percent,
          });
          const expected = (Math.round(Number(scenario.oracle[0]) * (100 + scenario.interaction.percent)) / 100).toFixed(2);
          const view = (reply as { view: { scenarios: Record<string, number> }; revision: number }).view;
          interaction = { percent: scenario.interaction.percent, stored: view.scenarios[scenario.interaction.component],
            expected_projection: expected, model_calls: modelCalls - before.calls, source_queries: session.db.snapshot().queries.used - before.queries, revision: (reply as { revision: number }).revision };
          if (interaction.stored !== scenario.interaction.percent) issues.push("interaction_not_stored");
          if (interaction.model_calls !== 0 || interaction.source_queries !== 0) issues.push("interaction_called_model_or_source");
        }
        if (scenario.view === "surface" && !last.surface_id) issues.push("surface_missing");
        if (scenario.view === "artifacts" && !last.surface_id && !(Number(last.artifacts) > 0)) issues.push("view_missing");
        if (scenario.view === "diagram" && !last.surface_id && !(Number(last.diagrams) > 0 && Number(last.artifacts) > 0)) issues.push("diagram_missing");
        const sum = (key: string) => turns.reduce((total, turn) => total + Number(turn[key] ?? 0), 0);
        records.push({
          case: scenario.id, title: scenario.title, variant, run, driver, flags, registered, goals: scenario.goals, expected: scenario.expected,
          status: turns.every(turn => turn.status === "succeeded") ? "succeeded" : "incomplete",
          accuracy: { matched: scenario.oracle.length - missing.length, total: scenario.oracle.length },
          evidence: { claims: scenario.oracle.length, evidenced, coverage: scenario.oracle.length ? evidenced / scenario.oracle.length : null },
          tool_calls: sum("tool_calls"), model_turns: sum("model_calls"), queries_used: sum("queries_used"), source_select: sum("source_select"),
          usage: turns.reduce((total: Record<string, number>, turn) => ({
            input: total.input! + Number((turn.usage as { input?: number } | undefined)?.input ?? 0), output: total.output! + Number((turn.usage as { output?: number } | undefined)?.output ?? 0),
            cacheRead: total.cacheRead! + Number((turn.usage as { cacheRead?: number } | undefined)?.cacheRead ?? 0), cacheWrite: total.cacheWrite! + Number((turn.usage as { cacheWrite?: number } | undefined)?.cacheWrite ?? 0),
            cost: total.cost! + Number((turn.usage as { cost?: number } | undefined)?.cost ?? 0),
          }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
          first_view_ms: turns.map(turn => turn.first_view_ms).find(value => typeof value === "number") ?? null,
          first_artifact_ms: turns.map(turn => turn.first_artifact_ms).find(value => typeof value === "number") ?? null,
          execution_ms: sum("execution_ms"), python_runs: pythonRuns, interaction,
          resources: { result_bytes: resultBytes, result_rows: resultRows, rss_delta_mb: Math.round((process.memoryUsage().rss - rssBefore) / 1024 / 1024) },
          acceptance: { passed: issues.length === 0, issues, manual_review_required: driver === "model" },
          turns,
        });
        console.log(JSON.stringify({ case: scenario.id, variant, run, status: turns.map(turn => turn.status).join("/"), tool_calls: sum("tool_calls"),
          source_select: sum("source_select"), accuracy: `${scenario.oracle.length - missing.length}/${scenario.oracle.length}`, evidence: `${evidenced}/${scenario.oracle.length}`,
          first_view_ms: turns.map(turn => turn.first_view_ms).find(value => typeof value === "number") ?? null, issues }));
      } finally {
        await service.closeSession(session.id, owner);
      }
    }
    }
    await service.shutdown();
    service = undefined;
  }
} finally {
  const summary = variants.map(variant => {
    const rows = records.filter(row => row.variant === variant && !row.skipped) as Array<Record<string, any>>;
    const first = rows.flatMap(row => row.turns[0]?.tool_footprint?.slice(0, 1) ?? []);
    const rate = (predicate: (row: Record<string, any>) => boolean) => rows.length ? rows.filter(predicate).length / rows.length : null;
    return {
      variant, runs: rows.length, skipped: records.filter(row => row.variant === variant && row.skipped).length,
      median_registered: midpoint(rows.map(row => row.registered.length)),
      median_initial_tools: midpoint(first.map(t => t.count)),
      median_initial_schema_bytes: midpoint(first.map(t => t.schema_bytes)),
      median_initial_declaration_bytes: midpoint(first.map(t => t.declaration_bytes)),
      completion_rate: rate(row => row.status === "succeeded"),
      accuracy_rate: rate(row => row.accuracy.total === 0 || row.accuracy.matched === row.accuracy.total),
      evidence_coverage: rate(row => row.evidence.coverage === null || row.evidence.coverage === 1),
      median_tool_calls: midpoint(rows.map(row => row.tool_calls)), median_model_turns: midpoint(rows.map(row => row.model_turns)),
      median_source_select: midpoint(rows.map(row => row.source_select)), median_first_view_ms: midpoint(rows.map(row => row.first_view_ms).filter(value => typeof value === "number")),
      median_first_artifact_ms: midpoint(rows.map(row => row.first_artifact_ms).filter(value => typeof value === "number")),
      median_execution_ms: midpoint(rows.map(row => row.execution_ms)),
      mean_sdk_cost: driver === "model" && rows.length && rows.every(row => row.usage.cost > 0) ? rows.reduce((total, row) => total + row.usage.cost, 0) / rows.length : null,
      mean_input_tokens: driver === "model" && rows.length && rows.every(row => row.usage.input + row.usage.cacheRead > 0) ? Math.round(rows.reduce((total, row) => total + row.usage.input, 0) / rows.length) : null,
      mean_output_tokens: driver === "model" && rows.length && rows.every(row => row.usage.output > 0) ? Math.round(rows.reduce((total, row) => total + row.usage.output, 0) / rows.length) : null,
      mean_result_bytes: rows.length ? Math.round(rows.reduce((total, row) => total + row.resources.result_bytes, 0) / rows.length) : null,
    };
  });
  await mkdir(join(output, ".."), { recursive: true });
  await writeFile(output, JSON.stringify({ generated_at: new Date().toISOString(), driver, model: { provider: app.model.provider, id: app.model.modelId, thinking: app.model.thinkingLevel, requested_max_tokens: outputBudget || null },
    note: driver === "reference" ? "Scripted reference agent: verifies the harness, the oracles and both architectures offline. It does not measure model routing, real tokens or production latency."
      : "Real configured model over a synthetic PGlite fixture. Timings exclude browser rendering; answers require manual semantic review.",
    measured: driver === "reference" ? "plumbing only: scripted tool sequences, loopback model, no token accounting" : "model routing, tokens and latency",
    summary, records }, null, 2));
  console.log("\n| 架构 | 运行 | 完成率 | 准确率 | 证据覆盖 | 工具调用中位数 | 源 SELECT 中位数 | 首个视图 ms | 首个图表产物 ms | 执行 ms | 输入 token | 输出 token | 结果字节 |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const row of summary) {
    const pct = (value: number | null) => value === null ? "n/a" : `${Math.round(value * 100)}%`;
    console.log(`| ${row.variant} | ${row.runs} | ${pct(row.completion_rate)} | ${pct(row.accuracy_rate)} | ${pct(row.evidence_coverage)} | ${row.median_tool_calls ?? "n/a"} | ${row.median_source_select ?? "n/a"} | ${row.median_first_view_ms ?? "n/a"} | ${row.median_first_artifact_ms ?? "n/a"} | ${row.median_execution_ms ?? "n/a"} | ${row.mean_input_tokens ?? "n/a"} | ${row.mean_output_tokens ?? "n/a"} | ${row.mean_result_bytes ?? "n/a"} |`);
  }
  if (records.some(row => (row.acceptance as { passed?: boolean } | undefined)?.passed === false)) process.exitCode = 1;
  model.closeAllConnections();
  model.close();
  await service?.shutdown();
  await socket.stop().catch(() => undefined);
  await db.close();
  await rm(dataDir, { recursive: true, force: true });
}
