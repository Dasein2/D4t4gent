import { createHash } from "node:crypto";
import { z } from "zod";

export const MAX_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const MAX_CODE_BYTES = 64 * 1024;
export const MAX_LOG_BYTES = 4 * 1024;
export const MAX_ROWS = 100_000;
export const MAX_TIMEOUT_MS = 60_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const ALIAS = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const RESULT_ID = /^res_[a-z0-9]{8,32}$/;

export const ExecuteCodeInput = z.strictObject({
  language: z.literal("python"),
  code: z.string().min(1).max(MAX_CODE_BYTES),
  inputs: z.record(z.string().regex(ALIAS), z.string().regex(RESULT_ID))
    .refine(inputs => Object.keys(inputs).length <= 8, "Use at most eight inputs"),
  timeout_ms: z.number().int().min(1).max(MAX_TIMEOUT_MS).optional(),
});
export type ExecuteCodeInput = z.infer<typeof ExecuteCodeInput>;

export const SandboxColumn = z.strictObject({
  name: z.string().min(1).max(128).refine(name => !name.includes("\0")),
  type: z.enum(["text", "boolean", "integer", "decimal", "float", "date", "datetime", "timestamp"]),
});
export type SandboxColumn = z.infer<typeof SandboxColumn>;
export type SandboxCell = null | string | boolean | number;

export interface SandboxTable {
  alias: string;
  columns: SandboxColumn[];
  rows: SandboxCell[][];
}

export interface SandboxJob {
  id: string;
  timeout_ms: number;
  code: string;
  inputs: (SandboxTable & {
    result_id: string;
    version: string;
    parents: string[];
    synthetic: boolean;
  })[];
}

export function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}
