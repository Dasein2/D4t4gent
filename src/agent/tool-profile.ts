import { z } from "zod";
import { Dashboard } from "../presentation/spec.js";
import type { AnalysisPlan } from "./analysis-workflow.js";

// This is a projection of the already-authorized catalog, not an authorization mechanism.
export const TOOL_GROUPS = ["compute", "visuals", "management"] as const;
export type ToolGroup = typeof TOOL_GROUPS[number];
const compute = new Set(["result_compute", "result_transform"]);
const visuals = new Set(["analysis_diagram", "erd_create", "chart_create"]);
const edits = new Set(["job_cancel", "chart_archive", "chart_revise", "snapshot_create", "snapshot_drop"]);
const management = new Set([...edits, "job_get", "chart_list", "snapshot_list"]);
const readyOnly = new Set(["analysis_review", "presentation_publish", "execute_code"]);

// Retain specialized operations without an equivalent, including source-side datasets.
const coreRegistration = new Set([
  "analysis_plan", "analysis_review", "ask_user", "session_info", "data_discover", "object_describe", "data_profile",
  "query_execute", "query_explain", "result_read", "result_transform", "skill_load", "workspace_list", "execute_code", "presentation_publish",
  ...visuals, ...edits, "dataset_create", "dataset_list", "dataset_drop",
]);

export function selectModelTools<T extends { name: string }>(authorized: readonly T[], core: boolean): T[] {
  return core ? authorized.filter(tool => coreRegistration.has(tool.name)) : [...authorized];
}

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
  interactive?: boolean;
  proposing?: boolean;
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
    if (name === "presentation_publish") return state.groups.has("visuals") || visual || state.reviewed || state.interactive;
    return true;
  }).map(tool => {
    if (tool.name === "analysis_plan" && !state.proposing) {
      const schema = tool.parameters as { properties?: Record<string, unknown> };
      if (schema?.properties?.visualization) {
        const { visualization, ...properties } = schema.properties;
        return { ...tool, parameters: { ...schema, properties } };
      }
    }
    if (state.lean && !state.reviewed && tool.name === "presentation_publish") {
      // Only the grouped shorthand is legal before a review. Do not weaken the tool validator.
      return { ...tool, parameters: dashboard, description: "Publish one interactive view. Use dashboard.trend without kind for brushable additive daily totals, preceding period and contributions. Otherwise one unique row per group, omit kind for auto. Includes review of selected zero-based rows. For filterable details, repeated dates, multiple metrics or limited evidence call analysis_review first to unlock custom components." };
    }
    if (state.interactive && tool.name === "analysis_review") {
      return { ...tool, description: "For this interactive request, after reviewing exact displayed cells call presentation_publish with components before answering. " + tool.description };
    }
    return tool;
  });
}

export function leanGuidance(names: ReadonlySet<string>) {
  return [
    "Call only currently offered tools. session_info(tool_group=compute|visuals|management) reveals that group for three idle turns.",
    "Saved results or a ready plan reveal local compute. For standalone plots use chart_create. Request visuals for diagrams.",
    names.has("presentation_publish") && "For interactive views and canvases, a ready chart/report or interactive plan reveals presentation_publish. Review first for custom components.",
    names.has("execute_code") && "Python requires a ready plan.",
    "Never add a plan for a simple lookup just to unlock tools. Budget is included in tool replies. Request management for snapshot edits, chart edits or explicit job actions."
  ].filter(Boolean).join("\n");
}

export interface ToolFootprint { count: number; schema_bytes: number; declaration_bytes: number; names?: string[]; output_limit?: number }
/** Only tool declaration metadata and aggregate sizes; never request headers, messages, arguments or credentials. */
export function toolFootprint(payload: unknown): ToolFootprint | undefined {
  if (!payload || typeof payload !== "object") return;
  const request = payload as Record<string, unknown>;
  if (request.tools !== undefined && !Array.isArray(request.tools)) return;
  const tools = request.tools ?? [];
  const declarations = tools.flatMap(item => Array.isArray(item?.functionDeclarations) ? item.functionDeclarations : [item]);
  const schemas = declarations.map(item => item?.function?.parameters ?? item?.parameters ?? item?.input_schema ?? item?.parametersJsonSchema);
  if (schemas.some(value => !value)) return;
  const names = declarations.map(item => item?.function?.name ?? item?.name).filter((name): name is string => typeof name === "string");
  const limit = request.max_tokens ?? request.max_completion_tokens ?? request.max_output_tokens;
  return { count: declarations.length, schema_bytes: Buffer.byteLength(JSON.stringify(schemas)),
    declaration_bytes: Buffer.byteLength(JSON.stringify(tools)), names, ...(typeof limit === "number" && { output_limit: limit }) };
}
