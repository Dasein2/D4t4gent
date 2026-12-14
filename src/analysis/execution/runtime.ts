import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AppError, isAppError } from "../../errors.js";
import type { ResultMeta, ResultStore } from "../../results/store.js";
import type { ExecutionBatch } from "../../results/batches.js";
import type { AnalysisOptions } from "../options.js";
import { DatasetAdapter, type AssetVersion } from "./dataset-adapter.js";
import { DEFAULT_TIMEOUT_MS, ExecuteCodeInput, MAX_CODE_BYTES, sha256 } from "./protocol.js";
import { ScienceEnvironment } from "./environment.js";
import type { SandboxManager } from "./sandbox-manager.js";

const MAX_SESSION_EXECUTIONS = 256;

export interface AuthorizedTask {
  ownerKey: string;
  sessionId: string;
  taskId: string;
  toolCallId: string;
  asset?: AssetVersion;
  deadline: number;
  assertActive(): void;
}

export class AnalysisRuntime {
  private readonly adapter: DatasetAdapter;
  private readonly active = new Set<string>();
  private readonly metrics = { completed: 0, reused: 0, rejected: 0, cancelled: 0, timed_out: 0, resource_limit: 0, elapsed_ms: 0 };

  /** Process counters only. Owners, input IDs, job code and runner credentials are never reported. */
  snapshot() {
    return { profile: this.science ? "science" : "minimal", available: this.available, active: this.active.size,
      max_concurrent: 2, max_per_owner: 1, checked_at: this.health.checkedAt || null, ...this.metrics };
  }

  private readonly health = { available: false, checkedAt: 0 };

  constructor(
    private readonly results: ResultStore,
    private readonly limits: AnalysisOptions,
    private readonly runner: SandboxManager,
    private readonly image: string,
    private readonly auditDir: string,
    readonly science = false,
    private readonly maxFiles = 12,
  ) {
    this.adapter = new DatasetAdapter(results, limits);
  }

  get available(): boolean { return this.health.available && Date.now() - this.health.checkedAt < 15_000; }

  async refreshHealth(signal?: AbortSignal): Promise<boolean> {
    this.health.available = await this.runner.healthy(signal).catch(() => false)
      && (!this.science || ScienceEnvironment.safeParse(this.runner.environment).success);
    this.health.checkedAt = Date.now();
    return this.health.available;
  }

