import type { AnalysisReview } from "../agent/analysis-workflow.js";
import type { AnalysisWorkspace } from "../analysis/workspace.js";
import type { Artifact } from "../artifacts/types.js";
import type { ArtifactService } from "../artifacts/service.js";
import { parseResultValueRef, resultValueRef } from "../business/types.js";
import type { ResultStore } from "../results/store.js";
import { type Bound, type Dashboard, requireUI } from "./spec.js";
import { validateTrend } from "./trend.js";

type Cell = string | number | boolean | null;
export interface Binding {
  id: string;
  fields: string[];
  columns: number[];
  rows: Cell[][];
}
/** Whether a bound dataset is a source query or a result computed from saved data. */
export interface BoundSource {
  id: string;
  computed: boolean;
}
function numeric(v: Cell | undefined) {
  requireUI((typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(v)))
    && Number.isFinite(Number(v)) && Math.abs(Number(v)) <= Number.MAX_SAFE_INTEGER
    && (Number(v) !== 0 || !/[1-9]/.test(String(v).split(/e/i)[0]!)), "Expected finite plottable numbers. Use a table for exact values.");
  return Number(v);
}
/**
 * The calendar day a DateRange control compares. The result store writes a driver's Date as an ISO
 * instant, and a date column parsed in local time can land on the previous UTC day, so only explicit
 * ISO text and UTC midnight instants qualify. Any other timestamp must be re-fetched as text.
 */
export function isoDay(v: Cell | undefined): string {
  const text = String(v);
  const day = text.slice(0, 10);
  requireUI((/^\d{4}-\d{2}-\d{2}$/.test(text) || /^\d{4}-\d{2}-\d{2}T00:00:00(\.000)?Z$/.test(text))
    && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day),
    "DateRange requires ISO dates; re-fetch timestamps as text dates");
  return day;
}

function links(c: Bound) {
  return "link" in c ? c.link ?? [] : [];
}

function checkFlow(edges: Cell[][]) {
  const graph = new Map<Cell, Set<Cell>>();
  for (const [a, b, w] of edges) {
    requireUI(a != null && b != null && numeric(w) > 0, "Expected positive Sankey weights");
    if (!graph.has(a)) graph.set(a, new Set());
    graph.get(a)!.add(b);
  }
  const seen = new Set<Cell>(), path = new Set<Cell>();
  function visit(node: Cell) {
    requireUI(!path.has(node), "Sankey flows must be acyclic");
    if (seen.has(node)) return;
    seen.add(node);
    path.add(node);
    graph.get(node)?.forEach(visit);
    path.delete(node);
  }
  graph.forEach((_, node) => visit(node));
  requireUI(seen.size <= 80, "Too many Sankey nodes");
}

/** A control and every linked field must satisfy the control's own value type. */
function validateColumn(component: "Select" | "Slider" | "DateRange", data: Binding, field: string) {
  const index = data.fields.indexOf(field);
  requireUI(index >= 0, "Missing or ambiguous field");
  if (component === "Slider") data.rows.forEach(row => numeric(row[index]));
  if (component === "DateRange") data.rows.forEach(row => isoDay(row[index]));
}

function validatePlot(c: Bound, data: Binding) {
  if (c.component === "Trend") return validateTrend(c, data);
  if (c.component === "Slider" || c.component === "DateRange") {
    validateColumn(c.component, data, c.field);
    return;
  }
  if (c.component === "WhatIf") {
    numeric(data.rows[c.row]![data.fields.indexOf(c.field)]);
    return;
  }
  if (c.component !== "Mermaid" && c.component !== "ECharts" && c.component !== "VegaLite") return;
  const columns = c.fields.map(f => data.fields.indexOf(f));
  const rows = data.rows.map(row => columns.map(column => row[column]!));
  if (c.component === "Mermaid") {
    requireUI(rows.length <= 36 && rows.flat().every(v => typeof v === "string" && /^[\p{L}\p{N} _-]{1,32}$/u.test(v)),
      "Use at most 36 flowchart edges with short plain labels");
    return;
  }
  if (c.component === "VegaLite" && c.fields.length === 3) {
    requireUI(new Set(rows.map(r => r[2])).size <= 6, "Too many facets");
  }
  const kind = c.component === "ECharts" ? c.kind : "vega";
  const arity: Record<string, number> = { boxplot: 6, combo: 3, sankey: 3, waterfall: 3, distribution: 2, scatter: 2 };
  requireUI(!arity[kind] || c.fields.length === arity[kind], "Wrong number of chart fields");
  for (const row of rows) {
    requireUI(row[0] != null && String(row[0]).length <= 100, "Missing or oversized axis label");
    if (kind === "sankey") {
      requireUI(typeof row[0] === "string" && typeof row[1] === "string" && row[1].length <= 100, "Expected named flow nodes");
      continue;
    }
    if (kind === "scatter") numeric(row[0]);
    const y = row.slice(1, kind === "vega" ? 2 : undefined).map(numeric);
    if (kind === "boxplot") requireUI(y.every((v, i) => !i || v >= y[i - 1]!), "Five-number summary is out of order");
    if (kind === "distribution") requireUI(y[0]! >= 0, "Negative bin counts are invalid");
  }
  if (kind === "sankey") checkFlow(rows);
}

