import { z } from "zod";

export const SqlLibraryId = z.string().regex(/^sql_[a-f0-9]{20}$/);
export const SqlSource = z.object({
  sessionId: z.string().regex(/^sess_[a-f0-9]{20}$/),
  taskId: z.string().regex(/^task_[a-f0-9]{20}$/),
  resultId: z.string().regex(/^res_[a-f0-9]{20}$/).optional(),
});
export const SqlDraft = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(""),
  group: z.string().trim().max(50).default(""),
  sql: z.string().max(30_000).trim().min(1),
  source: SqlSource.optional(),
});
export const SqlLastRun = z.object({
  at: z.iso.datetime(),
  status: z.enum(["succeeded", "failed"]),
  durationMs: z.number().nonnegative(),
  rowCount: z.number().int().nonnegative().optional(),
  resultId: z.string().optional(),
  errorCode: z.string().optional(),
});
export type SqlDraft = z.infer<typeof SqlDraft>;
export type SqlLastRun = z.infer<typeof SqlLastRun>;
export interface SqlItem extends SqlDraft {
  id: string;
  revision: string;
  createdAt: string;
  updatedAt: string;
  lastRun?: SqlLastRun;
}
