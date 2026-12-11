import { createHash } from "node:crypto";
import type { ResultMeta, ResultStore } from "../results/store.js";
import type { AnalysisOptions } from "./options.js";
import { compileResultOperation, type ResultOperation } from "./operations.js";
import { localSql } from "./results.js";

export function workspaceCacheKey(scope: "source" | "structured", data: unknown): string {
  return scope + ":" + createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

/** The agent and HTTP paths share the structured compiler, worker and cache policy. */
export function computeSavedResult(
  store: ResultStore, meta: ResultMeta, operation: ResultOperation, limits: AnalysisOptions,
  options: { taskId?: string; reuse?: boolean; authorize?: () => Promise<void> } = {},
) {
  const sql = compileResultOperation(meta, operation);
  const reuseKey = options.reuse ? workspaceCacheKey("structured", [1, meta.id, sql]) : undefined;
  return localSql(store, meta, sql, limits, { taskId: options.taskId, reuseKey, authorize: options.authorize });
}
