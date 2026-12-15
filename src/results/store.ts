import { createReadStream, createWriteStream, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import type { ColumnMeta } from "../db/engines/base.js";
import { ResultBatches } from "./batches.js";

export interface ExecutionLineage {
  version: 2;
  parents: { result_id: string; version: string; alias: string }[];
  execution_id: string;
  operation: "python";
}

export interface ResultMeta {
  id: string;
  sessionId: string;
  taskId?: string;
  label?: string;
  sql: string;
  columns: ColumnMeta[];
  rowCount: number;
  bytes: number;
  truncated: "none" | "rows" | "bytes";
  durationMs: number;
  createdAt: string;
  /** First rows kept inline so previews never touch disk. */
  preview: unknown[][];
  previewRows: number;
  error?: string;
  warnings?: string[];
  cached?: boolean;
  cacheAgeMs?: number;
  reuseKey?: string;
  timezone?: string;
  business?: import("../business/types.js").BusinessEvidence;
  lineage?: { parent_result_id: string; operation: string; parameters?: unknown };
  lineage_v2?: ExecutionLineage;
  upload?: { batchId: string; filename: string; sheet: string; sha256: string };
  synthetic?: true;
  sourceAsset?: { ref: string; version: number };
  privacy?: { masked_columns: string[]; boundary: "output-name-defense-in-depth" };
}

export function parentResultIds(meta: Pick<ResultMeta, "lineage" | "lineage_v2">): string[] {
  return meta.lineage_v2?.parents.map(parent => parent.result_id)
    ?? (meta.lineage ? [meta.lineage.parent_result_id] : []);
}

export interface ResultPage {
  upload?: ResultMeta["upload"];
  id: string;
  columns: ColumnMeta[];
  rows: unknown[][];
  offset: number;
  rowCount: number;
  nextOffset: number | null;
  truncated: ResultMeta["truncated"];
  createdAt: string;
  sql: string;
  // Used by evidence review to distinguish synthetic observations from source facts.
  synthetic?: true;
}

const META_SUFFIX = ".meta.json";
const DATA_SUFFIX = ".ndjson";

export class ResultWriter {
  private readonly stream: ReturnType<typeof createWriteStream>;
  private closed = false;
  private bytes = 0;
  private rows = 0;
  private readonly preview: unknown[][] = [];
  private columns: ColumnMeta[] = [];

  constructor(
    private readonly store: ResultStore,
    readonly id: string,
    private readonly sessionId: string,
    private readonly sql: string,
    private readonly previewRows: number,
    private readonly taskId?: string,
    private readonly label?: string,
  ) {
    this.stream = createWriteStream(store.dataPath(id), { flags: "wx" });
  }

  setColumns(columns: ColumnMeta[]): void {
    this.columns = columns;
  }

  async append(row: unknown[]): Promise<void> {
    if (this.closed) throw new Error("result writer is closed");
    if (this.preview.length < this.previewRows) this.preview.push(row);
    this.rows += 1;
    const line = `${JSON.stringify(row)}\n`;
    this.bytes += Buffer.byteLength(line);
    const ok = this.stream.write(line);
    if (!ok) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          this.stream.off("error", onError);
          resolve();
        };
        const onError = (error: Error) => {
          this.stream.off("drain", onDrain);
          reject(error);
        };
        this.stream.once("drain", onDrain);
        this.stream.once("error", onError);
      });
    }
  }

  async finish(truncated: ResultMeta["truncated"], durationMs: number, publish = true): Promise<ResultMeta> {
    await this.close();
    const meta: ResultMeta = {
      id: this.id,
      sessionId: this.sessionId,
      taskId: this.taskId,
      label: this.label,
      sql: this.sql,
      columns: this.columns,
      rowCount: this.rows,
      bytes: this.bytes,
      truncated,
      durationMs,
      createdAt: new Date().toISOString(),
      preview: this.preview,
      previewRows: this.preview.length,
    };
    if (publish) await this.store.saveMeta(meta);
    return meta;
  }

  async abort(error: string): Promise<ResultMeta> {
    await this.close();
    const meta: ResultMeta = {
      id: this.id,
      sessionId: this.sessionId,
      taskId: this.taskId,
      label: this.label,
      sql: this.sql,
      columns: this.columns,
      rowCount: this.rows,
      bytes: this.bytes,
      truncated: "none",
      durationMs: 0,
      createdAt: new Date().toISOString(),
      preview: this.preview,
      previewRows: this.preview.length,
      error,
    };
    await this.store.saveMeta(meta);
    return meta;
  }

  private async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolve) => this.stream.end(() => resolve()));
  }
}

