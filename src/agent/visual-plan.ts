import { z } from "zod";
import { AppError } from "../errors.js";
import { isoCalendar } from "../presentation/trend-model.js";
import type { ResultMeta } from "../results/store.js";
import type { AnalysisPlanInput, AnalysisReview } from "./analysis-workflow.js";
import type { TaskRecord } from "./runtime.js";

const field = z.string().trim().max(400);
const aggregation = z.enum(["sum", "distinct", "rate", "other"]);
const chart = z.enum(["line", "bar", "table", "contribution", "heatmap", "funnel", "scatter", "kpi"]);
const charts = z.array(chart).min(1).max(chart.options.length).refine(items => new Set(items).size === items.length);

// Model recommendations never include consent or result selection.
export const VisualSuggestion = z.strictObject({ breakdown: field, aggregation, compare: z.boolean(), charts }).partial();
export type VisualSuggestion = z.infer<typeof VisualSuggestion>;
export const VisualPlan = VisualSuggestion.required().extend({
  metric: field.min(1), window: field.min(1), grain: field.min(1), allow_query: z.boolean(),
}).refine(p => {
  const trend = p.aggregation === "sum" && p.compare && p.charts.includes("line");
  return (!p.charts.includes("contribution") || (trend && !!p.breakdown))
    && (!trend || p.charts.every(c => ["line", "contribution", "table"].includes(c)));
}, "增减来源需要可相加的每日趋势、拆分维度和前期对比。圈选趋势只可搭配增减来源和明细表。");
export type VisualPlan = z.infer<typeof VisualPlan>;

export function usesTrend(p: VisualPlan) {
  return p.aggregation === "sum" && p.compare && p.charts.includes("line");
}

// The preview can rule out a daily binding, but only the full binding can prove it.
export function needsDailyQuery(m: ResultMeta) {
  if (m.rowCount < 2) return true;
  return m.preview.length > 0 && !m.columns.some((_, i) => {
    const dates = m.preview.map(row => isoCalendar(row[i]));
    return dates.every((day, n) => !!day && (!n || Date.parse(day) - Date.parse(dates[n - 1]!) === 86400000));
  });
}

export function recommendVisualPlan(input: AnalysisPlanInput, saved: boolean, suggestion: VisualSuggestion = {}): VisualPlan {
  const daily = /按[日天]|每日|每天|日度|daily/i.test(input.grain ?? "");
  const metric = input.metric;
  const kind = /率|占比|百分比|ratio|percent/i.test(metric) ? "rate"
    : /去重|人数|用户数|\buv\b|distinct/i.test(metric) ? "distinct" : suggestion.aggregation ?? "other";
  const breakdown = suggestion.breakdown ?? "";
  const compare = suggestion.compare ?? false;
  let choices: VisualPlan["charts"] = suggestion.charts ?? (daily ? ["line", "table"] : ["table"]);
  const trend = kind === "sum" && compare && choices.includes("line");
  if (!trend || !breakdown) choices = choices.filter(c => c !== "contribution");
  if (trend) choices = choices.filter(c => ["line", "contribution", "table"].includes(c));
  return { metric, window: input.window ?? (saved ? "沿用已存结果" : ""), grain: input.grain ?? (saved ? "原始粒度" : ""),
    breakdown, aggregation: kind, compare, charts: choices.length ? choices : ["table"], allow_query: !saved };
}

export function confirmedScope(input: AnalysisPlanInput, plan: VisualPlan): AnalysisPlanInput {
  return { ...input, delivery: "report", metric: plan.metric, window: plan.window, grain: plan.grain,
    baseline: plan.compare ? "前一等长时段" : undefined, definition_basis: "以用户确认的可视化方案为准" };
}

