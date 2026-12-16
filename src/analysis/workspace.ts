import { z } from "zod";
import type { HistoryStore } from "../agent/history.js";
import type { ArtifactService } from "../artifacts/service.js";
import type { DiagramRenderer } from "../artifacts/diagram-renderer.js";
import { parseResultValueRef } from "../business/types.js";
import type { SharedAssets } from "../db/shared-assets.js";
import { AppError } from "../errors.js";
import { parentResultIds, type ResultMeta, type ResultStore } from "../results/store.js";
import type { SnapshotStore } from "./snapshots.js";

export const WorkspaceQuery = z.strictObject({
  section: z.enum(["datasets", "snapshots", "artifacts", "runs"]).optional(),
  limit: z.number().int().min(1).max(20).optional(),
  cursor: z.string().max(220).regex(/^[A-Za-z0-9_-]+$/).optional(),
  result_id: z.string().regex(/^res_[a-z0-9]{8,32}$/).optional(),
});
export type WorkspaceQuery = z.infer<typeof WorkspaceQuery>;
type Section = NonNullable<WorkspaceQuery["section"]>;
type AssetVersion = NonNullable<ResultMeta["sourceAsset"]>;
type Entry = { id: string; created_at: string; [key: string]: unknown };
const MAX_LINEAGE_RESULTS = 64;

function sessionAsset(history: HistoryStore, shared: SharedAssets | undefined, sessionId: string, ownerKey: string) {
  const { snapshot } = history.getSession(sessionId, ownerKey);
  if (typeof snapshot.assetRef !== "string" || !snapshot.assetRef.startsWith("shared:")) return undefined;
  if (!shared) throw new AppError("ASSET_ACCESS_REVOKED", "The shared connection is unavailable");
  const ref = snapshot.assetRef;
  return { ref, version: shared.versionFor(ownerKey, ref.slice(7)) };
}

function relatedResults(results: ReadonlyMap<string, ResultMeta>, root: string, asset?: AssetVersion): ResultMeta[] | undefined {
  const visited = new Set<string>();
  const path = new Set<string>();
  const ordered: ResultMeta[] = [];
  function visit(id: string): boolean {
    if (path.has(id)) return false;
    if (visited.has(id)) return true;
    const meta = results.get(id);
    if (!meta || ordered.length >= MAX_LINEAGE_RESULTS) return false;
    ordered.push(meta);
    path.add(id);
    const parents = parentResultIds(meta);
    if (parents.length) {
      if (!parents.every(visit)) return false;
    } else if (!meta.synthetic && (asset || meta.sourceAsset)) {
      if (!asset || meta.sourceAsset?.ref !== asset.ref || meta.sourceAsset.version !== asset.version) return false;
    }
    path.delete(id);
    visited.add(id);
    return true;
  }
  return visit(root) ? ordered : undefined;
}

export async function assertWorkspaceResult(store: ResultStore, sessionId: string, id: string, asset?: AssetVersion) {
  const results = new Map((await store.listBySession(sessionId)).map(meta => [meta.id, meta]));
  if (!relatedResults(results, id, asset)) throw new AppError("RESULT_NOT_FOUND", "The saved result is unavailable for workspace reuse");
}

/**
 * Optional eligibility for exploring an existing result, independent of permission to read its page.
 * Reuse the page metadata and load only its ancestors, avoiding a catalog scan on every page request.
 */
export async function resultTrendEligible(
  { history, results, sharedAssets }: { history: HistoryStore; results: ResultStore; sharedAssets?: SharedAssets },
  ownerKey: string, root: ResultMeta,
): Promise<boolean> {
  try {
    if (!Number.isInteger(root.rowCount) || root.rowCount < 2 || root.rowCount > 500 || root.columns.length < 2) return false;
    const asset = sessionAsset(history, sharedAssets, root.sessionId, ownerKey);
    const nodes = new Map([[root.id, root]]);
    for (const meta of nodes.values()) {
      if (meta.truncated !== "none" || meta.error || meta.synthetic || meta.business) return false;
      const parents = parentResultIds(meta);
      if (meta.lineage_v2 && (meta.lineage_v2.version !== 2 || !parents.length)) return false;
      if (meta.lineage && !parents.includes(meta.lineage.parent_result_id)) return false;
      for (const id of parents) {
        if (nodes.has(id)) continue;
        if (nodes.size >= MAX_LINEAGE_RESULTS) return false;
        const parent = await results.get(id);
        if (!parent || parent.id !== id || parent.sessionId !== root.sessionId) return false;
        nodes.set(id, parent);
      }
    }
    if (!relatedResults(nodes, root.id, asset)) return false;
    if (nodes.size === 1) return true;
    const current = sessionAsset(history, sharedAssets, root.sessionId, ownerKey);
    return current?.ref === asset?.ref && current?.version === asset?.version;
  } catch {
    // Revoked access or unresolvable lineage disables this action without changing saved-page semantics.
    return false;
  }
}

