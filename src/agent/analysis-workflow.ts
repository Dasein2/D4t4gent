import { Type } from "typebox";
import { z } from "zod";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parseRef as parseArtifactRef } from "../artifacts/refs.js";
import { parseResultValueRef } from "../business/types.js";
import { AppError } from "../errors.js";
import type { ToolRuntime } from "./tools.js";
import { VisualSuggestion } from "./visual-plan.js";

const note = z.string().trim().min(1).max(400);
export const AnalysisPlanInput = z.strictObject({
  kind: z.enum(["lookup", "descriptive", "comparison", "business_decision", "diagnostics", "kpi_readout", "metric_design", "sizing", "data_quality", "validation"]),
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
const ProposedPlan = AnalysisPlanInput.extend({ visualization: VisualSuggestion.optional() });
export type AnalysisPlan = AnalysisPlanInput & { answered_at_lock: number };

const Finding = z.strictObject({
  label: z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N} _（）()%.·-]+$/u),
  value_ref: z.string().max(400),
  column: z.string().min(1).max(256).optional(),
  format: z.enum(["exact", "currency", "percent"]).optional(),
});

// Format decimal text without converting it to a binary float. Never infer a currency unit.
export function findingValue(raw: unknown, format?: string) {
  const value = String(raw);
  if (!["string", "number", "bigint"].includes(typeof raw) || value.length > 256 || !/^-?\d+(?:\.\d+)?$/.test(value))
    throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Findings require an exact numeric cell.");
  if (format !== "currency" && format !== "percent") return value;
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  const digits = format === "percent" ? 4 : 2;
  const cents = BigInt(whole + fraction.padEnd(digits, "0").slice(0, digits)) + BigInt(Number(fraction[digits] ?? 0) >= 5);
  return (value.startsWith("-") && cents ? "-" : "") + String(cents / 100n) + "." + String(cents % 100n).padStart(2, "0") + (format === "percent" ? "%" : "");
}

const ReviewInput = z.strictObject({
  status: z.enum(["supported", "limited"]),
  refs: z.array(z.string().trim().min(1).max(400)).max(16).default([]),
  findings: z.array(Finding).min(1).max(16).optional(),
  limitations: z.array(note).max(6).default([]),
});
export type AnalysisReview = z.infer<typeof ReviewInput>;

const descriptiveGuide = (core: boolean) => `Descriptive statistics guide
Use only the steps relevant to the question. The guide is not a required output format.
- Establish what one row represents, the population, unit, filters and time window. Check whether the data is complete for that scope, sampled, truncated or already aggregated. A distribution of daily averages describes days, not individual events.
- Choose statistics by field and question. For numeric distributions consider valid count, missingness, median and relevant quantiles or spread. For categories use counts and shares with a defined denominator. For time series check coverage, missing periods and whether the latest period is complete. For identifiers check uniqueness and duplicates where relevant.
- Use data_profile for bounded source exploration and result_read(mode="summary") for an overview of saved rows. Summary median is approximate over the first numeric values, distinct counts can be capped, and candidate frequencies may omit the global top categories. Compute a requested percentile or exact Top K directly over the applicable data.
- ${core ? "Use" : "Use result_compute for supported aggregations, shares and rates on complete saved results. For custom calculations use"} result_transform with the saved result as its source and the local table named data. For example, SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY amount) FROM data computes the median of amount. Query the source when saved data lacks the needed rows, fields, grain or freshness. Avoid paging all rows or repeating an equivalent calculation.
- Check material risks, such as JOIN fan-out, denominator coverage or a flagged outlier. Save the values used for the main findings. Review their exact cell refs with analysis_review and write every reviewed ref in full next to its value in the answer, for example res_abc12345#row=0&col=1. A result id without the #row and &col suffix is not a citation. Report the scope and disclose material limitations. A complete saved result can support findings about the saved scope.`;

function reply<T extends Record<string, unknown>>(value: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value };
}