export class ResultStore {
  readonly batches: ResultBatches;
  readonly uploads: ResultBatches;
  private static readonly writes = new Map<string, Promise<unknown>>();
  /** Coordinates source and local writers in this single-process service so quotas cannot race. */
  serializeWrite<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const key = this.root + ":" + sessionId;
    const previous = ResultStore.writes.get(key) ?? Promise.resolve();
    const next = previous.then(operation, operation), settled = next.then(() => undefined, () => undefined);
    ResultStore.writes.set(key, settled);
    void settled.then(() => { if (ResultStore.writes.get(key) === settled) ResultStore.writes.delete(key); });
    return next;
  }
  constructor(private readonly root: string) {
    this.batches = new ResultBatches(root);
    this.uploads = new ResultBatches(root, "uploads");
  }
  get directory() { return this.root; }

  dataPath(id: string): string {
    return join(this.root, `${id}${DATA_SUFFIX}`);
  }

  metaPath(id: string): string {
    return join(this.root, `${id}${META_SUFFIX}`);
  }

  async create(options: {
    /** Internal preallocation lets a terminated local worker clean up partial output. */
    id?: string;
    sessionId: string;
    sql: string;
    previewRows: number;
    taskId?: string;
    label?: string;
  }): Promise<ResultWriter> {
    await mkdir(this.root, { recursive: true });
    const id = options.id ?? `res_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    if (!/^res_[a-z0-9]{8,32}$/.test(id)) throw new Error("Invalid result id");
    return new ResultWriter(this, id, options.sessionId, options.sql, options.previewRows, options.taskId, options.label);
  }

  async saveMeta(meta: ResultMeta): Promise<void> {
    await writeFile(this.metaPath(meta.id), JSON.stringify(meta, null, 2), "utf8");
  }

  publishMeta(meta: ResultMeta): void {
    const path = this.metaPath(meta.id);
    const pending = path + ".pending";
    try {
      writeFileSync(pending, JSON.stringify(meta), { mode: 0o600, flag: "wx" });
      renameSync(pending, path);
    } finally {
      rmSync(pending, { force: true });
    }
  }

  async recoverLegacyWrites(olderThan = Date.now() - 15 * 60_000) {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const result = /^(res_[a-f0-9]{20})\.(?:ndjson|meta\.json\.pending)$/.exec(entry.name);
      if (!result || (entry.name.endsWith(DATA_SUFFIX) && existsSync(this.metaPath(result[1]!)))) continue;
      const path = join(this.root, entry.name);
      if ((await stat(path)).mtimeMs < olderThan) await rm(path, { force: true });
    }
  }

  async get(id: string): Promise<ResultMeta | undefined> {
    if (!/^res_[a-z0-9]{8,32}$/i.test(id)) return undefined;
    try {
      return JSON.parse(await readFile(this.metaPath(id), "utf8")) as ResultMeta;
    } catch {
      return (await this.batches.getResult(id)) ?? this.uploads.getResult(id);
    }
  }

  private storedDataPath(meta: ResultMeta): string {
    if (meta.upload) return this.uploads.dataPath(meta.upload.batchId, meta.id);
    return meta.lineage_v2
      ? this.batches.dataPath(meta.lineage_v2.execution_id, meta.id)
      : this.dataPath(meta.id);
  }

  async read(id: string, offset: number, limit: number, cellLimit = 2_000): Promise<ResultPage | undefined> {
    const meta = await this.get(id);
    if (!meta) return undefined;
    const path = this.storedDataPath(meta);
    if (!existsSync(path)) {
      if (meta.lineage_v2 || meta.upload) throw new Error("Saved result data file is missing");
      return { ...meta, rows: meta.preview, offset: 0, nextOffset: null };
    }
    const rows: unknown[][] = [];
    const start = Math.max(0, offset);
    const max = Math.max(1, Math.min(1_000, limit));
    let index = 0;
    let nextOffset: number | null = null;
    const input = createReadStream(path);
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        if (!line) continue;
        if (index < start) {
          index += 1;
          continue;
        }
        if (rows.length >= max) {
          nextOffset = index;
          break;
        }
        rows.push(JSON.parse(line) as unknown[]);
        index += 1;
      }
      if (nextOffset === null && rows.length < max) nextOffset = null;
    } finally {
      reader.close();
      input.destroy();
    }
    return {
      id,
      columns: meta.columns,
      rows: rows.map((row) => row.map((cell) => truncateCell(cell, cellLimit))),
      offset: start,
      rowCount: meta.rowCount,
      nextOffset,
      truncated: meta.truncated,
      createdAt: meta.createdAt,
      sql: meta.sql,
      ...(meta.upload && { upload: meta.upload }),
      ...(meta.synthetic ? { synthetic: true as const } : {}),
    };
  }

  /**
   * Streams every stored row once. `read()` pages from the start of the file each time, so a full
   * export through it would be quadratic; exports of large results need a single forward pass.
   */
  async *iterateRows(id: string): AsyncGenerator<unknown[]> {
    const meta = await this.get(id);
    if (!meta) return;
    const path = this.storedDataPath(meta);
    if (!existsSync(path)) {
      if (meta.lineage_v2 || meta.upload) throw new Error("Saved result data file is missing");
      if (meta.preview.length !== meta.rowCount) throw new Error(`Result ${id} data file is missing`);
      yield* meta.preview;
      return;
    }
    const input = createReadStream(path);
    const reader = createInterface({ input, crlfDelay: Infinity });
    let count = 0;
    try {
      for await (const line of reader) {
        if (!line) continue;
        count += 1;
        yield JSON.parse(line) as unknown[];
      }
      if (count !== meta.rowCount) throw new Error(`Result ${id} row count does not match metadata`);
    } finally {
      reader.close();
      input.destroy();
    }
  }

  async listBySession(sessionId: string): Promise<ResultMeta[]> {
    await mkdir(this.root, { recursive: true });
    const entries = await readdir(this.root);
    const results: ResultMeta[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(META_SUFFIX)) continue;
      try {
        const meta = JSON.parse(await readFile(join(this.root, entry), "utf8")) as ResultMeta;
        if (meta.sessionId === sessionId) results.push(meta);
      } catch {
        /* ignore corrupt metadata */
      }
    }
    const groups = await Promise.all([this.batches.listBySession(sessionId), this.uploads.listBySession(sessionId)]);
    for (const batch of groups.flat()) {
      results.push(...batch.results.map(({ meta }) => meta));
    }
    return results.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async findReusable(sessionId: string, key: string, ttl: number): Promise<ResultMeta | undefined> {
    if (ttl <= 0) return undefined;
    const now = Date.now();
    const latest = (await this.listBySession(sessionId)).findLast(meta => {
      const age = now - Date.parse(meta.createdAt);
      return meta.reuseKey === key && !meta.error && !meta.business && meta.truncated === "none"
        && age >= 0 && age < ttl && existsSync(this.storedDataPath(meta));
    });
    return latest && { ...latest, cached: true, cacheAgeMs: now - Date.parse(latest.createdAt) };
  }

  async deleteSession(sessionId: string): Promise<void> {
    const metas = await this.listBySession(sessionId);
    await this.batches.deleteSession(sessionId);
    await this.uploads.deleteSession(sessionId);
    await Promise.all(
      metas.filter(meta => !meta.lineage_v2 && !meta.upload).flatMap((meta) => [
        rm(this.metaPath(meta.id), { force: true }),
        rm(this.dataPath(meta.id), { force: true }),
      ]),
    );
  }
}

function truncateCell(value: unknown, max: number): unknown {
  if (typeof value === "string" && value.length > max) {
    return { __type: "text", chars: value.length, preview: value.slice(0, max), truncated: true };
  }
  return value;
}