function columnIndex(columns: readonly { name: string }[], field: string) {
  const index = columns.findIndex(c => c.name === field);
  requireUI(index >= 0 && index <= 9999 && columns.filter(c => c.name === field).length === 1, "Missing or ambiguous field");
  return index;
}

export class DataBindingResolver {
  constructor(private workspace: AnalysisWorkspace, private results: ResultStore, private artifacts: ArtifactService) {}

  // Use original column positions. resolve() rechecks lineage, types, row count and access.
  async dashboardReview(owner: string, session: string, d: Dashboard): Promise<AnalysisReview> {
    const { lineages, recheck } = await this.workspace.authorizedLineages(session, owner, [d.result_id]);
    const meta = lineages[0]![0]!;
    requireUI(d.dimension !== d.measure, "Choose different dimension and measure fields");
    const columns = [d.dimension, d.measure].map(field => columnIndex(meta.columns, field));
    const refs = [...new Set(d.rows)].flatMap(row => {
      requireUI(row < meta.rowCount, "Use only zero-based rows present in the saved result");
      return columns.map(col => resultValueRef(d.result_id, row, col));
    });
    recheck();
    return { status: "supported", refs, limitations: [] };
  }

  async resolve(owner: string, session: string, review: AnalysisReview, ids: string[], components: Bound[]) {
    const { lineages, recheck } = await this.workspace.authorizedLineages(session, owner, ids);
    const tables: Binding[] = [];
    const artifacts = new Map<string, Artifact>();
    // Trend is a standalone root. Keep its exact arithmetic for this request's selection check only.
    let trend: ReturnType<typeof validateTrend> | undefined;
    let bytes = 0;
    for (const [i, id] of ids.entries()) {
      const lineage = lineages[i]!;
      const meta = lineage[0]!;
      requireUI(lineage.every(m => !m.business && !m.synthetic && !m.error && m.truncated === "none"),
        "Use complete, non-synthetic, single-grain results with complete upstream data");
      requireUI(meta.rowCount > 0 && meta.rowCount <= 500 && meta.bytes <= 4_194_304, "Prepare 1–500 rows within 4 MiB");
      const nodes = components.filter(c => c.result_id === id);
      const fields = [...new Set([
        ...nodes.flatMap(c => "fields" in c ? c.fields : "field" in c ? [c.field] : []),
        // Fields another result's control filters through a declared link are projected too.
        ...components.flatMap(c => links(c).filter(item => item.result_id === id).map(item => item.field)),
      ])];
      for (const c of nodes) {
        if (c.component !== "Artifact") continue;
        const artifact = await this.artifacts.ownedBy(c.artifact_id, session);
        requireUI(artifact.data && artifact.status === "ready" && artifact.source.result_id === id
          && !artifact.source.synthetic && artifact.source.truncated === "none", "Artifact does not match the saved result");
        if (!artifacts.has(artifact.id)) {
          const display = { ...artifact, source: { ...artifact.source, sql: "" } };
          bytes += Buffer.byteLength(JSON.stringify(display));
          requireUI(bytes <= 512_000, "Presentation data exceeds 500 KiB");
          artifacts.set(artifact.id, display);
        }
        for (const col of artifact.data.columns) if (!fields.includes(col.name)) fields.push(col.name);
      }
      requireUI(fields.length <= 16, "Use at most 16 columns per dataset");
      const columns = fields.map(f => columnIndex(meta.columns, f));
      const data: Binding = { id, fields, columns, rows: [] };
      // Inspect the bounded list of exact refs once per table, not once for every projected cell.
      const anchored = review.refs.some(ref => {
        const cell = parseResultValueRef(ref);
        return cell?.id === id && cell.row < meta.rowCount && columns.includes(cell.column)
          && resultValueRef(id, cell.row, cell.column) === ref;
      });
      requireUI(anchored, "Review at least one exact displayed cell per dataset");
      for await (const row of this.results.iterateRows(id)) {
        requireUI(row.length === meta.columns.length && data.rows.length < meta.rowCount, "Inconsistent saved row");
        const values = columns.map(col => {
          const v = row[col];
          requireUI(v === null || typeof v === "boolean" || (typeof v === "string" && v.length <= 1024)
            || (typeof v === "number" && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))), "Unsupported or oversized cell");
          return v as Cell;
        });
        bytes += Buffer.byteLength(JSON.stringify(values));
        requireUI(bytes <= 512_000, "Presentation data exceeds 500 KiB");
        data.rows.push(values);
      }
      requireUI(data.rows.length === meta.rowCount, "Inconsistent saved row count");
      for (const c of nodes) {
        if ("row" in c) requireUI(c.row < data.rows.length && review.refs.includes(resultValueRef(id, c.row, columns[fields.indexOf(c.field)]!)),
          "Review the exact Metric, EvidenceLink or WhatIf cell");
        const model = validatePlot(c, data);
        if (model) trend = model;
      }
      tables.push(data);
    }
    for (const c of components) {
      if (!("link" in c)) continue;
      for (const target of links(c)) {
        const data = tables.find(table => table.id === target.result_id);
        requireUI(data, "A link must point at a result bound in this view");
        validateColumn(c.component, data, target.field);
      }
    }
    recheck();
    const sources: BoundSource[] = ids.map((id, i) => ({ id, computed: Boolean(lineages[i]![0]!.lineage_v2 ?? lineages[i]![0]!.lineage) }));
    return { tables, artifacts: [...artifacts.values()], sources, trend };
  }
}
