import { renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScienceEnvironment } from "../analysis/execution/environment.js";
import type { ResultMeta } from "./store.js";

const executionId = /^run_[a-f0-9]{22}$/;

export interface CalculationFile {
  id: string;
  result_id: string;
  filename: string;
  format: "csv" | "json";
  synthetic: boolean;
}

export interface ExecutionBatch {
  environment?: ScienceEnvironment;
  inputs?: { alias: string; result_id: string; version: string }[];
  timeoutMs?: number;
  files?: CalculationFile[];
  id: string;
  sessionId: string;
  taskId: string;
  requestHash: string;
  code: string;
  codeHash: string;
  image: string;
  startedAt: string;
  durationMs: number;
  stdout: string;
  stderr: string;
  results: { alias: string; meta: ResultMeta }[];
}
type BatchManifest = Pick<ExecutionBatch, "id" | "sessionId" | "taskId" | "results" | "files">;

export class ResultBatches {
  private readonly directory: string;

  constructor(root: string, directory: "executions" | "uploads" = "executions") {
    this.directory = join(root, directory);
  }

  resultId(runId: string, index: number): string {
    return `res_${runId.slice(4)}${index.toString(16).padStart(2, "0")}`;
  }

  dataPath(runId: string, resultId: string): string {
    return join(this.directory, runId, resultId + ".ndjson");
  }

  async get(id: string): Promise<ExecutionBatch | undefined> {
    const manifest = await this.getManifest(id);
    if (!manifest) return undefined;
    const privateRecord = JSON.parse(await readFile(join(this.directory, id, "execution.json"), "utf8")) as Omit<ExecutionBatch, keyof BatchManifest>;
    return { ...privateRecord, ...manifest };
  }

  private async getManifest(id: string): Promise<BatchManifest | undefined> {
    if (!executionId.test(id)) return undefined;
    try {
      return JSON.parse(await readFile(join(this.directory, id, "manifest.json"), "utf8")) as BatchManifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async getFile(sessionId: string, id: string): Promise<CalculationFile | undefined> {
    if (!/^file_[a-f0-9]{24}$/.test(id)) return;
    const batch = await this.getManifest("run_" + id.slice(5, 27));
    if (batch?.sessionId !== sessionId) return;
    return batch.files?.find(item => item.id === id && batch.results.some(r => r.meta.id === item.result_id));
  }

  async getResult(id: string): Promise<ResultMeta | undefined> {
    if (!/^res_[a-f0-9]{24}$/.test(id)) return undefined;
    const batch = await this.getManifest("run_" + id.slice(4, 26));
    return batch?.results.find(({ meta }) => meta.id === id)?.meta;
  }

  private async directories(): Promise<string[]> {
    try {
      return await readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async listBySession(sessionId: string): Promise<BatchManifest[]> {
    const batches: BatchManifest[] = [];
    for (const id of await this.directories()) {
      if (!executionId.test(id)) continue;
      const batch = await this.getManifest(id).catch(() => undefined);
      if (batch?.sessionId === sessionId) batches.push(batch);
    }
    return batches;
  }

  async deleteSession(sessionId: string): Promise<void> {
    for (const batch of await this.listBySession(sessionId)) {
      await rm(join(this.directory, batch.id), { force: true, recursive: true });
    }
  }

  async recover(): Promise<void> {
    for (const directory of await this.directories()) {
      if (/^\.pending-[a-z0-9]{6}$/i.test(directory)) {
        await rm(join(this.directory, directory), { force: true, recursive: true });
      }
    }
  }

  /** Caller holds the session write lock. Readers address only finalized batch directories. */
  async publish(batch: ExecutionBatch | BatchManifest, data: readonly string[], assertActive: () => void): Promise<void> {
    if (!executionId.test(batch.id) || data.length !== batch.results.length) throw new Error("Invalid execution batch");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const pending = await mkdtemp(join(this.directory, ".pending-"));
    let committed = false;
    try {
      for (const [index, { meta }] of batch.results.entries()) {
        assertActive();
        if (meta.id !== this.resultId(batch.id, index)) throw new Error("Invalid execution result ID");
        await writeFile(join(pending, meta.id + ".ndjson"), data[index]!, { flag: "wx", mode: 0o600, flush: true });
      }
      const { id, sessionId, taskId, results, files, ...privateRecord } = batch;
      if ("code" in batch) {
        await writeFile(join(pending, "execution.json"), JSON.stringify(privateRecord), { flag: "wx", mode: 0o600, flush: true });
      }
      await writeFile(join(pending, "manifest.json"), JSON.stringify({ id, sessionId, taskId, results, files }), { flag: "wx", mode: 0o600, flush: true });
      // No event-loop yield between the final authority check and the directory rename.
      assertActive();
      renameSync(pending, join(this.directory, batch.id));
      committed = true;
    } finally {
      if (!committed) await rm(pending, { force: true, recursive: true });
    }
  }
}