  async execute(context: AuthorizedTask, input: unknown, signal?: AbortSignal) {
    const parsed = ExecuteCodeInput.safeParse(input);
    if (!parsed.success || Buffer.byteLength(parsed.data.code) > MAX_CODE_BYTES) {
      throw new AppError("INVALID_INPUT", "Provide bounded Python code, valid input aliases and an optional timeout");
    }
    const { code, inputs, timeout_ms } = parsed.data;
    const timeout = Math.min(timeout_ms ?? DEFAULT_TIMEOUT_MS, context.deadline - Date.now());
    if (timeout <= 0) throw new AppError("SANDBOX_TIMEOUT", "No analysis execution time remains");
    const stop = new AbortController();
    const deadline = Date.now() + timeout;
    const timer = setTimeout(() => stop.abort(new AppError("SANDBOX_TIMEOUT", "Python analysis timed out")), timeout);
    timer.unref();
    const cancel = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const check = () => {
      if (signal?.aborted) throw new AppError("TASK_CANCELLED", "The task was cancelled");
      if (stop.signal.aborted) throw stop.signal.reason;
      if (Date.now() >= deadline) throw new AppError("SANDBOX_TIMEOUT", "Python analysis timed out");
      context.assertActive();
    };
    const runId = "run_" + sha256(JSON.stringify([context.sessionId, context.taskId, context.toolCallId])).slice(0, 22);
    const codeHash = sha256(code);
    const references = Object.fromEntries(Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b, "en")));
    const requestHash = sha256(JSON.stringify([codeHash, timeout_ms, references]));
    const started = Date.now();
    let acquired = false;
    let outcome = "SANDBOX_FAILED";
    let revocation: ReturnType<typeof setInterval> | undefined;
    try {
      check();
      const metas = await this.adapter.authorizeInputs(context.sessionId, references, context.asset);
      check();
      const existing = await this.results.batches.get(runId);
      if (existing) {
        check();
        if (existing.requestHash !== requestHash || existing.taskId !== context.taskId || existing.sessionId !== context.sessionId) {
          throw new AppError("INVALID_INPUT", "This tool call already has a different committed execution");
        }
        outcome = "reused";
        return this.summary(existing);
      }
      if (this.active.has(context.ownerKey) || this.active.size >= 2) {
        throw new AppError("SANDBOX_RESOURCE_LIMIT", "Python analysis already occupies the available execution capacity");
      }
      this.active.add(context.ownerKey);
      acquired = true;
      if (!await this.refreshHealth(cancel)) {
        check();
        throw new AppError("SANDBOX_UNAVAILABLE", "The isolated Python runner did not pass its health check");
      }
      const environment = this.science ? ScienceEnvironment.parse(this.runner.environment) : undefined;
      const datasets = await this.adapter.prepare(metas, Object.keys(references), check);
      check();
      revocation = setInterval(() => {
        try { check(); } catch (error) { stop.abort(error); }
      }, 500);
      revocation.unref();
      const raw = await this.runner.run({ id: runId, timeout_ms: deadline - Date.now(), code, inputs: datasets }, cancel);
      check();
      const reply = this.adapter.validateOutputs(raw);
      const failures = {
        timed_out: new AppError("SANDBOX_TIMEOUT", "Python analysis timed out"),
        resource_limit: new AppError("SANDBOX_RESOURCE_LIMIT", "Python analysis exceeded its execution quota"),
        failed: new AppError("SANDBOX_FAILED", "Python analysis failed", { stderr: reply.stderr }),
      };
      if (reply.status !== "succeeded") throw failures[reply.status];

      if (reply.exports.length && !environment) throw new AppError("SANDBOX_OUTPUT_INVALID", "Exports require the science profile");
      const parents = datasets.map(({ alias, result_id, version }) => ({ alias, result_id, version }));
      const synthetic = datasets.length === 0 || datasets.some(dataset => dataset.synthetic);
      const durationMs = Date.now() - started;
      const batch: ExecutionBatch = {
        id: runId, sessionId: context.sessionId, taskId: context.taskId, requestHash, code, codeHash, image: this.image,
        inputs: parents, timeoutMs: timeout,
        ...(environment && { environment }),
        startedAt: new Date(started).toISOString(), durationMs, stdout: reply.stdout, stderr: reply.stderr,
        results: reply.datasets.map((dataset, i) => {
          const meta: ResultMeta = {
            id: this.results.batches.resultId(runId, i), sessionId: context.sessionId, taskId: context.taskId,
            label: dataset.alias, sql: "", columns: dataset.columns, preview: dataset.preview, previewRows: dataset.preview.length,
            rowCount: dataset.rowCount, bytes: dataset.bytes, durationMs, createdAt: new Date().toISOString(), truncated: "none",
            lineage_v2: { version: 2, parents, execution_id: runId, operation: "python" },
            warnings: [synthetic ? "Synthetic analysis: this result includes simulated data."
              : "Computed by Python over saved inputs; review scope and methodology before citing."],
            ...(synthetic ? { synthetic: true } : {}),
            ...(parents.length === 1 ? { lineage: { parent_result_id: parents[0]!.result_id, operation: "python" } } : {}),
          };
          return { alias: dataset.alias, meta };
        }),
      };
      // Virtual attachments are immutable recipes over validated outputs, never paths or arbitrary bytes.
      if (reply.exports.length) batch.files = reply.exports.map(({ alias, format }, index) => ({
        id: "file_" + runId.slice(4) + index.toString(16).padStart(2, "0"),
        result_id: batch.results.find(item => item.alias === alias)!.meta.id,
        filename: alias + "." + format, format, synthetic,
      }));
      await this.results.serializeWrite(context.sessionId, async () => {
        check();
        const batches = await this.results.batches.listBySession(context.sessionId);
        const usage = (await this.results.listBySession(context.sessionId)).reduce((bytes, result) => bytes + result.bytes, 0);
        const used = batches.reduce((n, b) => n + (b.taskId === context.taskId ? b.files?.length ?? 0 : 0), 0);
        if (this.maxFiles > 0 && used + reply.exports.length > this.maxFiles)
          throw new AppError("ARTIFACT_LIMIT_REACHED", "Calculation file limit reached for this task");
        if (batches.length >= MAX_SESSION_EXECUTIONS || usage + reply.bytes > this.limits.maxSessionBytes) {
          throw new AppError("SANDBOX_RESOURCE_LIMIT", "Python outputs exceed the session storage budget");
        }
        await this.adapter.authorizeInputs(context.sessionId, references, context.asset);
        check();
        await this.results.batches.publish(batch, reply.datasets.map(dataset => dataset.data), check);
      });
      outcome = "succeeded";
      return this.summary(batch);
    } catch (error) {
      try { check(); } catch (cancelled) { error = cancelled; }
      if (isAppError(error)) {
        outcome = error.code;
        throw error;
      }
      throw new AppError("SANDBOX_FAILED", "Python analysis could not complete");
    } finally {
      clearTimeout(timer);
      clearInterval(revocation);
      if (acquired) this.active.delete(context.ownerKey);
      const elapsed = Date.now() - started;
      this.metrics.elapsed_ms += elapsed;
      const counter = outcome === "succeeded" ? "completed" : outcome === "reused" ? "reused"
        : outcome === "TASK_CANCELLED" ? "cancelled" : outcome === "SANDBOX_TIMEOUT" ? "timed_out"
        : outcome === "SANDBOX_RESOURCE_LIMIT" ? "resource_limit" : "rejected";
      this.metrics[counter]++;
      await this.audit(context, runId, codeHash, Object.values(references), outcome, elapsed);
    }
  }

  private async audit(context: AuthorizedTask, executionId: string, codeHash: string, inputIds: string[], outcome: string, durationMs: number) {
    try {
      await mkdir(this.auditDir, { recursive: true, mode: 0o700 });
      await appendFile(join(this.auditDir, "python-executions.ndjson"), JSON.stringify({
        at: new Date().toISOString(), owner: context.ownerKey, session: context.sessionId, task: context.taskId,
        execution: executionId, code_sha256: codeHash, inputs: inputIds, outcome, duration_ms: durationMs, image: this.image,
      }) + "\n", { mode: 0o600 });
    } catch {
      console.warn("Could not append Python execution audit record");
    }
  }

  private summary(batch: ExecutionBatch) {
    return {
      execution_id: batch.id, status: "succeeded" as const, duration_ms: batch.durationMs,
      stdout: batch.stdout, stderr: batch.stderr,
      datasets: batch.results.map(({ alias, meta }) => ({
        alias, result_id: meta.id, row_count: meta.rowCount, columns: meta.columns,
        completeness: "complete" as const, lineage: meta.lineage_v2, warnings: meta.warnings,
        ...(meta.synthetic ? { synthetic: true } : {}),
      })),
      ...(batch.environment && { environment: batch.environment }),
      artifacts: batch.files ?? [],
    };
  }
}