export function analysisWorkflowTools(runtime: ToolRuntime): ToolDefinition[] {
  return [
    defineTool({
      name: "analysis_plan",
      label: "Set analysis and metric scope",
      description: "Record the analysis method, delivery and metric scope. Provide definition_basis (for example, the user's stated calculation or a published metric definition). Use kind=descriptive for distribution, composition or descriptive overviews. "
        + (runtime.loadSkill ? "Use skill_load with statistical-analysis for detailed method guidance when needed. " : "A ready descriptive plan returns a statistics guide. ")
        + "Set needs_clarification and then call ask_user alone if evidence cannot resolve a material choice. Set ready with the confirmed scope after the user answers. No scope tool is needed for an unambiguous simple lookup.",
      parameters: Type.Unsafe<z.infer<typeof ProposedPlan>>(z.toJSONSchema(ProposedPlan, { io: "input" })),
      executionMode: "sequential",
      execute: async (_id, params) => {
        const input = ProposedPlan.safeParse(params);
        if (!input.success) throw new AppError("INVALID_INPUT", "Provide a valid analysis kind, delivery, metric, and definition basis.");
        if (!runtime.setAnalysisPlan) throw new AppError("NO_ACTIVE_TASK", "No running analysis can set its scope");
        const { visualization, ...scope } = input.data;
        const plan = runtime.setAnalysisPlan(scope, visualization);
        const result = reply(plan);
        if (plan.kind === "descriptive" && plan.scope_status === "ready" && !runtime.loadSkill) {
          result.content.push({ type: "text", text: descriptiveGuide(Boolean(runtime.coreTools)) });
        }
        return result;
      },
    }),
    defineTool({
      name: "analysis_review",
      label: "Check evidence before answering",
      description: (runtime.publishPresentation ? "Skip this separate call for a complete grouped dashboard: presentation_publish.dashboard includes the review. " : "")
        + "For numeric answers prefer findings [{label,value_ref,column,format}] with exact column name and no refs. Use percent only on fractional ratios, currency for two decimal places. Reply [[findings]] alone. Otherwise use refs. For planned analyses, review comparability, grain, joins, denominators and any material gaps before answering. Submit the exact saved result or chart cell for each main finding you will report, matching the metric column and row (for example, cite the share column for a share). Include main findings presented in Markdown tables. Use supported when the evidence covers the stated scope. Use limited with limitations for incomplete evidence or causal hypotheses. The service checks the cited cells and session scope. For refs mode only, in the final response write each reviewed ref in full, including #row=…&col=…, next to its value. A result id alone is not a citation.",
      parameters: Type.Unsafe<AnalysisReview>(z.toJSONSchema(ReviewInput, { io: "input" })),
      executionMode: "sequential",
      execute: async (_id, params) => {
        const parsed = ReviewInput.safeParse(params);
        if (!parsed.success) throw new AppError("INVALID_INPUT", "Provide a review status and value refs. Include limitations for a limited finding.");
        if (!runtime.setAnalysisReview) throw new AppError("NO_ACTIVE_TASK", "No running analysis can record evidence");
        const { status, limitations } = parsed.data;
        const findings = parsed.data.findings;
        if (findings && parsed.data.refs.some(ref => !findings.some(item => item.value_ref === ref)))
          throw new AppError("INVALID_INPUT", "When using findings do not add other refs.");
        const refs = [...new Set(findings?.map(item => item.value_ref) ?? parsed.data.refs)];
        const lines: string[] = [];
        if (findings && findings.length !== refs.length)
          throw new AppError("INVALID_INPUT", "Each finding must use a distinct cell.");
        if (status === "supported" && limitations.length)
          throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Supported findings take no limitations. For a material gap use status limited and retain the limitations.");
        if (status === "supported" && !refs.length)
          throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Supported findings need saved value refs. Use limited if a material limitation remains.");
        if (status === "limited" && !limitations.length)
          throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Explain the material limitation for a limited finding.");

        const pages = new Map<string, Awaited<ReturnType<typeof runtime.db.readResult>>>();
        for (const ref of refs) {
          const result = parseResultValueRef(ref);
          if (result) {
            const key = result.id + ":" + result.row;
            const page = pages.get(key) ?? await runtime.db.readResult(result.id, result.row, 1);
            pages.set(key, page);
            if (page.offset !== result.row || !page.rows[0] || result.column >= page.columns.length ||
                result.column >= page.rows[0].length)
              throw new AppError("ANALYSIS_REVIEW_REQUIRED", `Result cell is unavailable: ${ref}`, { review_reason: "cell_missing" });
            if (status === "supported" && page.truncated !== "none")
              throw new AppError("ANALYSIS_REVIEW_REQUIRED", "A cropped result can only support a limited finding about its retained rows.", { review_reason: "truncated" });
            if (status === "supported" && page.synthetic)
              throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Synthetic results require a limited finding that discloses the simulation.", { review_reason: "synthetic" });
            const item = findings?.[lines.length];
            if (item) {
              if (item.column && page.columns[result.column]?.name !== item.column)
                throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Finding column does not match the reviewed cell.");
              const value = findingValue(page.rows[0][result.column], item.format);
              lines.push("- " + item.label + " **" + value + "**（" + ref + "）");
            }
            continue;
          }
          if (findings) throw new AppError("INVALID_INPUT", "Findings require saved result cells.");
          const target = parseArtifactRef(ref);
          if (!target) throw new AppError("ANALYSIS_REVIEW_REQUIRED", `Use an exact saved value ref: ${ref}`, { review_reason: "invalid_ref" });
          const artifact = await runtime.artifacts.ownedBy(target.artifactId, runtime.db.id);
          if (status === "supported" && artifact.source.synthetic)
            throw new AppError("ANALYSIS_REVIEW_REQUIRED", "Synthetic charts require a limited finding that discloses the simulation.", { review_reason: "synthetic" });
          const cell = runtime.artifacts.resolve(ref, artifact);
          if (!cell || (cell.row_index === null && status !== "limited"))
            throw new AppError("ANALYSIS_REVIEW_REQUIRED", `Chart cell is missing: ${ref}`, { review_reason: "cell_missing" });
        }
        runtime.db.assertAssetAccess?.();
        const review = { status, refs, limitations };
        if (findings && limitations.length) lines.push("", "适用范围与限制", ...limitations.map(note => "- " + note));
        runtime.setAnalysisReview(review, findings ? lines.join("\n") : undefined);
        const instruction = [
          refs.length && runtime.wantsPresentation?.() && "Before replying, call presentation_publish with version:1 and components using the reviewed cells. Preserve limitations and avoid duplicate tables.",
          findings && "Reply exactly [[findings]] alone. The server supplies values and citations.",
        ].filter(Boolean).join(" ");
        return instruction ? reply({ ...review, instruction }) : reply(review);
      },
    }),
  ];
}

