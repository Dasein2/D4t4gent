import { createHash } from "node:crypto";
import type { AnalysisOptions } from "../options.js";
import { AppError } from "../../errors.js";
import type { ColumnMeta } from "../../db/engines/base.js";
import { parentResultIds, type ResultMeta, type ResultStore } from "../../results/store.js";
import { z } from "zod";
import { ALIAS, MAX_INPUT_BYTES, MAX_LOG_BYTES, MAX_OUTPUT_BYTES, MAX_ROWS, SandboxColumn,
  type SandboxCell, type SandboxJob } from "./protocol.js";

type Input = SandboxJob["inputs"][number];
export type AssetVersion = NonNullable<ResultMeta["sourceAsset"]>;

const decimal = /^[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d{1,4})?$/;
const integer = /^-?(?:0|[1-9]\d*)$/;
const date = /^\d{4}-\d{2}-\d{2}$/;
const localDateTime = /^\d{4}-\d{2}-\d{2}[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?$/;
const timestamp = /^\d{4}-\d{2}-\d{2}[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const Reply = z.strictObject({
  status: z.enum(["succeeded", "failed", "timed_out", "resource_limit"]),
  stdout: z.string().max(MAX_LOG_BYTES),
  stderr: z.string().max(MAX_LOG_BYTES),
  outputs: z.unknown(),
  exports: z.array(z.strictObject({ alias: z.string().regex(ALIAS), format: z.enum(["csv", "json"]) })).max(4).optional(),
});
const Output = z.strictObject({ alias: z.string().regex(ALIAS), columns: z.unknown(), rows: z.unknown() });
const OutputColumns = z.array(SandboxColumn);

function columnType(type: string): SandboxColumn["type"] {
  const name = type.toLowerCase();
  if (/^(?:bigint|int[248]?|integer|tiny(?:int)?|short|long|longlong|smallint|mediumint|largeint|int24|year)(?: unsigned)?$/.test(name)) return "integer";
  if (/^(?:numeric|(?:new)?decimal)(?:\(\d+(?:,\s*\d+)?\))?(?: unsigned)?$/.test(name)) return "decimal";
  if (/^(?:real|float[48]?|double(?: precision)?)$/.test(name)) return "float";
  if (/^(?:text|char|character|character varying|varchar|var_string|string|bpchar|name|uuid|enum|set|tiny_blob|medium_blob|long_blob|blob)(?:\(\d+\))?$/.test(name)) return "text";
  if (name === "boolean" || name === "bool") return "boolean";
  if (name === "date" || name === "newdate") return "date";
  if (name === "timestamptz" || name === "timestamp with time zone") return "timestamp";
  if (name === "timestamp" || name === "timestamp without time zone" || name === "datetime") return "datetime";
  throw new AppError("RESULT_FAILED", "Cast unsupported input columns to a supported type before Python analysis");
}

const storageType: Record<SandboxColumn["type"], string> = {
  text: "text", boolean: "boolean", integer: "bigint", decimal: "numeric", float: "float8",
  date: "date", datetime: "timestamp", timestamp: "timestamptz",
};

function validDate(value: string): boolean {
  const prefix = value.slice(0, 10);
  if (!date.test(prefix) || prefix.startsWith("0000")) return false;
  const day = new Date(prefix);
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === prefix;
}

function validCell(value: unknown, type: SandboxColumn["type"]): value is SandboxCell {
  if (value === null) return true;
  if (type === "boolean") return typeof value === "boolean";
  if (type === "float") return typeof value === "number" && Number.isFinite(value);
  if (typeof value !== "string" || value.length > 16_000) return false;
  if (type === "text") return !value.includes("\0");
  if (type === "integer") return value.length <= 256 && integer.test(value);
  if (type === "decimal") return value.length <= 256 && decimal.test(value);
  if (type === "date") return date.test(value) && validDate(value);
  if (type === "datetime") return localDateTime.test(value) && validDate(value);
  return timestamp.test(value) && validDate(value);
}

function encodeInputCell(value: unknown, type: SandboxColumn["type"]): SandboxCell {
  if (type === "integer" && typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
  if (type === "date" && typeof value === "string" && value.endsWith("T00:00:00.000Z")) value = value.slice(0, 10);
  if (!validCell(value, type)) throw new AppError("RESULT_FAILED", "An input cell is truncated, unsupported, or inconsistent with its stored type");
  return value;
}

function assertColumnNames(columns: ColumnMeta[], code: "RESULT_FAILED" | "SANDBOX_OUTPUT_INVALID"): void {
  if (!columns.length || columns.length > 100
      || columns.some(column => !column.name.length || column.name.length > 128 || column.name.includes("\0"))
      || new Set(columns.map(column => column.name)).size !== columns.length) {
    throw new AppError(code, "A dataset must have 1–100 uniquely named columns of up to 128 characters");
  }
}

export class DatasetAdapter {
  constructor(private readonly results: ResultStore, private readonly limits: AnalysisOptions) {}

  private async authorizedResult(id: string, sessionId: string): Promise<ResultMeta> {
    const meta = await this.results.get(id);
    if (!meta || meta.sessionId !== sessionId) throw new AppError("RESULT_NOT_FOUND", "An input result is unavailable in this session");
    if (meta.error || meta.truncated !== "none" || meta.business || meta.lineage?.parameters
      && (meta.lineage.parameters as { input_complete?: boolean }).input_complete === false) {
      throw new AppError("RESULT_FAILED", "Python analysis requires a complete saved result outside of a published business cube");
    }
    return meta;
  }

  async authorizeInputs(sessionId: string, inputs: Record<string, string>, asset: AssetVersion | undefined): Promise<ResultMeta[]> {
    const roots = await Promise.all(Object.values(inputs).map(id => this.authorizedResult(id, sessionId)));
    const pending = [...roots];
    const visited = new Set<string>();
    for (const meta of pending) {
      if (visited.has(meta.id)) continue;
      visited.add(meta.id);
      if (visited.size > 64) throw new AppError("RESULT_FAILED", "The input lineage exceeds the verification limit");
      const parents = parentResultIds(meta);
      if (parents.length) {
        for (const parent of parents) {
          if (!visited.has(parent)) pending.push(await this.authorizedResult(parent, sessionId));
        }
      } else if (!meta.synthetic && (asset || meta.sourceAsset)) {
        if (!asset || meta.sourceAsset?.ref !== asset.ref || meta.sourceAsset.version !== asset.version) {
          throw new AppError("ASSET_CHANGED", "The current shared asset version cannot authorize this saved result");
        }
      }
    }
    return roots;
  }

  async prepare(metas: ResultMeta[], aliases: string[], check: () => void): Promise<Input[]> {
    const maxBytes = Math.min(this.limits.maxLocalBytes, MAX_INPUT_BYTES);
    const maxRows = Math.min(this.limits.maxLocalRows, MAX_ROWS);
    let usedBytes = 0, usedRows = 0;
    const inputs: Input[] = [];
    for (const [index, meta] of metas.entries()) {
      check();
      if (usedRows + meta.rowCount > maxRows || usedBytes + meta.bytes > maxBytes) {
        throw new AppError("SANDBOX_RESOURCE_LIMIT", "Saved input exceeds the Python byte or row budget");
      }
      assertColumnNames(meta.columns, "RESULT_FAILED");
      const columns = meta.columns.map(({ name, type }) => ({ name, type: columnType(type) }));
      const digest = createHash("sha256").update(JSON.stringify(columns));
      const rows: SandboxCell[][] = [];
      for await (const raw of this.results.iterateRows(meta.id)) {
        check();
        if (raw.length !== columns.length) throw new AppError("RESULT_FAILED", "Stored row does not match its input schema");
        const row = raw.map((value, i) => encodeInputCell(value, columns[i]!.type));
        const line = JSON.stringify(row) + "\n";
        usedRows++;
        usedBytes += Buffer.byteLength(line);
        if (usedRows > maxRows || usedBytes > maxBytes) throw new AppError("SANDBOX_RESOURCE_LIMIT", "Encoded inputs exceed the Python byte or row budget");
        digest.update(line);
        rows.push(row);
      }
      if (rows.length !== meta.rowCount) throw new AppError("RESULT_FAILED", "Saved input row count changed during import");
      inputs.push({ alias: aliases[index]!, columns, rows, result_id: meta.id, version: digest.digest("hex"),
        parents: parentResultIds(meta), synthetic: Boolean(meta.synthetic) });
    }
    return inputs;
  }

  validateOutputs(reply: unknown) {
    const decoded = Reply.safeParse(reply);
    if (!decoded.success) throw new AppError("SANDBOX_OUTPUT_INVALID", "Runner returned an invalid output bundle");
    const { status, stdout, stderr, outputs } = decoded.data;
    if (Buffer.byteLength(stdout) > MAX_LOG_BYTES || Buffer.byteLength(stderr) > MAX_LOG_BYTES ||
        !Array.isArray(outputs) || outputs.length > 8 || (status !== "succeeded" && outputs.length)) {
      throw new AppError("SANDBOX_OUTPUT_INVALID", "Runner returned invalid logs or output count");
    }
    let usedRows = 0, usedBytes = 0;
    const aliases = new Set<string>();
    const datasets = outputs.map(raw => {
      const result = Output.safeParse(raw);
      if (!result.success || !Array.isArray(result.data.columns) || result.data.columns.length > 100 || !Array.isArray(result.data.rows)) {
        throw new AppError("SANDBOX_OUTPUT_INVALID", "Runner returned an invalid dataset");
      }
      const { alias, rows } = result.data;
      const mapped = OutputColumns.safeParse(result.data.columns);
      if (!mapped.success || aliases.has(alias)) throw new AppError("SANDBOX_OUTPUT_INVALID", "Runner returned invalid columns or a duplicate alias");
      aliases.add(alias);
      const columns = mapped.data;
      assertColumnNames(columns, "SANDBOX_OUTPUT_INVALID");
      usedRows += rows.length;
      if (usedRows > Math.min(this.limits.maxLocalRows, MAX_ROWS)) {
        throw new AppError("SANDBOX_RESOURCE_LIMIT", "Runner output exceeds the row budget");
      }
      let bytes = 0;
      const lines = rows.map((row: unknown) => {
        if (!Array.isArray(row) || row.length !== columns.length || row.some((value, i) => !validCell(value, columns[i]!.type))) {
          throw new AppError("SANDBOX_OUTPUT_INVALID", "An output cell does not match its declared type");
        }
        const line = JSON.stringify(row) + "\n";
        const lineBytes = Buffer.byteLength(line);
        bytes += lineBytes;
        usedBytes += lineBytes;
        if (usedBytes > Math.min(this.limits.maxLocalBytes, MAX_OUTPUT_BYTES)) {
          throw new AppError("SANDBOX_RESOURCE_LIMIT", "Runner output exceeds the byte budget");
        }
        return line;
      });
      const data = lines.join("");
      return { alias, columns: columns.map(({ name, type }) => ({ name, type: storageType[type] })),
        rowCount: rows.length, preview: rows.slice(0, 5), bytes, data };
    });
    const exports = decoded.data.exports ?? [];
    if (exports.some(item => !aliases.has(item.alias)) || new Set(exports.map(item => item.alias + ":" + item.format)).size !== exports.length)
      throw new AppError("SANDBOX_OUTPUT_INVALID", "Exports must name a unique approved output and format");
    return { status, stdout, stderr, datasets, exports, bytes: usedBytes };
  }
}
