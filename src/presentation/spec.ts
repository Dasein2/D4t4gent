import { z } from "zod";
import { AppError } from "../errors.js";

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/);
const label = z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N} .,_，。·%（）()、/+—\-]+$/u);
const field = z.string().min(1).max(100).regex(/^[^\p{C}<>]+$/u);
const base = { id, label: label.optional() };
const result = { ...base, result_id: z.string().regex(/^res_[a-z0-9]{8,32}$/) };
const children = z.array(id).min(1).max(12);
const fields = z.array(field).min(1).max(12);
const component = z.discriminatedUnion("component", [
  z.strictObject({ ...base, component: z.enum(["Row", "Column", "Grid", "Card", "Tabs"]), children }),
  z.strictObject({ id, component: z.literal("Text"), label }),
  z.strictObject({ ...result, component: z.enum(["Metric", "EvidenceLink"]), field, row: z.int().min(0).max(499) }),
  z.strictObject({ ...result, component: z.enum(["Select", "Slider", "DateRange"]), field }),
  z.strictObject({ ...result, component: z.literal("DataTable"), fields }),
  z.strictObject({ ...result, component: z.literal("Artifact"), artifact_id: z.string().regex(/^art_[a-z0-9]{8,32}$/) }),
  z.strictObject({ ...result, component: z.literal("Mermaid"), fields: z.array(field).length(2) }),
  z.strictObject({ ...result, component: z.literal("VegaLite"), mark: z.enum(["bar", "line", "point", "area"]),
    fields: z.array(field).min(2).max(3).describe("category, measure, optional facet") }),
  z.strictObject({ ...result, component: z.literal("ECharts"),
    kind: z.enum(["bar", "line", "scatter", "combo", "boxplot", "sankey", "waterfall", "distribution"]),
    fields: z.array(field).min(2).max(6).describe("x then y(s). combo: x,bar,line. boxplot: x,min,q1,median,q3,max. sankey: from,to,weight. waterfall: x,start,end. distribution: bin,count.") }),
]);
export const PresentationSpec = z.strictObject({ version: z.literal(1), components: z.array(component).min(1).max(32) });
export type PresentationSpec = z.infer<typeof PresentationSpec>;
export type Component = PresentationSpec["components"][number];
export type Bound = Extract<Component, { result_id: string }>;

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
    requireUI(node && depth <= 6 && !visited.has(key), "Expected a tree rooted at root, maximum depth 6");
    visited.add(key);
    if ("children" in node) for (const child of node.children) visit(child, depth + 1);
  }
  visit("root", 1);
  requireUI(visited.size === spec.components.length, "Duplicate or unreachable component");
  const bound = spec.components.filter((c): c is Bound => "result_id" in c);
  const ids = [...new Set(bound.map(c => c.result_id))];
  requireUI(ids.length && ids.length <= 4, "Bind one to four saved results");
  requireUI(bound.filter(c => ["ECharts", "VegaLite", "Mermaid", "Artifact"].includes(c.component)).length <= 8,
    "Use at most eight figures");
  for (const c of bound) {
    if (["Select", "Slider", "DateRange"].includes(c.component)) {
      requireUI(bound.some(b => b.result_id === c.result_id && ["DataTable", "ECharts", "VegaLite", "Mermaid"].includes(b.component)),
        "Controls require a table or chart on the same result");
    }
  }
  return { spec, bound, ids };
}