export type AnswerCheckKind = "scope" | "no_review" | "refs_mismatch";
export interface AnswerCheck {
  ok: boolean;
  /** The answer with any unambiguous bare result id completed to its reviewed cell ref. */
  text: string;
  kind?: AnswerCheckKind;
  missing: string[];
  extra: string[];
  message?: string;
}

const bareValueId = /\b(?:res|art)_[a-z0-9]{8,40}\b(?!#)/g;

/** Models often write the result id and drop the #row=…&col=… suffix. Complete it only when that id leaves exactly one reviewed cell uncited. */
export function completeAnswerRefs(text: string, refs: string[]): string {
  const cited = new Set(answerValueRefs(text));
  const open = new Map<string, string[]>();
  for (const ref of refs) {
    if (cited.has(ref)) continue;
    const id = ref.split("#")[0]!;
    open.set(id, [...(open.get(id) ?? []), ref]);
  }
  if (!open.size) return text;
  const used = new Set<string>();
  return text.replace(bareValueId, token => {
    const only = open.get(token);
    if (only?.length !== 1 || used.has(token)) return token;
    used.add(token);
    return only[0]!;
  });
}

export function checkAnalysisAnswer(plan: AnalysisPlan | undefined, review: AnalysisReview | undefined, text: string): AnswerCheck {
  const none = { missing: [] as string[], extra: [] as string[] };
  if (!plan) return { ok: true, text, ...none };
  if (plan.scope_status === "needs_clarification")
    return { ok: false, kind: "scope", text, ...none, message: "The metric scope still needs a user decision." };
  if (!review)
    return { ok: false, kind: "no_review", text, ...none, message: "Run analysis_review before giving a planned analysis answer." };
  const completed = completeAnswerRefs(text, review.refs);
  const cited = new Set(answerValueRefs(completed));
  const missing = review.refs.filter(ref => !cited.has(ref));
  const extra = [...cited].filter(ref => !review.refs.includes(ref));
  if (missing.length || extra.length)
    return { ok: false, kind: "refs_mismatch", text: completed, missing, extra, message: "The final answer must cite the same saved values checked by analysis_review." };
  return { ok: true, text: completed, ...none };
}

export function analysisAnswerIssue(plan: AnalysisPlan | undefined, review: AnalysisReview | undefined, text: string) {
  return checkAnalysisAnswer(plan, review, text).message;
}

/** Follow-up turn that asks the model to repair only the citations of a rejected answer. */
export function answerRepairPrompt(check: AnswerCheck): string {
  const lines = ["Your last answer was not accepted because its evidence citations do not match the values checked by analysis_review. Fix only the citations and answer again."];
  if (check.kind === "no_review") lines.push("Call analysis_review with the exact saved value refs of the main findings, then cite each of them in the answer.");
  if (check.missing.length)
    lines.push("Cite each of these checked refs in full beside the matching metric and row, in the same Markdown table cell when applicable. Write the whole ref including #row=…&col=…; a result id alone is not a citation:", ...check.missing.map(ref => `- ${ref}`));
  if (check.extra.length)
    lines.push("Remove these unchecked refs. If an unchecked ref is the only citation beside a finding, replace it with a checked ref for that same value. Never substitute evidence for another metric:", ...check.extra.map(ref => `- ${ref}`));
  lines.push("Keep checked refs next to their original values. You may clean up brackets, separators and dangling '等' inside a citation-only group. Preserve all other wording, numbers, units, and Markdown structure. Do not run queries or calculate new results.");
  return lines.join("\n");
}

const valueRefs = /\bres_[a-z0-9]{8,40}#row=\d{1,8}&col=\d{1,4}\b|\bart_[a-z0-9]{8,32}#(?:cell\[[^\]\s]+\]|row=\d+\b)/g;
const fencedBlocks = /^ {0,3}(\x60{3,}|~{3,})([^\r\n\x60~]*)\r?\n[\s\S]*?(?:^ {0,3}\1[\x60~]*[ \t]*(?=\r?$)|(?![\s\S]))/gm;
const withoutAnswerView = (text: string) => text.replace(fencedBlocks, (block, _fence, info: string) =>
  info.trim().split(/\s+/)[0]?.toLowerCase() === "d4t4-view" ? "" : block);
export const answerValueRefs = (text: string) => withoutAnswerView(text).match(valueRefs) ?? [];
export const replaceAnswerValueRefs = (text: string, value: (ref: string) => string) => withoutAnswerView(text).replace(valueRefs, value);

const repairRef = `(?:${valueRefs.source}|${bareValueId.source})`;
const repairToken = `(?:\\x60${repairRef}\\x60|${repairRef})`;
// Treat punctuation as citation syntax only if the entire bracketed group contains citations.
const citationList = `[ \\t]*${repairToken}(?:[ \\t]*[,，、][ \\t]*${repairToken})*(?:[ \\t]*等)?[ \\t]*`;
const repairCitations = new RegExp(`${fencedBlocks.source}|[ \\t]*(?:\\(${citationList}\\)|（${citationList}）|\\[${citationList}\\]|${repairToken})`, "gm");

function citationLayout(text: string) {
  let wording = "";
  let cursor = 0;
  const refsByPosition = new Map<number, string[]>();
  text = text.replace(/\r\n/g, "\n");
  for (const match of text.matchAll(repairCitations)) {
    if (match[1]) continue; // Preserve fenced content, including interactive view operands.
    const index = match.index!;
    wording += text.slice(cursor, index);
    cursor = index + match[0].length;
    const refs = match[0].match(valueRefs);
    if (refs) refsByPosition.set(wording.length, [...(refsByPosition.get(wording.length) ?? []), ...refs]);
  }
  return { wording: wording + text.slice(cursor), refsByPosition };
}

export function citationRepairIssue(original: string | undefined, candidate: AnswerCheck, review: AnalysisReview | undefined) {
  if (!candidate.ok) return "refs_mismatch";
  if (original === undefined) return undefined;
  const before = citationLayout(original);
  const after = citationLayout(candidate.text);
  if (before.wording !== after.wording) return "answer_changed";

  const checked = new Set(review?.refs);
  const alreadyCited = new Set([...before.refsByPosition.values()].flat().filter(ref => checked.has(ref)));
  for (const position of new Set([...before.refsByPosition.keys(), ...after.refsByPosition.keys()])) {
    const originalRefs = before.refsByPosition.get(position) ?? [];
    const repairedRefs = after.refsByPosition.get(position) ?? [];
    // A finding with a citation must still have checked evidence at that location.
    if (originalRefs.length && !repairedRefs.length) return "citation_placement_changed";
    const originalChecked = originalRefs.filter(ref => alreadyCited.has(ref));
    const repairedChecked = repairedRefs.filter(ref => alreadyCited.has(ref));
    if (originalChecked.length !== repairedChecked.length || originalChecked.some((ref, i) => ref !== repairedChecked[i]))
      return "citation_placement_changed";
  }
  return undefined;
}
