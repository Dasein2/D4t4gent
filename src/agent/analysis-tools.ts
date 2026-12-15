import { Type } from "typebox";
import { z } from "zod";
import { ResultOperation } from "../analysis/operations.js";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ToolRuntime } from "./tools.js";
import { AppError } from "../errors.js";

const id = Type.String({ minLength: 1, maxLength: 80 });
const sql = Type.String({
  minLength: 1,
  maxLength: 30_000,
  description:
    "One PostgreSQL-dialect SELECT over table data (the stored result). No source query, files or extensions.",
});
const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
function output(value: unknown) {
  const text = JSON.stringify(value);
  return {
    content: [
      {
        type: "text" as const,
        text: text.length > 12_000 ? text.slice(0, 12_000) + "\n[Output clipped; narrow the request]" : text,
      },
    ],
    details: value as Record<string, unknown>,
  };
}

export const OverviewInput = Type.Object({
  schema: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  objects: Type.Optional(Type.Array(Type.Object({
    name: Type.String({ minLength: 1, maxLength: 256 }),
    schema: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 20 })),
});

export async function catalogOverview(runtime: ToolRuntime, p: Type.Static<typeof OverviewInput>) {
  return output(await runtime.db.catalogOverview(p.schema ?? runtime.targetScope?.(), p.limit ?? 12, p.objects));
}

export function analysisTools(runtime: ToolRuntime): ToolDefinition[] {
  const { db } = runtime;
  return [
    defineTool({
      name: "result_compute",
      label: "Compute on a complete saved result",
      description: "Filter, group, sum, count, sort, or compute shares and rates on a complete saved result. rates divide the summed numerator by the summed denominator per group, returning null for missing components or a zero denominator. Use only when scope, freshness, detail, and additive components satisfy the question. Each option is structured; do not pass SQL.",
      parameters: Type.Object({ result_id: id, operation: Type.Unsafe<ResultOperation>(z.toJSONSchema(ResultOperation, { io: "input" })) }, { additionalProperties: false }),
      executionMode: "sequential",
      annotations: { ...annotations, readOnlyHint: false },
      execute: async (_id, p, signal) => {
        const m = await db.resultCompute(p.result_id, p.operation, runtime.currentTaskId(), runtime.recoveryMode?.() === "recalculate", signal);
        return output({ result_id: m.id, rows: m.rowCount, preview: m.preview.slice(0, 5), columns: m.columns, lineage: m.lineage, executed_at: m.createdAt, warnings: m.warnings,
          ...(m.cached ? { cached: true, cache_age_ms: m.cacheAgeMs } : {}) });
      },
    }),
    defineTool({
      name: "catalog_overview",
      label: "Catalog overview",
      description:
        "Overview of tables, time columns, primary keys and relationships. Pass objects for relationships among those tables only; otherwise limit bounds the catalog sample. Name matches are hints, not foreign keys. Verify JOIN cardinality before aggregating.",
      parameters: OverviewInput,
      executionMode: "parallel",
      annotations,
      execute: async (_id, p) => catalogOverview(runtime, p),
    }),
    defineTool({
      name: "result_transform",
      label: "Analyze stored rows with SQL",
      description:
        "Run PostgreSQL SELECT on a stored result or named snapshot, exposed as the local table named data (for example SELECT count(*) FROM data). This does not query the source. " +
        "Use for aggregation, filtering or sorting. For a top-N sum use SELECT sum(metric) AS total FROM (SELECT metric FROM data ORDER BY metric DESC LIMIT N) AS ranked (substitute actual field and N). Avoid array_agg, string_agg and other unsupported functions. Returns a new result_id with parent lineage and preserves decimal precision. Snapshots must be complete.",
      parameters: Type.Object({
        source: Type.Object({
          kind: Type.Union([Type.Literal("result"), Type.Literal("snapshot")]),
          id,
        }, { description: "A result_id (kind=result) or snapshot_id (kind=snapshot)", additionalProperties: false }),
        sql,
        allow_partial: Type.Optional(Type.Boolean({ description: "Allow an incomplete result only with kind=result; default false" })),
      }, { additionalProperties: false }),
      executionMode: "sequential",
      annotations: { ...annotations, readOnlyHint: false },
      execute: async (_id, p, signal) => {
        if (p.source.kind === "snapshot" && p.allow_partial) {
          throw new AppError("INVALID_INPUT", "allow_partial is only supported for a result source; snapshots must be complete");
        }
        const taskId = runtime.currentTaskId();
        const recalculate = runtime.recoveryMode?.() === "recalculate";
        const fresh: [boolean?, AbortSignal?] = signal || recalculate ? [recalculate, signal] : [];
        const m = p.source.kind === "snapshot"
          ? await db.snapshotQuery(p.source.id, p.sql, taskId, ...fresh)
          : await db.resultSql(p.source.id, p.sql, p.allow_partial ?? false, taskId, ...fresh);
        return output({
          result_id: m.id,
          ...(m.rowCount === 1 && m.columns.length === 1 && m.truncated === "none" && !runtime.analysisPlan?.()
            ? { citation: m.id + "#row=0&col=0", next: "Complete scalar. Cite this value directly and finish. No analysis_review without a plan." } : {}),
          rows: m.rowCount,
          truncated: m.truncated,
          ...(m.cached ? { cached: true, cache_age_ms: m.cacheAgeMs, executed_at: m.createdAt } : {}),
          preview: m.preview,
          columns: m.columns,
          lineage: m.lineage,
          warnings: m.warnings,
        });
      },
    }),
    defineTool({
      name: "snapshot_create",
      label: "Pin local snapshot",
      description:
        "Name a complete, bounded stored result for repeated use in this session. Does not copy or refresh source data. Query with result_transform using kind=snapshot.",
      parameters: Type.Object({
        result_id: id,
        name: Type.String({ minLength: 1, maxLength: 120 }),
      }),
      executionMode: "sequential",
      annotations: { ...annotations, readOnlyHint: false },
      execute: async (_id, p) => output(await db.snapshotCreate(p.result_id, p.name)),
    }),
    defineTool({
      name: "snapshot_list",
      label: "List local snapshots",
      description: "List this session's pinned local results and original creation times.",
      parameters: Type.Object({}),
      executionMode: "parallel",
      annotations,
      execute: async () => output(await db.snapshotList()),
    }),
    defineTool({
      name: "snapshot_drop",
      label: "Unpin local snapshot",
      description: "Remove a local snapshot name, not its source result or source database objects.",
      parameters: Type.Object({ snapshot_id: id }),
      executionMode: "sequential",
      annotations: { ...annotations, readOnlyHint: false },
      execute: async (_id, p) => {
        await db.snapshotDrop(p.snapshot_id);
        return output({ unpinned: p.snapshot_id });
      },
    }),
    defineTool({
      name: "chart_list",
      label: "List charts",
      description: "List chart artifacts in this session; immutable evidence survives archival.",
      parameters: Type.Object({
        include_archived: Type.Optional(Type.Boolean()),
      }),
      executionMode: "parallel",
      annotations,
      execute: async (_id, p) => output(await runtime.artifacts.listBySession(db.id, p.include_archived)),
    }),
    defineTool({
      name: "chart_archive",
      label: "Archive a chart",
      description:
        "When requested by the user, archive or restore a chart in the working list without breaking report refs. Does not reset the per-task artifact budget.",
      parameters: Type.Object({
        chart_id: id,
        archived: Type.Optional(Type.Boolean()),
      }),
      executionMode: "sequential",
      annotations: { ...annotations, readOnlyHint: false },
      execute: async (_id, p) => {
        await runtime.artifacts.archive(p.chart_id, db.id, p.archived ?? true);
        return output({ chart_id: p.chart_id, archived: p.archived ?? true });
      },
    }),
    defineTool({
      name: "chart_revise",
      label: "Revise chart title",
      description:
        "When the user asks to rename a chart, create a revision with a new title. The original chart and its refs remain valid.",
      parameters: Type.Object({
        chart_id: id,
        title: Type.String({ minLength: 1, maxLength: 200 }),
      }),
      executionMode: "sequential",
      annotations: { ...annotations, readOnlyHint: false },
      execute: async (_id, p) => {
        const original = await runtime.artifacts.ownedBy(p.chart_id, db.id);
        const { artifact } = await runtime.artifacts.createChart({
          sessionId: db.id,
          taskId: runtime.currentTaskId(),
          spec: { ...original.spec, title: p.title },
        });
        return output({ chart_id: artifact.id, revises: original.id });
      },
    }),
  ];
}

export function recoveryHint(error: unknown): string {
  if (!(error instanceof AppError))
    return "Narrow the request and inspect session capabilities; do not repeat the same failing call.";
  if (error.details?.worker_reason)
    return "Worker unavailable. Do not retry local SQL calculations. Use isolated Python only if available and permitted, otherwise report incomplete.";
  switch (error.code) {
    case "QUERY_TIMEOUT":
      return "The connection SQL time limit was reached. Do not widen/repeat the scan. Check session_info; if unavailable, stop and request reconnect. Otherwise inspect partition filters/plan or summarize saved evidence. Timeout changes require connection settings, not SQL.";
    case "QUERY_COST_EXCEEDED":
      return "Add selective WHERE/partition filters or use a read replica. LIMIT does not reduce all scan costs.";
    case "QUERY_BUDGET_EXCEEDED":
      return "Stop querying; use stored results and state any missing evidence.";
    case "CHART_RESULT_TRUNCATED":
      return "Rerun a reduced/aggregated source query; paging cannot recover unstored rows.";
    case "FEATURE_UNSUPPORTED":
      return "Use session_info to inspect supported engine features and choose another method.";
    case "SESSION_UNAVAILABLE":
      return "Read stored results; reconnect before further source queries.";
    case "SANDBOX_UNAVAILABLE":
      return "The isolated runner is unavailable. Continue with existing stored-result tools if they can answer the question.";
    case "SANDBOX_RESOURCE_LIMIT":
    case "SANDBOX_TIMEOUT":
      return "Use fewer or smaller saved inputs or simplify the computation.";
    default:
      return "Check the error details, adjust parameters/SQL, and do not repeat the identical call.";
  }
}