function dataset(meta: ResultMeta, lineage: ResultMeta[]) {
  return {
    id: meta.id,
    created_at: meta.createdAt,
    label: meta.label?.slice(0, 100),
    version: meta.id,
    source: meta.upload ? "upload" : meta.lineage_v2?.operation ?? meta.lineage?.operation ?? "query",
    row_count: meta.rowCount, bytes: meta.bytes,
    completeness: lineage.some(node => node.error) ? "failed"
      : lineage.some(node => node.truncated !== "none") ? "partial" : "complete",
    column_count: meta.columns.length,
    columns: meta.columns.slice(0, 12).map(({ name, type }) => ({ name: name.slice(0, 80), type: type.slice(0, 48) })),
    parents: meta.lineage_v2?.parents ?? parentResultIds(meta).map(result_id => ({ result_id })),
    ...(meta.synthetic ? { synthetic: true } : {}),
    ...(meta.taskId ? { task_id: meta.taskId } : {}),
  };
}

const Cursor = z.tuple([
  z.string().max(64), z.enum(["datasets", "snapshots", "artifacts", "runs"]),
  z.string().max(36), z.string().max(48), z.string().max(64),
]);

export class AnalysisWorkspace {
  constructor(
    private readonly history: HistoryStore,
    private readonly results: ResultStore,
    private readonly snapshots: SnapshotStore,
    private readonly artifacts: ArtifactService,
    private readonly diagrams: DiagramRenderer,
    private readonly shared?: SharedAssets,
  ) {}

  private asset(sessionId: string, ownerKey: string): AssetVersion | undefined {
    return sessionAsset(this.history, this.shared, sessionId, ownerKey);
  }

  async authorizedLineages(sessionId: string, ownerKey: string, ids: string[]) {
    const asset = this.asset(sessionId, ownerKey);
    const results = new Map((await this.results.listBySession(sessionId)).map(meta => [meta.id, meta]));
    const lineages = ids.map(id => {
      const nodes = relatedResults(results, id, asset);
      if (!nodes) throw new AppError("RESULT_NOT_FOUND", "Dataset unavailable for presentation");
      return nodes;
    });
    const recheck = () => this.recheck(sessionId, ownerKey, asset);
    recheck();
    return { lineages, recheck };
  }

  async authorize(sessionId: string, ownerKey: string, id: string): Promise<void> {
    const asset = this.asset(sessionId, ownerKey);
    if (asset) await assertWorkspaceResult(this.results, sessionId, id, asset);
    this.recheck(sessionId, ownerKey, asset);
  }

  private recheck(sessionId: string, ownerKey: string, asset?: AssetVersion) {
    const current = this.asset(sessionId, ownerKey);
    if (current?.ref !== asset?.ref || current?.version !== asset?.version) {
      throw new AppError("ASSET_CHANGED", "The shared connection changed during workspace discovery");
    }
  }

