import { Type } from "typebox";
import { z } from "zod";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parseRef as parseArtifactRef } from "../artifacts/refs.js";
import { parseResultValueRef } from "../business/types.js";
import { AppError } from "../errors.js";
import type { ToolRuntime } from "./tools.js";

const note = z.string().trim().min(1).max(400);
export const AnalysisPlanInput = z.strictObject({
  kind: z.enum(["lookup", "comparison", "business_decision", "diagnostics", "kpi_readout", "metric_design", "sizing", "data_quality", "validation"]),
  delivery: z.enum(["answer", "table", "chart", "report"]),
  scope_status: z.enum(["ready", "needs_clarification"]),
  metric: note,
  population: note.optional(),
  window: note.optional(),
  baseline: note.optional(),
  grain: note.optional(),
  definition_basis: note,
});
export type AnalysisPlanInput = z.infer<typeof AnalysisPlanInput>;
export type AnalysisPlan = AnalysisPlanInput & { answered_at_lock: number };

const ReviewInput = z.strictObject({
  status: z.enum(["supported", "limited"]),
  refs: z.array(z.string().trim().min(1).max(400)).max(16),
  limitations: z.array(note).max(6),
});
export type AnalysisReview = z.infer<typeof ReviewInput>;

function reply<T extends Record<string, unknown>>(value: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value };
}

export function analysisWorkflowTools(runtime: ToolRuntime): ToolDefinition[] {
  return [
    defineTool({
      name: "analysis_plan",
      label: "Set analysis and metric scope",
      description: "Record the analysis method, intended delivery, and material metric scope. Set needs_clarification and then call ask_user alone if evidence cannot resolve a material choice. Set ready with the confirmed scope after the user answers. No scope tool is needed for an unambiguous simple lookup.",
      parameters: Type.Unsafe<AnalysisPlanInput>(z.toJSONSchema(AnalysisPlanInput, { io: "input" })),
      executionMode: "sequential",
      execute: async (_id, params) => {
        const input = AnalysisPlanInput.safeParse(params);
        if (!input.success) throw new AppError("INVALID_INPUT", "Provide a valid analysis kind, delivery, metric, and definition basis.");
        if (!runtime.setAnalysisPlan) throw new AppError("NO_ACTIVE_TASK", "No running analysis can set its scope");
        return reply(runtime.setAnalysisPlan(input.data));
      },
    }),
    defineTool({
      name: "analysis_review",
      label: "Check evidence before answering",
      description: "For planned analyses, review comparability, grain, joins, denominators and any material gaps before answering. Submit exact saved result or chart value refs for the main findings. Mark limited and explain the gap for incomplete evidence or causal hypotheses. The service checks the cited cells and session scope. Use these exact refs in the final response.",
      parameters: Type.Unsafe<AnalysisReview>(z.toJSONSchema(ReviewInput, { io: "input" })),
      executionMode: "sequential",
      execute: async (_id, params) => {
        const parsed = ReviewInput.safeParse(params);
        if (!parsed.success) throw new AppError("INVALID_INPUT", "Provide a review status, value refs, and limitations.");
        if (!runtime.setAnalysisReview) throw new AppError("NO_ACTIVE_TASK", "No running analysis can record evidence");
        const { status, limitations } = parsed.data;
        const refs = [...new Set(parsed.data.refs)];
        if (status === "supported" && (!refs.length || limitations.length))
          throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Supported findings need saved value refs. Use limited if a material limitation remains.");
        if (status === "limited" && !limitations.length)
          throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Explain the material limitation for a limited finding.");

        for (const ref of refs) {
          const result = parseResultValueRef(ref);
          if (result) {
            const page = await runtime.db.readResult(result.id, result.row, 1);
            if (page.offset !== result.row || !page.rows[0] || result.column >= page.columns.length ||
                result.column >= page.rows[0].length)
              throw new AppError("ANALYSIS_REVIEW_REQUIRED", `Result cell is unavailable: ${ref}`);
            if (status === "supported" && page.truncated !== "none")
              throw new AppError("ANALYSIS_REVIEW_REQUIRED", "A cropped result can only support a limited finding about its retained rows.");
            continue;
          }
          const target = parseArtifactRef(ref);
          if (!target) throw new AppError("ANALYSIS_REVIEW_REQUIRED", `Use an exact saved value ref: ${ref}`);
          const artifact = await runtime.artifacts.ownedBy(target.artifactId, runtime.db.id);
          const cell = runtime.artifacts.resolve(ref, artifact);
          if (!cell || (cell.row_index === null && status !== "limited"))
            throw new AppError("ANALYSIS_REVIEW_REQUIRED", `Chart cell is missing: ${ref}`);
        }
        const review = { status, refs, limitations };
        runtime.setAnalysisReview(review);
        return reply(review);
      },
    }),
  ];
}

export function analysisAnswerIssue(plan: AnalysisPlan | undefined, review: AnalysisReview | undefined, text: string) {
  if (!plan) return undefined;
  if (plan.scope_status === "needs_clarification") return "The metric scope still needs a user decision.";
  if (!review) return "Run analysis_review before giving a planned analysis answer.";
  const cited = new Set(answerValueRefs(text));
  if (review.refs.some(ref => !cited.has(ref)) || [...cited].some(ref => !review.refs.includes(ref)))
    return "The final answer must cite the same saved values checked by analysis_review.";
  return undefined;
}

const valueRefs = /\bres_[a-z0-9]{8,40}#row=\d{1,8}&col=\d{1,4}\b|\bart_[a-z0-9]{8,32}#(?:cell\[[^\]\s]+\]|row=\d+\b)/g;
export const answerValueRefs = (text: string) => text.match(valueRefs) ?? [];
export const replaceAnswerValueRefs = (text: string, value: (ref: string) => string) => text.replace(valueRefs, value);
