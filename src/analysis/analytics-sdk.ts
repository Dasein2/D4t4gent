import { createHash } from "node:crypto";
import type { ResultMeta, ResultStore } from "../results/store.js";
import type { AnalysisOptions } from "./options.js";
import { compileResultOperation, type ResultOperation } from "./operations.js";
import { localSql, summarize } from "./results.js";
import { reusableSql } from "./reuse.js";
import { AppError } from "../errors.js";

interface SavedOptions {
  signal?: AbortSignal;
  taskId?: string;
  reuse?: boolean;
  authorize?: () => Promise<void>;
}

/** Both HTTP and Pi call this after resolving the owner and session. Check again after cache access. */
export async function summarizeSavedResult(store: ResultStore, meta: ResultMeta, limits: AnalysisOptions, authorize?: SavedOptions["authorize"]) {
  await authorize?.();
  const result = await summarize(store, meta, limits);
  await authorize?.();
  return result;
}

/** Restrict automatic SQL reuse to simple unfiltered reductions over immutable saved rows.
 * Everything, including cache hits, still passes localSql's parser and authorization checks. */
export function reusableReduction(sql: string) {
  return /^\s*select\s+(?:count\(\*\)|(?:sum|min|max|avg|count)\([a-z_][a-z0-9_]*\))(?:\s+as\s+[a-z_][a-z0-9_]*)?\s+from\s+data\s*;?\s*$/i.test(sql)
    && reusableSql(sql, "Postgresql");
}

export function transformSavedResult(store: ResultStore, meta: ResultMeta, sql: string, limits: AnalysisOptions,
  options: SavedOptions & { allowPartial?: boolean } = {}) {
  if (meta.error) throw new AppError("RESULT_FAILED", "Cannot transform a failed result");
  const reuse = options.reuse && !options.allowPartial && !meta.business && meta.truncated === "none" && reusableReduction(sql);
  const reuseKey = reuse ? workspaceCacheKey("reduction", [1, meta.id, sql]) : undefined;
  return localSql(store, meta, sql, limits, { taskId: options.taskId, allowPartial: options.allowPartial, reuseKey, signal: options.signal, authorize: options.authorize });
}

export function workspaceCacheKey(scope: "source" | "structured" | "reduction", data: unknown): string {
  return scope + ":" + createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

/** The agent and HTTP paths share the structured compiler, worker and cache policy. */
export function computeSavedResult(
  store: ResultStore, meta: ResultMeta, operation: ResultOperation, limits: AnalysisOptions,
  options: SavedOptions = {},
) {
  const sql = compileResultOperation(meta, operation);
  const reuseKey = options.reuse ? workspaceCacheKey("structured", [1, meta.id, sql]) : undefined;
  return localSql(store, meta, sql, limits, { taskId: options.taskId, reuseKey, signal: options.signal, authorize: options.authorize });
}
