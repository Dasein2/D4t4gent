import { z } from "zod";
import { AppError } from "../errors.js";

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/);
export const plainLabel = /^[\p{L}\p{N} .,_，。：×·%（）()、/+—\-]+$/u;
const label = z.string().trim().min(1).max(80).regex(plainLabel);
const field = z.string().min(1).max(100).regex(/^[^\p{C}<>]+$/u);
const base = { id, label: label.optional() };
const result = { ...base, result_id: z.string().regex(/^res_[a-z0-9]{8,32}$/) };
const children = z.array(id).min(1).max(12);
const fields = z.array(field).min(1).max(12);
const row = z.int().min(0).max(499);
/** Other bound results a control also filters, by the field that carries the same meaning there. */
const link = z.array(z.strictObject({ result_id: result.result_id, field })).min(1).max(3);
const control = { ...result, field, link: link.optional() };
const additive = {
  aggregation: z.literal("sum").describe("Only disjoint additive daily amounts, never rates, stocks or distinct counts"),
  groups: z.array(z.strictObject({
    label,
    fields: z.array(field).min(2).max(10).describe("Columns of a complete breakdown summing to the daily total"),
  })).max(3),
  unit: label.optional(),
  // Absent on existing snapshots. Never materialize a default that would change their digest.
  show_details: z.boolean().optional(),
};
export const FIGURES = ["ECharts", "VegaLite", "Mermaid", "Artifact", "Trend"];
export const CONTROLS = ["Select", "Slider", "DateRange", "Trend"];
const component = z.discriminatedUnion("component", [
  z.strictObject({ ...base, component: z.enum(["Row", "Column", "Grid", "Card", "Tabs"]), children }),
  z.strictObject({ id, component: z.literal("Text"), label }),
  z.strictObject({ ...result, component: z.literal("Trend"), ...additive, measure_label: label.optional(),
    fields: z.array(field).min(2).max(16).describe("ISO day, daily total, then the breakdown columns in declared order") }),
  z.strictObject({ ...result, component: z.enum(["Metric", "EvidenceLink"]), field, row }),
  z.strictObject({ ...control, component: z.enum(["Select", "Slider", "DateRange"]) }),
  z.strictObject({ ...result, component: z.literal("DataTable"), fields, column_labels: z.array(label).min(1).max(12).optional() }),
  z.strictObject({ ...result, component: z.literal("Artifact"), artifact_id: z.string().regex(/^art_[a-z0-9]{8,32}$/) }),
  z.strictObject({ ...result, component: z.literal("Mermaid"), fields: z.array(field).length(2) }),
  z.strictObject({ ...result, component: z.literal("VegaLite"), mark: z.enum(["bar", "line", "point", "area"]),
    fields: z.array(field).min(2).max(3).describe("category, measure, optional facet") }),
  z.strictObject({ ...result, component: z.literal("ECharts"),
    kind: z.enum(["bar", "line", "scatter", "combo", "boxplot", "sankey", "waterfall", "distribution"]),
    fields: z.array(field).min(2).max(6).describe("x then y(s). combo: x,bar,line. boxplot: x,min,q1,median,q3,max. sankey: from,to,weight. waterfall: x,start,end. distribution: bin,count.") }),
  z.strictObject({ ...result, component: z.literal("WhatIf"), field, row,
    min: z.int().min(-100).max(0).default(-50).describe("lowest scenario change in percent"),
    max: z.int().min(0).max(1000).default(100).describe("highest scenario change in percent"),
    step: z.int().min(1).max(100).default(5).describe("scenario step in percent") }),
]);
export const PresentationSpec = z.strictObject({ version: z.literal(1), components: z.array(component).min(1).max(32) });
export type PresentationSpec = z.infer<typeof PresentationSpec>;
// Keep the provider schema object-shaped. Only one strict form may reach binding.
export const Dashboard = z.strictObject({
  result_id: result.result_id, dimension: field, measure: field,
  rows: z.array(row).min(1).max(8).describe("Zero-based rows to review and cite, highlighted row first"),
  title: label, dimension_label: label.optional(), measure_label: label.optional(),
  kind: z.enum(["bar", "line"]).optional(),
  trend: z.strictObject(additive).optional().describe("Brush daily totals and compare the preceding period. Supply complete additive data sorted by ISO day."),
});
export const PublishInput = PresentationSpec.partial().extend({ dashboard: Dashboard.optional() });
export type PublishInput = z.infer<typeof PublishInput>;
export type Dashboard = z.infer<typeof Dashboard>;

