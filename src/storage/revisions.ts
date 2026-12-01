import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../errors.js";

export const Revision = z.uuid();
export const RevisionRequest = z.object({ baseRevision: Revision });
export const recordFields = { revision: Revision, createdAt: z.iso.datetime(), updatedAt: z.iso.datetime() };

export function assertRevision(current: { revision: string }, baseRevision: string): void {
  Revision.parse(baseRevision);
  if (current.revision !== baseRevision) {
    throw new AppError("REVISION_CONFLICT", "该条目已在别处修改，请重新加载。", { revision: current.revision });
  }
}

export function newRevision(prefix: string, previous?: { id: string; createdAt: string }) {
  const now = new Date().toISOString();
  return {
    id: previous?.id ?? prefix + randomUUID().replaceAll("-", "").slice(0, 20),
    revision: randomUUID(),
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  };
}