  async list(sessionId: string, ownerKey: string, input: WorkspaceQuery) {
    const query = WorkspaceQuery.parse(input);
    const asset = this.asset(sessionId, ownerKey);
    const section = query.section ?? "datasets";
    const limit = query.limit ?? (section === "datasets" ? 6 : 12);
    if (query.result_id && section !== "datasets") throw new AppError("INVALID_INPUT", "Result filters are only available for datasets");
    const cursor = this.cursor(query.cursor, sessionId, section, query.result_id);
    const results = new Map((await this.results.listBySession(sessionId)).map(meta => [meta.id, meta]));
    const getLineage = (id: string) => relatedResults(results, id, asset);
    const visible = (id: string) => Boolean(getLineage(id));
    let entries: Entry[];
    if (section === "datasets") {
      if (query.result_id && !visible(query.result_id)) throw new AppError("RESULT_NOT_FOUND", "The dataset is unavailable in this workspace");
      const selected = query.result_id ? getLineage(query.result_id)! : [...results.values()];
      entries = selected.flatMap(meta => {
        const lineage = getLineage(meta.id);
        return lineage ? [dataset(meta, lineage)] : [];
      });
    } else if (section === "snapshots") {
      entries = (await this.snapshots.list(sessionId)).filter(item => visible(item.result_id)).map(item => ({
        id: item.id, created_at: item.created_at, label: item.name.slice(0, 120), result_id: item.result_id,
      }));
    } else if (section === "artifacts") {
      const [charts, diagrams, batches] = await Promise.all([
        this.artifacts.listBySession(sessionId, true), this.diagrams.list(sessionId), this.results.batches.listBySession(sessionId),
      ]);
      const index = new Map(charts.map(item => [item.id, item]));
      entries = [
        ...batches.flatMap(batch => (batch.files ?? []).filter(file => visible(file.result_id)).map(file => ({
          ...file, type: "calculation_file", created_at: batch.results[0]!.meta.createdAt, execution_id: batch.id,
        }))),
        ...charts.filter(item => visible(item.result_id)).map(item => ({
          id: item.id, created_at: item.created_at, type: "chart", label: item.title.slice(0, 100),
          result_id: item.result_id, archived: Boolean(item.archived),
        })),
        ...diagrams.filter(item => !asset || (item.links.length > 0 && item.links.every(link => {
          const id = link.type === "result" ? link.id : parseResultValueRef(link.id)?.id
            ?? index.get(link.id.split("#")[0]!)?.result_id;
          return id !== undefined && visible(id);
        }))).map(item => ({
          id: item.id, created_at: item.created_at, type: item.kind, label: item.title.slice(0, 100),
        })),
      ];
    } else {
      const commits = await this.results.batches.listBySession(sessionId);
      const byTask = new Map<string, typeof commits>();
      for (const batch of commits) {
        const taskBatches = byTask.get(batch.taskId);
        if (taskBatches) taskBatches.push(batch);
        else byTask.set(batch.taskId, [batch]);
      }
      entries = this.history.listTasks(sessionId, ownerKey).map(task => {
        const batches = byTask.get(task.id) ?? [];
        const outputs = [...new Set([...task.results, ...batches.flatMap(batch => batch.results.map(item => item.meta.id))])].filter(visible);
        return {
          id: task.id, created_at: task.created_at, status: task.status, started_at: task.started_at,
          finished_at: task.finished_at, result_count: outputs.length, result_ids: outputs.slice(0, 12),
          executions: batches.filter(b => b.results.length && b.results.every(item => visible(item.meta.id)))
            .slice(0, 8).map(b => ({ id: b.id, duration_ms: b.results[0]!.meta.durationMs,
              outputs: b.results.length, files: b.files?.length ?? 0,
              bytes: b.results.reduce((sum, item) => sum + item.meta.bytes, 0) })),
          execution_ids: batches.filter(batch => batch.results.length
            && batch.results.every(item => visible(item.meta.id))).map(batch => batch.id).slice(0, 8),
          error_code: task.error?.code,
        };
      });
    }
    this.recheck(sessionId, ownerKey, asset);
    entries.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
    const after = cursor ? entries.filter(entry =>
      entry.created_at.localeCompare(cursor[3]) < 0 ||
      (entry.created_at === cursor[3] && entry.id.localeCompare(cursor[4]) < 0)) : entries;
    const page = after.slice(0, limit);
    const tail = page.at(-1);
    return {
      section, entries: page,
      next_cursor: after.length > limit && tail
        ? Buffer.from(JSON.stringify([sessionId, section, query.result_id ?? "", tail.created_at, tail.id])).toString("base64url")
        : null,
    };
  }

  private cursor(raw: string | undefined, sessionId: string, section: Section, filter?: string) {
    if (!raw) return undefined;
    try {
      const cursor = Cursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
      if (cursor[0] !== sessionId || cursor[1] !== section || cursor[2] !== (filter ?? "")) throw new Error("Cursor scope");
      return cursor;
    } catch {
      throw new AppError("INVALID_INPUT", "Invalid workspace cursor");
    }
  }
}
