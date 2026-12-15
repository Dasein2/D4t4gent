import type { TaskRecord } from "../agent/runtime.js";
import type { TaskEvent } from "../agent/events.js";
import { parseResultValueRef } from "../business/types.js";
import { cellText } from "../db/engines/base.js";
import { parentResultIds, type ResultMeta, type ResultStore } from "../results/store.js";
import type { Artifact } from "./types.js";
import type { ArtifactService } from "./service.js";
import type { DiagramDraft, DiagramLink } from "./diagram-types.js";
import { projectTaskTrace, type TaskTrace } from "./task-trace.js";
import { projectTaskScope, type ScopeSection } from "./task-scope.js";
import { projectTaskBrief, type TaskBrief } from "./task-brief.js";

const titles = { lineage: "Pi 调用链路", timing: "耗时分析", metric: "指标口径", brief: "分析简报" };
type View = keyof typeof titles;
type Records = { results: Map<string, ResultMeta>; charts: Artifact[]; links: DiagramLink[]; notes: string[] };
type Value = { field: string; value: string; source: string; row: number };
type Output = { id: string; title: string; rows: number; fields: string; parents: string[]; sql?: string; figures: string[] };

export interface TaskReport {
  schema_version: 2;
  view: View;
  task_id: string;
  goal: string;
  status: TaskRecord["status"];
  at: string;
  review?: string;
  plan?: string;
  limitations: string[];
  trace?: TaskTrace;
  outputs?: Output[];
  scope?: ScopeSection[];
  brief?: TaskBrief;
  values?: Value[];
}

const label = (r: ResultMeta) => r.label?.trim() || r.business?.metric.label || r.upload?.sheet ||
  r.columns.slice(0, 3).map(c => c.name).join("、") || "保存结果";

function outputs({ results, charts }: Records): Output[] {
  return [...results.values()].map(r => ({
    id: r.id, title: label(r).slice(0, 140), rows: r.rowCount,
    fields: r.columns.slice(0, 18).map(c => `${c.name} (${c.type})`).join("、").slice(0, 600),
    parents: parentResultIds(r).map(id => results.get(id)).map(item => item ? label(item).slice(0, 90) : "上游记录不可用"),
    // Display the authorized saved query only. Never copy SQL from a failed tool attempt.
    sql: !r.upload && !r.lineage_v2 && r.sql?.trim() ? r.sql.trim().slice(0, 1600) + (r.sql.trim().length > 1600 ? "\n…" : "") : undefined,
    figures: charts.filter(c => c.source.result_id === r.id).map(({ spec }) => [
      spec.title || spec.type, spec.x && "X 轴：" + spec.x.field, spec.value && "数值：" + spec.value.field,
    ].filter(Boolean).join(" · ")),
  }));
}

// Only a resolved, authorized cell can occupy a number in the brief. Never round a
// decimal string or substitute the source value for a formatted rate in the answer.
async function valuesForBrief(records: Records, store: ResultStore, charts: ArtifactService) {
  const values: Value[] = [], refs: string[] = [];
  const pages = new Map<string, ReturnType<ResultStore["read"]>>();
  for (const link of records.links) {
    if (link.type !== "ref") continue;
    const target = parseResultValueRef(link.id);
    const meta = target && records.results.get(target.id);
    if (target && meta) {
      const key = target.id + "/" + target.row;
      if (!pages.has(key)) pages.set(key, store.read(target.id, target.row, 1, 512));
      const page = await pages.get(key)!.catch(() => undefined);
      const row = page?.rows[0], column = page?.columns[target.column];
      if (page?.offset !== target.row || !row || !column || target.column >= row.length) continue;
      values.push({ field: column.name, value: cellText(row[target.column], 240), source: label(meta).slice(0, 120), row: target.row + 1 });
    } else {
      const chart = records.charts.find(c => link.id.startsWith(c.id + "#"));
      const cell = chart && charts.resolve(link.id, chart);
      if (!chart || !cell || cell.row_index === null) continue;
      values.push({ field: chart.spec.value?.field || chart.data?.columns.find(c => c.role === "value")?.name || "图表值",
        value: cellText(cell.value, 240), source: chart.spec.title || chart.spec.type, row: cell.row_index + 1 });
    }
    refs.push(link.id);
  }
  if (refs.length !== records.links.filter(l => l.type === "ref").length) records.notes.push("部分引用已无法定位，未列入数值依据。");
  return { values, refs };
}

export async function buildTaskReport(view: View, task: TaskRecord, records: Records, events: TaskEvent[],
  store: ResultStore, charts: ArtifactService): Promise<DiagramDraft> {
  const review = task.analysis_review;
  const data: TaskReport = {
    schema_version: 2, view, task_id: task.id, goal: (task.original_goal || task.goal).trim().slice(0, 400),
    at: task.finished_at || task.started_at || task.created_at, status: task.status,
    review: task.status !== "succeeded" ? undefined : task.evidence_status === "unverified" ? "未完成核对" :
      review?.status === "limited" ? "结论有限制" : task.evidence_status === "bound" ? "数值已绑定" :
      review?.status === "supported" ? "引用已核对" : undefined,
    limitations: [],
  };
  const { results, links, notes } = records;
  if ([...results.values()].some(r => r.truncated !== "none")) data.limitations.push("有结果已截断，结论仅覆盖保存的部分。");
  if ([...results.values()].some(r => r.synthetic)) data.limitations.push("包含模拟数据，请勿当作实际观测值。");
  const draft: DiagramDraft = { type: "report", title: titles[view], source: data, links, notes };
  if (view === "lineage" || view === "timing") {
    if (view === "lineage" && task.analysis_plan) {
      const plan = projectTaskScope(task, new Map(), []).find(section => section.source === "分析计划");
      if (plan) data.plan = [plan.title, ...plan.rows.map(r => r.value)].join(" · ");
    }
    data.trace = projectTaskTrace(task, events);
    data.outputs = outputs(records);
    notes.push(...data.trace.notes);
  } else {
    data.scope = projectTaskScope(task, results, records.charts);
    if (view === "brief") {
      const { values, refs } = await valuesForBrief(records, store, charts);
      data.values = values;
      data.brief = projectTaskBrief(task, refs);
      data.limitations.push(...data.brief.limits);
      if (data.brief.shortened) notes.push("简报提取了本轮的主要发现，完整回答保存在会话中。");
      draft.links = [
        ...refs.map((id, i) => ({ type: "ref" as const, id, label: `[${i + 1}] ${values[i]!.field}` })),
        ...links.filter(l => l.type !== "ref"),
      ];
      draft.figures = records.charts.flatMap(chart => chart.compiled?.option
        ? [{ title: chart.spec.title || "分析图表", option: chart.compiled.option }] : []);
    }
  }
  if (view === "lineage") data.limitations.push(...(review?.limitations ?? []));
  data.limitations = [...new Set([...data.limitations, ...notes])];
  return draft;
}
