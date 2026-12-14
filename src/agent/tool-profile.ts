import { z } from "zod";
import { Dashboard } from "../presentation/spec.js";
import type { AnalysisPlan } from "./analysis-workflow.js";

// This is a projection of the already-authorized catalog, not an authorization mechanism.
export const TOOL_GROUPS = ["compute", "visuals", "management"] as const;
export type ToolGroup = typeof TOOL_GROUPS[number];
const compute = new Set(["result_compute", "result_transform"]);
const visuals = new Set(["analysis_diagram", "erd_create", "chart_create"]);
const management = new Set(["job_get", "job_cancel", "chart_list", "chart_archive", "chart_revise", "snapshot_create", "snapshot_list", "snapshot_drop"]);
const readyOnly = new Set(["analysis_review", "presentation_publish", "execute_code"]);
const dashboard = z.toJSONSchema(z.strictObject({ dashboard: Dashboard }), { io: "input" });

/** Explicit groups expire after three idle model turns; implicit capabilities depend on state. */
export class ToolLeases {
  private until = new Map<ToolGroup, number>();
  grant(group: ToolGroup, turn: number) { this.until.set(group, turn + 3); }
  touch(name: string, turn: number) {
    const group = compute.has(name) ? "compute" : management.has(name) ? "management" : visuals.has(name) ? "visuals" : undefined;
    if (group && this.until.has(group)) this.grant(group, turn);
  }
  active(turn: number) {
    for (const [group, end] of this.until) if (turn > end) this.until.delete(group);
    return new Set(this.until.keys());
  }
  clear() { this.until.clear(); }
}

export interface Projection {
  compact: boolean;
  lean: boolean;
  plan?: AnalysisPlan;
  reviewed: boolean;
  saved: boolean;
  workerUnavailable?: boolean;
  groups: ReadonlySet<ToolGroup>;
}

/** Always keep clarification, scope, result reading, discovery and the group selector available. */
export function projectTools<T extends { name: string; parameters: unknown; description: string }>(tools: readonly T[], state: Projection): T[] {
  const ready = state.plan?.scope_status === "ready";
  const visual = ready && (state.plan?.delivery === "chart" || state.plan?.delivery === "report");
  return tools.filter(({ name }) => {
    if ((state.compact || state.lean) && !ready && readyOnly.has(name)) return false;
    if (!state.lean) return true;
    if (state.workerUnavailable && compute.has(name)) return false;
    if (management.has(name)) return state.groups.has("management");
    if (compute.has(name)) return state.saved || ready || state.groups.has("compute");
    if (visuals.has(name)) return state.groups.has("visuals") || visual || (state.saved && name === "chart_create");
    if (name === "presentation_publish") return state.groups.has("visuals") || visual || state.reviewed;
    return true;
  }).map(tool => {
    if (state.lean && !state.reviewed && tool.name === "presentation_publish") {
      // Only the grouped shorthand is legal before a review. Do not weaken the tool validator.
      return { ...tool, parameters: dashboard, description: "Grouped dashboard: complete result, one row per group. Cite selected zero-based rows. Includes evidence review. For a custom view call analysis_review first to load the full component schema." };
    }
    return tool;
  });
}

export const LEAN_GUIDANCE = [
  "Task-scoped declarations: call only currently offered tools. session_info(tool_group=compute|visuals|management) reveals that group for three idle turns. Request it again only after expiry.",
  "Saved result or ready plan reveals local compute. For plots use chart_create after saving rows; for diagrams request visuals. A ready chart/report plan reveals dashboard; analysis_review reveals components. An enabled Python runner requires a ready plan. Never add a plan for a simple lookup just to unlock tools.",
  "Use workspace_list for saved datasets, snapshots, artifacts and runs. Budget is included in tool replies. Request management only for snapshot edits, chart history/edits or explicit job actions."
].join("\n");

export interface ToolFootprint { count: number; schema_bytes: number; declaration_bytes: number; output_limit?: number }
/** Only aggregate sizes, never request headers, message text, argument values or credentials. */
export function toolFootprint(payload: unknown): ToolFootprint | undefined {
  if (!payload || typeof payload !== "object") return;
  const request = payload as Record<string, unknown>;
  if (request.tools !== undefined && !Array.isArray(request.tools)) return;
  const tools = request.tools ?? [];
  const schemas = tools.map(item => item?.function?.parameters ?? item?.parameters ?? item?.input_schema);
  if (schemas.some(value => !value)) return;
  const limit = request.max_tokens ?? request.max_completion_tokens ?? request.max_output_tokens;
  return { count: tools.length, schema_bytes: Buffer.byteLength(JSON.stringify(schemas)),
    declaration_bytes: Buffer.byteLength(JSON.stringify(tools)), ...(typeof limit === "number" && { output_limit: limit }) };
}
