import type { AnswerCheck, AnalysisPlan, AnalysisReview, citationRepairIssue } from "./analysis-workflow.js";
import { parseResultValueRef } from "../business/types.js";
import { parseRef } from "../artifacts/refs.js";
import type { ResultMeta } from "../results/store.js";
import type { TaskRecord } from "./runtime.js";

export type RepairFailure = NonNullable<ReturnType<typeof citationRepairIssue>> | "no_final_answer" | "turn_limit";
export type ReviewFailure = "truncated" | "synthetic" | "cell_missing" | "invalid_ref" | "invalidated" | "not_recalculated" | "incomplete";
export interface ReviewProblem {
  kind: "no_review" | "refs_mismatch";
  missing: string[];
  extra: string[];
  extra_count: number;
  fields?: Record<string, string>;
  repair?: RepairFailure;
  reason?: ReviewFailure;
}

/** Use the existing session listing, never fetch data based on unchecked model text. */
export function reviewProblem(check: AnswerCheck, results: readonly ResultMeta[] = [], repair?: RepairFailure, reason?: ReviewFailure): ReviewProblem {
  const extra = check.extra.filter(ref => ref.length <= 400).slice(0, 16);
  const fields: Record<string, string> = {};
  for (const ref of [...check.missing, ...extra]) {
    const cell = parseResultValueRef(ref);
    if (!cell) continue;
    const meta = results.find(result => result.id === cell.id && !result.error);
    const column = meta?.columns[cell.column];
    if (meta && column && cell.row < meta.rowCount) fields[ref] = column.name.slice(0, 80);
  }
  return { kind: check.kind === "no_review" ? "no_review" : "refs_mismatch", missing: check.missing,
    extra, extra_count: check.extra.length, fields, repair, reason: check.kind === "no_review" ? reason : undefined };
}

export function explainReview(problem: ReviewProblem) {
  const { missing, extra_count: extra } = problem;
  if (problem.kind === "no_review") {
    const hints: Record<ReviewFailure, string> = {
      truncated: "保存的结果不完整，不能代表全部数据。请缩小范围或在源库汇总后重算。",
      synthetic: "证据包含模拟数据，不能直接作为实际业务结果。请改用实际数据，或明确只分析模拟情景。",
      cell_missing: "上次复核没有找到指定的行或列。请先核对保存的结果；缺少所需字段时再重算。",
      invalid_ref: "复核时没有指定准确的单元格。可以用已保存的结果重新定位每个数字。",
      not_recalculated: "本轮还没有引用新的计算结果，旧数字不能作为重算的依据。请检查数据是否可用或调整口径。",
      invalidated: "复核后又更新了分析口径或计算结果，旧记录不能用于当前答案。请核对最新结果。",
      incomplete: "这次回答没有有效的最终复核记录。请先核对已有结果；证据不足时再按原口径重算。",
    };
    return { title: "这次回答还没有完成数值复核", hint: hints[problem.reason ?? "incomplete"] };
  }
  if (missing.length === 1 && extra === 1 && problem.extra.length) {
    const checked = parseResultValueRef(missing[0]!);
    const cited = parseResultValueRef(problem.extra[0]!);
    if (checked && cited && checked.id === cited.id) {
      const location = (cell: typeof checked) => `第 ${cell.row + 1} 行第 ${cell.column + 1} 列`;
      const left = location(checked), right = location(cited);
      if (left !== right) return { title: "正文和复核记录指向了不同的单元格",
        hint: `核对的是${left}，正文却引用了${right}。请对照两处来源，确认哪一处符合原问题的口径。` };
    }
  }
  const summary = [missing.length && `漏标了 ${missing.length} 处已核对的依据`, extra && `引用了 ${extra} 处未经核对的依据`].filter(Boolean).join("，又");
  return { title: "答案引用与复核记录不一致", hint: `正文${summary}。这不一定是计算错误，建议先核对原结果。` };
}

/** The server, not the client, supplies the scope for a new recovery task. */
export function recoveryPlan(parent: TaskRecord): AnalysisPlan | undefined {
  if (parent.status !== "incomplete" || parent.error?.code !== "ANALYSIS_REVIEW_REQUIRED" || !parent.answer?.trim()
    || parent.analysis_plan?.scope_status !== "ready") return;
  return { ...parent.analysis_plan, answered_at_lock: 0 };
}

export const VERIFY_TOOLS = new Set(["result_read", "analysis_review"]);

export function recoveryEvidence(parent: TaskRecord) {
  const results = new Set(parent.results), artifacts = new Set(parent.artifacts);
  for (const ref of parent.analysis_review?.refs ?? []) {
    const cell = parseResultValueRef(ref), chart = parseRef(ref);
    if (cell) results.add(cell.id);
    if (chart) artifacts.add(chart.artifactId);
  }
  return { results, artifacts };
}

export function usesParentEvidence(parent: TaskRecord, review: AnalysisReview) {
  const { results, artifacts } = recoveryEvidence(parent);
  return [...(review.refs ?? []), ...(review.findings ?? []).map(item => item.value_ref)].every(ref => {
    const cell = parseResultValueRef(ref), chart = parseRef(ref);
    return cell ? results.has(cell.id) : !!chart && artifacts.has(chart.artifactId);
  });
}
