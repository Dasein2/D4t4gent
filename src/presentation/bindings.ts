import type { AnalysisReview } from "../agent/analysis-workflow.js";
import type { AnalysisWorkspace } from "../analysis/workspace.js";
import type { Artifact } from "../artifacts/types.js";
import type { ArtifactService } from "../artifacts/service.js";
import { resultValueRef } from "../business/types.js";
import type { ResultStore } from "../results/store.js";
import { type Bound, requireUI } from "./spec.js";

type Cell = string | number | boolean | null;
export interface Binding {
  id: string;
  fields: string[];
  columns: number[];
  rows: Cell[][];
}
function numeric(v: Cell | undefined) {
  requireUI((typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(v)))
    && Number.isFinite(Number(v)) && Math.abs(Number(v)) <= Number.MAX_SAFE_INTEGER
    && (Number(v) !== 0 || !/[1-9]/.test(String(v).split(/e/i)[0]!)), "Expected finite plottable numbers. Use a table for exact values.");
  return Number(v);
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

function validatePlot(c: Bound, data: Binding) {
  if (c.component === "Slider") {
    data.rows.forEach(row => numeric(row[data.fields.indexOf(c.field)]));
  }
  if (c.component === "DateRange") {
    for (const row of data.rows) {
      const day = String(row[data.fields.indexOf(c.field)]);
      requireUI(/^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day))
        && new Date(day).toISOString().startsWith(day), "DateRange requires ISO dates");
    }
  }
  if (c.component !== "Mermaid" && c.component !== "ECharts" && c.component !== "VegaLite") return;
  const rows = data.rows.map(row => c.fields.map(f => row[data.fields.indexOf(f)]!));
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

export class DataBindingResolver {
  constructor(private workspace: AnalysisWorkspace, private results: ResultStore, private artifacts: ArtifactService) {}

  async resolve(owner: string, session: string, review: AnalysisReview, ids: string[], components: Bound[]) {
    const { lineages, recheck } = await this.workspace.authorizedLineages(session, owner, ids);
    const tables: Binding[] = [];
    const artifacts = new Map<string, Artifact>();
    let bytes = 0;
    for (const [i, id] of ids.entries()) {
      const lineage = lineages[i]!;
      const meta = lineage[0]!;
      requireUI(lineage.every(m => !m.business && !m.synthetic && !m.error && m.truncated === "none"),
        "Use complete, non-synthetic, single-grain results with complete upstream data");
      requireUI(meta.rowCount > 0 && meta.rowCount <= 500 && meta.bytes <= 4_194_304, "Prepare 1–500 rows within 4 MiB");
      const nodes = components.filter(c => c.result_id === id);
      const fields = [...new Set(nodes.flatMap(c => "fields" in c ? c.fields : "field" in c ? [c.field] : []))];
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
      const columns = fields.map(f => {
        const index = meta.columns.findIndex(col => col.name === f);
        requireUI(index >= 0 && index <= 9999 && meta.columns.filter(col => col.name === f).length === 1, "Missing or ambiguous field");
        return index;
      });
      const data: Binding = { id, fields, columns, rows: [] };
      let anchored = false;
      for await (const row of this.results.iterateRows(id)) {
        requireUI(row.length === meta.columns.length && data.rows.length < meta.rowCount, "Inconsistent saved row");
        const values = columns.map(col => {
          const v = row[col];
          requireUI(v === null || typeof v === "boolean" || (typeof v === "string" && v.length <= 1024)
            || (typeof v === "number" && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))), "Unsupported or oversized cell");
          if (review.refs.includes(resultValueRef(id, data.rows.length, col))) anchored = true;
          return v as Cell;
        });
        bytes += Buffer.byteLength(JSON.stringify(values));
        requireUI(bytes <= 512_000, "Presentation data exceeds 500 KiB");
        data.rows.push(values);
      }
      requireUI(anchored && data.rows.length === meta.rowCount, "Review at least one exact displayed cell per dataset");
      for (const c of nodes) {
        if ("row" in c) requireUI(c.row < data.rows.length && review.refs.includes(resultValueRef(id, c.row, columns[fields.indexOf(c.field)]!)),
          "Review the exact Metric or EvidenceLink cell");
        validatePlot(c, data);
      }
      tables.push(data);
    }
    recheck();
    return { tables, artifacts: [...artifacts.values()] };
  }
}