export function dashboardSpec(d: Dashboard): PresentationSpec {
  const { result_id, dimension, measure, title } = d;
  const fields = [dimension, measure];
  const row = d.rows[0]!;
  if (d.trend) {
    requireUI(!d.kind, "Use trend without a separate chart kind");
    return { version: 1, components: [
      { id: "root", component: "Trend", label: title, measure_label: d.measure_label, result_id, ...d.trend,
        fields: [...fields, ...d.trend.groups.flatMap(group => group.fields)] },
    ] };
  }
  return { version: 1, components: [
    { id: "root", component: "Column", children: ["summary", "filter", "details"] },
    { id: "summary", component: "Card", label: title, children: ["focus"] },
    { id: "focus", component: "Row", children: ["category", "value"] },
    { id: "category", component: "Metric", result_id, field: dimension, row, label: d.dimension_label },
    { id: "value", component: "Metric", result_id, field: measure, row, label: d.measure_label },
    { id: "filter", component: "Select", result_id, field: dimension, label: d.dimension_label },
    { id: "details", component: "Grid", children: ["trend", "table"] },
    { id: "trend", component: "ECharts", result_id, fields, kind: d.kind ?? "bar", label: d.measure_label },
    { id: "table", component: "DataTable", result_id, fields,
      column_labels: d.dimension_label && d.measure_label ? [d.dimension_label, d.measure_label] : undefined },
  ] };
}

export type Component = PresentationSpec["components"][number];
export type Bound = Extract<Component, { result_id: string }>;
export type Control = Extract<Bound, { component: "Select" | "Slider" | "DateRange" }>;
export type WhatIf = Extract<Bound, { component: "WhatIf" }>;
export type Trend = Extract<Bound, { component: "Trend" }>;

export function requireUI(condition: unknown, message: string): asserts condition {
  if (!condition) throw new AppError("INVALID_INPUT", message);
}

export function parseSpec(input: unknown) {
  const parsed = PresentationSpec.safeParse(input);
  requireUI(parsed.success, "Use only catalog components and their declared properties");
  const spec = parsed.data;
  requireUI(Buffer.byteLength(JSON.stringify(spec)) <= 16_384, "Presentation exceeds 16 KiB");
  const index = new Map(spec.components.map(c => [c.id, c]));
  const visited = new Set<string>();
  function visit(key: string, depth: number) {
    const node = index.get(key);
    requireUI(node, key === "root" ? "Give the outer component id root" : "Child id " + key + " has no component");
    requireUI(depth <= 6, "Nest components at most six levels deep");
    requireUI(!visited.has(key), "Each child needs a single parent. Reused id: " + key);
    visited.add(key);
    if ("children" in node) for (const child of node.children) visit(child, depth + 1);
  }
  visit("root", 1);
  requireUI(visited.size === spec.components.length, "Duplicate or unreachable component");
  const bound = spec.components.filter((c): c is Bound => "result_id" in c);
  requireUI(!bound.some(c => c.component === "Trend") || spec.components.length === 1,
    "Use Trend as the complete interactive view to keep comparison periods independent of other filters");
  const ids = [...new Set(bound.map(c => c.result_id))];
  requireUI(ids.length && ids.length <= 4, "Bind one to four saved results");
  requireUI(bound.filter(c => FIGURES.includes(c.component)).length <= 8, "Use at most eight figures");
  const shows = (result: string) => bound.some(b => b.result_id === result && ["DataTable", ...FIGURES].includes(b.component));
  for (const c of bound) {
    if (c.component === "DataTable" && c.column_labels) requireUI(c.column_labels.length === c.fields.length, "Match each table field to one label");
    if (!("link" in c)) continue;
    for (const target of new Set([c.result_id, ...(c.link ?? []).map(item => item.result_id)])) {
      requireUI(shows(target), "Controls and their links require a table or chart on the same result");
    }
  }
  return { spec, bound, ids };
}