export function visualizable(m: ResultMeta) {
  if (m.error || m.synthetic || m.business || !m.rowCount || m.rowCount > 500 || m.bytes > 4 * 1024 * 1024 || m.truncated !== "none" || m.columns.length < 2) return false;
  const measures = m.columns.filter(({ name, type }, index) => {
    if (/(?:^|_)(?:id|uuid|code|key|dt|date|timestamp)(?:$|_)|编号|标识|日期/i.test(name) || m.privacy?.masked_columns.includes(name)) return false;
    return /^(?:u?(?:tiny|small|big|medium)?int|number|float|real|double|numeric|decimal|money)/i.test(type)
      || m.preview.some(row => typeof row[index] === "number" || (typeof row[index] === "string" && /^-?\d+(?:\.\d+)?$/.test(row[index])));
  });
  return m.rowCount > 1 ? measures.length > 0
    : measures.length > 1 && measures.some(c => /(?:previous|prior|prev|baseline|上期|同期|环比|同比)/i.test(c.name));
}

const common = new Set(["analysis_plan", "ask_user", "session_info", "skill_load", "result_read"]);
const metadata = new Set(["catalog_search", "object_describe", "catalog_overview", "data_discover"]);
const publish = new Set(["analysis_review", "chart_create", "presentation_publish"]);

export function visualToolAllowed(task: TaskRecord | undefined, name: string) {
  const request = task?.context?.visualization;
  if (!request) return true;
  if (task?.visual_plan?.allow_query || common.has(name)) return true;
  return task?.visual_plan ? publish.has(name) : !request.result_id && metadata.has(name);
}

export function authorizeVisualTool(task: TaskRecord, name: string, input: unknown) {
  if (!visualToolAllowed(task, name))
    throw new AppError("ANALYSIS_SCOPE_REQUIRED", "请先确认方案，并在需要新查询时允许补查。");
  const id = task.context?.visualization?.result_id;
  const locked = id && !task.visual_plan?.allow_query;
  if (locked && (name === "result_read" || name === "chart_create") && (input as { result_id?: string }).result_id !== id)
    throw new AppError("FORBIDDEN", "仅可使用选中的已存结果。");
  if (name === "chart_create" && !task.visual_plan?.charts.includes((input as { type: VisualPlan["charts"][number] }).type))
    throw new AppError("INVALID_INPUT", "只能生成已确认类型的图表。");
  if (locked && name === "analysis_review") {
    const review = input as AnalysisReview;
    const refs = [...(review.refs ?? []), ...(review.findings ?? []).map(f => f.value_ref)];
    if (refs.some(ref => !ref.startsWith(id + "#")))
      throw new AppError("ANALYSIS_REVIEW_REQUIRED", "仅可复核选中的已存结果。");
  }
}

export function planGuidance(task: TaskRecord) {
  const p = task.visual_plan;
  if (!p) return [
    "The user selected visualization. Propose an editable plan now via analysis_plan alone, even for a lookup. Set ready to open the automatic confirmation form. Do not ask for permission via ask_user.",
    "Use concise Chinese metric, window and grain, and visualization {aggregation,breakdown,compare,charts}. Only use sum for proven additive amounts, never unique people, rates or snapshots.",
    "Recommend line + compare for additive daily totals with consecutive dates, add contribution for reconciling splits and table for details. Otherwise choose only useful figures.",
    task.context?.visualization?.result_id && "Inspect the selected result via result_read. Prefer a plan achievable at its original grain, without another query.",
  ].filter(Boolean).join("\n");
  return [
    "The confirmed visualization plan in the user message supersedes the proposal. Scope is ready. Publish exactly the chosen figures in ONE presentation_publish. Do not repeat confirmation or list all rows. Write a short finding citing reviewed cells.",
    !p.allow_query && "Use only the selected saved result. If insufficient, explain the missing data and need for permission. Do not substitute other data.",
    usesTrend(p)
      ? "Use dashboard.trend without kind. Cite just 1-2 highlighted zero-based rows. Use 2-500 consecutive ascending ISO days, one row per day, total and wide additive fields (16 fields max). " +
        (p.charts.includes("contribution") ? "Each selected breakdown in groups must reconcile to every daily total." : "Use groups=[].")
      : "Only heatmap or funnel needs chart_create first. Order both heatmap axes. Use one cohort and complete x.order for funnel. Call analysis_review on displayed result cells, then publish version:1 components. Use Metric for kpi, DataTable with Chinese column_labels for table, ECharts for line, bar or scatter, Artifact for heatmap or funnel. Never sum unique counts or rates. If comparison is selected, compute both periods at the correct grain.",
  ].filter(Boolean).join("\n");
}
