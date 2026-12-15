import { z } from "zod";
import type { TaskReport } from "./task-report.js";

const taskId = z.string().regex(/^task_[a-z0-9]{8,40}$/);
const resultId = z.string().regex(/^res_[a-z0-9]{8,40}$/);
const chartId = z.string().regex(/^art_[a-z0-9]{8,32}$/);
const identifier = z.string().min(1).max(256);
export const MAX_ERD_OBJECTS = 15;

export const ErdSelection = z.strictObject({
  objects: z.array(z.strictObject({ schema: identifier.optional(), name: identifier })).min(1).max(MAX_ERD_OBJECTS),
  neighbors: z.union([z.literal(0), z.literal(1)]).optional(),
});

const evidenceRequests = [
  z.strictObject({ kind: z.literal("lineage"), target: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("result"), id: resultId }),
    z.strictObject({ type: z.literal("chart"), id: chartId }),
    z.strictObject({ type: z.literal("task"), id: taskId }),
  ]) }),
  z.strictObject({ kind: z.literal("metric"), target: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("task"), id: taskId }),
    z.strictObject({ type: z.literal("result"), id: resultId }),
  ]) }),
  z.strictObject({ kind: z.literal("timing"), task_id: taskId }),
  z.strictObject({ kind: z.literal("brief"), task_id: taskId }),
] as const;
export const EvidenceDiagramRequest = z.discriminatedUnion("kind", evidenceRequests);
export const DiagramRequest = z.discriminatedUnion("kind", [ErdSelection.extend({ kind: z.literal("erd") }), ...evidenceRequests]);
export type DiagramRequest = z.infer<typeof DiagramRequest>;
export type DiagramKind = DiagramRequest["kind"];
export const DiagramId = z.string().regex(/^dia_[a-f0-9]{32}$/);

export type DiagramLink = { type: "result" | "chart" | "ref"; id: string; label: string };
export interface DiagramArtifact {
  id: string;
  kind: DiagramKind;
  title: string;
  session_id: string;
  created_at: string;
  links: DiagramLink[];
  notes: string[];
  asset_version?: number;
}

export type DiagramDraft = {
  title: string;
  attachments?: Record<string, object>;
  figures?: Array<{ title: string; option: Record<string, unknown> }>;
  links: DiagramLink[];
  notes: string[];
  asset_version?: number;
} & ({ type: "erd" | "dataflow" | "waterfall" | "explainer"; source: object | string }
  | { type: "report"; source: TaskReport });
