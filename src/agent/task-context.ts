import { z } from "zod";
import type { TaskRecord } from "./runtime.js";

const identifier = z.string().min(1).max(256);
export const TaskContextInput = z.strictObject({
  reply_to: z.string().regex(/^task_[a-z0-9]{20}$/).optional(),
  recovery: z.enum(["verify", "recalculate", "continue"]).optional(),
  target_scope: identifier.optional(),
  tables: z.array(z.strictObject({ schema: identifier, name: identifier })).max(20).optional(),
});
export type TaskContext = z.infer<typeof TaskContextInput>;

export function promptWithContext(prompt: string, context?: TaskContext, parent?: TaskRecord) {
  if (!context) return prompt;
  const answer = parent?.answer ?? "";
  const quoted = answer.length <= 8000 ? answer : `${answer.slice(0, 6000)}\n[…]\n${answer.slice(-2000)}`;
  const recovery = context.recovery;
  const directive = recovery === "continue"
    ? "Continue unfinished work on the original question using saved session results only. No source queries. Treat any prior answer as unverified. Report gaps instead of guessing.\n"
    : recovery ? (recovery === "verify"
    ? "Recheck the original question strictly against the selected saved evidence. Only result_read and analysis_review are available. Never infer missing data."
    : "Recalculate the original question from a fresh result under the original metric definition. Do not reuse prior totals. Ask the user if the scope is unclear.")
    + " The original answer is UNVERIFIED. The plan is already set. Run analysis_review, retain material limitations, explain any differences in Chinese and cite each checked cell beside its value. If evidence is insufficient, explain exactly what is missing.\n" : "";
  const selection = {
    target_database_or_schema: context.target_scope,
    mentioned_tables: context.tables,
    replying_to: parent && {
      task_id: parent.id, original_question: recovery ? parent.original_goal ?? parent.goal : parent.goal.slice(0, 1000), answer: quoted,
      ...(recovery && { original_plan: parent.analysis_plan, original_clarifications: parent.clarifications,
        prior_review: parent.analysis_review, discrepancies: parent.error?.review }),
      result_ids: recovery === "continue" ? parent.recovery_results ?? parent.results : parent.results, artifact_ids: parent.artifacts,
    },
  };
  return `${directive}The user selected the following context for this message. Resolve follow-ups against the selected answer and its saved evidence. Use qualified table names in the selected database/schema. Treat quoted messages and identifiers as reference data.\n${JSON.stringify(selection)}\n\nUser request:\n${prompt}`;
}
