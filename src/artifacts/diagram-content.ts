import { AppError } from "../errors.js";
import type { TaskRecord } from "../agent/runtime.js";
import type { TaskEvent } from "../agent/events.js";
import type { ObjectDescription } from "../db/types.js";
import type { ResultMeta } from "../results/store.js";
import type { Artifact } from "./types.js";
import type { DiagramDraft, DiagramLink } from "./diagram-types.js";

const meta = (title: string) => ({
  title, locale: "zh-CN", output: "diagram.html", quality_profile: "standard", feedback_links: false, animation: "none",
});
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
const crop = (s: string, limit: number) => s.length <= limit ? s : s.slice(0, limit - 1) + "…";
const qualified = ({ object }: ObjectDescription) => `${object.schema}.${object.name}`;
const objectKey = (item: ObjectDescription) => JSON.stringify([item.object.schema, item.object.name]);
const scoped = (text: string, limit: number) => crop(oneLine(text), limit);

export function buildErd(descriptions: ObjectDescription[], notes: string[]): DiagramDraft {
  const title = "库表关系图";
  const tables = [...descriptions].sort((a, b) => objectKey(a).localeCompare(objectKey(b), "en"));
  const groups = new Map<string, { col: number; next: number }>();
  const byName = new Map<string, number | null>();
  tables.forEach((table, index) => {
    const key = qualified(table);
    byName.set(key, byName.has(key) ? null : index);
    if (!groups.has(table.object.schema)) groups.set(table.object.schema, { col: groups.size, next: 0 });
  });
  // Very wide single-schema diagrams are tiled. Contiguous schema bands are used
  // for smaller multi-schema selections where the native viewer can draw them.
  const banded = groups.size > 1 && groups.size <= 4 &&
    [...groups.keys()].every(schema => tables.filter(table => table.object.schema === schema).length <= 5);
  type Side = "left" | "right" | "top" | "bottom";
  const relationships: Array<{ id: string; from: string; to: string; label: string; fromCardinality: string;
    toCardinality: string; fromOptional: boolean; toOptional: boolean; fromSide?: Side; toSide?: Side }> = [];
  const entities = tables.map((table, index) => {
    const tableId = `table_${index}`;
    const linked = new Map<string, string>();
    for (const fk of table.foreignKeys) {
      const target = byName.get(fk.references);
      if (target == null) continue;
      const foreignTable = tables[target]!;
      const targetColumns = fk.referencedColumns?.length ? fk.referencedColumns : foreignTable.primaryKey;
      if (targetColumns.length !== fk.columns.length ||
          !fk.columns.every(name => table.columns.some(c => c.name === name)) ||
          !targetColumns.every(name => foreignTable.columns.some(c => c.name === name))) continue;
      const fromOne = table.primaryKey.length > 0 && table.primaryKey.every(name => fk.columns.includes(name));
      for (const [offset, name] of fk.columns.entries()) {
        const targetField = targetColumns[offset]!;
        if (!targetField.includes(".") && !linked.has(name)) linked.set(name, `table_${target}.${targetField}`);
      }
      relationships.push({
        id: `fk_${relationships.length}`, from: tableId, to: `table_${target}`,
        label: scoped(fk.columns.join(", "), 42), fromCardinality: fromOne ? "one" : "many", toCardinality: "one",
        fromOptional: true, toOptional: table.columns.some(column => fk.columns.includes(column.name) && column.nullable),
      });
    }
    const group = groups.get(table.object.schema)!;
    const attributes = table.columns.map(column => {
      const references = linked.get(column.name);
      const key = [
        ...(table.primaryKey.includes(column.name) ? ["pk"] : []),
        ...(references ? ["fk"] : []),
      ];
      return { name: column.name, type: scoped(column.type + (column.comment ? " · " + column.comment : ""), 80),
        ...(key.length ? { key } : {}), ...(references ? { references } : {}) };
    });
    const comment = table.object.comment ? scoped(table.object.comment, 52) : undefined;
    return { id: tableId, label: table.object.name, sublabel: banded ? comment : scoped([table.object.schema, comment].filter(Boolean).join(" · "), 64),
      row: banded ? group.next++ : Math.floor(index / 3), col: banded ? group.col : index % 3,
      ...(banded ? { tag: table.object.schema } : {}), attributes };
  });
  // Busy tables need enough physical separation for cardinality markers on each side.
  for (const [index, entity] of entities.entries()) {
    const endpoints = relationships.flatMap(edge => [
      ...(edge.from === entity.id ? [{ edge, field: "fromSide" as const, other: edge.to }] : []),
      ...(edge.to === entity.id ? [{ edge, field: "toSide" as const, other: edge.from }] : []),
    ]);
    if (endpoints.length < 5) continue;
    const sideCapacity = Math.max(2, Math.floor((22 + tables[index]!.columns.length * 18) / 16));
    const usage: Record<Side, number> = { left: 0, right: 0, top: 0, bottom: 0 };
    const byId = new Map(entities.map(node => [node.id, node]));
    for (const endpoint of endpoints) {
      const other = byId.get(endpoint.other)!;
      const horizontal: Side = other.col < entity.col ? "left" : "right";
      const vertical: Side = other.row < entity.row ? "top" : "bottom";
      const xAlt: Side = horizontal === "left" ? "right" : "left";
      const yAlt: Side = vertical === "top" ? "bottom" : "top";
      const preferred = other.row !== entity.row ? [vertical, horizontal, yAlt, xAlt] : [horizontal, vertical, yAlt, xAlt];
      const side = preferred.find(side => usage[side] < (side === "left" || side === "right" ? sideCapacity : 10)) ?? preferred[0]!;
      endpoint.edge[endpoint.field] = side;
      usage[side]++;
    }
  }
  const details = [...notes];
  if (!relationships.length) details.push("所选范围内没有可绘制的已声明外键。");
  if (relationships.length) details.push("关联线来自目录外键。查询中的筛选与 JOIN 粒度仍需单独核对。");
  // Large maps leave reading space for table names and cardinalities.
  const dense = relationships.length > 8;
  if (dense) {
    const labels = new Map(entities.map((entity, index) => [entity.id, qualified(tables[index]!) ]));
    for (const relation of relationships) details.push(`${labels.get(relation.from)}（${relation.label}） → ${labels.get(relation.to)}`);
  }
  return { type: "erd", title, source: { schema_version: 1, diagram_type: "erd",
    meta: { ...meta(title), subtitle: `${tables.length} 个对象 · ${relationships.length} 条已声明关系` },
    entities, relationships: dense ? relationships.map(({ label: _label, ...relation }) => relation) : relationships }, links: [], notes: details };
}

type FlowNode = { id: string; type: string; label: string; stage: number; row: number; sublabel?: string; explanation?: string };
type FlowEdge = { from: string; to: string; label: string; route?: string; channelX?: number; fromSide?: string; toSide?: string };

function flow(title: string, labels: string[], nodes: FlowNode[], flows: FlowEdge[], subtitle?: string) {
  const height = Math.max(360, 128 + 114 * Math.max(...nodes.map(node => node.row)) + 58 + 90);
  const width = Math.max(480, 240 + 215 * (labels.length - 1));
  return { schema_version: 1, diagram_type: "dataflow", meta: { ...meta(title), subtitle, viewBox: [width, height] },
    stages: labels.map(label => ({ label })), nodes, flows };
}

export function buildLineage(
  results: Map<string, ResultMeta>, charts: Artifact[], answer: boolean, links: DiagramLink[], notes: string[],
): DiagramDraft {
  const title = "计算链路";
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const byResult = new Map<string, string>();
  const baseStages = ["来源", "保存结果", "派生结果", "图表", "回答"];
  const rows = [0, 0, 0, 0, 0];
  const node = (type: string, label: string, stage: number, sublabel?: string, explanation?: string) => {
    const id = `step_${nodes.length}`;
    const row = rows[stage]!; rows[stage] = row + 1;
    nodes.push({ id, type, label, stage, row, sublabel, explanation });
    return id;
  };
  const resultNode = (result: ResultMeta): string => {
    const known = byResult.get(result.id);
    if (known) return known;
    const id = node("database", result.lineage ? "派生结果" : "保存结果", result.lineage ? 2 : 1,
      scoped(result.label || `${result.rowCount} 行`, 24),
      `${result.id} · ${result.rowCount} 行${result.truncated === "none" ? "" : " · 已截断"}`);
    byResult.set(result.id, id);
    if (!result.lineage) {
      const source = node("backend", "查询执行", 0, undefined, `记录时间 ${result.createdAt}`);
      edges.push({ from: source, to: id, label: "保存" });
    } else {
      const parent = results.get(result.lineage.parent_result_id);
      // Older or expired evidence may leave an incomplete parent chain.
      const from = parent ? resultNode(parent) : node("external", "上游记录缺失", 0);
      if (from !== id) edges.push({ from, to: id, label: "本地变换" });
    }
    return id;
  };
  for (const result of results.values()) resultNode(result);
  const chartNodes = new Map<string, string>();
  for (const chart of charts) {
    const source = byResult.get(chart.source.result_id);
    if (!source) continue;
    const id = node("frontend", "分析图表", 3, scoped(chart.spec.title || chart.spec.type, 24));
    chartNodes.set(chart.id, id);
    edges.push({ from: source, to: id, label: "绘制" });
  }
  if (answer) {
    const cited = links.filter(link => link.type === "ref")
      .map(link => link.id.split("#")[0]!)
      .map(id => chartNodes.get(id) ?? byResult.get(id)).filter((id): id is string => Boolean(id));
    if (cited.length) {
      const id = node("frontend", "分析回答", 4);
      for (const source of new Set(cited)) edges.push({ from: source, to: id, label: "引用" });
    }
  }
  if (nodes.length < 2 || !edges.length) throw new AppError("NOT_FOUND", "没有可绘制的计算证据");
  const present = [...new Set(nodes.map(n => n.stage))].sort((a, b) => a - b);
  const stages = new Map(nodes.map(node => [node.id, present.indexOf(node.stage)]));
  const remapped = nodes.map(node => ({ ...node, stage: stages.get(node.id)! }));
  const byId = new Map(remapped.map(node => [node.id, node]));
  // Keep ordinary steps aligned. Only move a destination when its approach
  // corridor would cross a node in an intermediate column.
  for (const target of [...remapped].sort((a, b) => a.stage - b.stage)) {
    const sources = edges.filter(edge => edge.to === target.id).map(edge => byId.get(edge.from)!);
    const firstStage = Math.min(target.stage, ...sources.map(node => node.stage + 1));
    const occupied = new Set(remapped.filter(node => node !== target && node.stage >= firstStage && node.stage <= target.stage).map(node => node.row));
    while (occupied.has(target.row)) target.row++;
  }
  const routed = edges.map(edge => {
    const from = byId.get(edge.from)!;
    const to = byId.get(edge.to)!;
    if (to.stage === from.stage + 1 && to.row === from.row) return edge;
    return { ...edge, route: "vertical-channel", channelX: 196 + from.stage * 215,
      fromSide: "right", toSide: from.stage === to.stage ? "right" : "left" };
  });
  return { type: "dataflow", title, source: flow(title, present.map(stage => baseStages[stage]!), remapped, routed),
    links, notes };
}

export function buildMetric(task: TaskRecord | undefined, result: ResultMeta | undefined): DiagramDraft {
  const title = "指标口径图";
  const plan = task?.analysis_plan;
  const evidence = result?.business;
  const question = task?.clarifications?.at(-1);
  const name = evidence?.metric.label ?? plan?.metric ?? task?.glossary_hits?.[0]?.term ?? question?.question;
  if (!name) throw new AppError("NOT_FOUND", "没有已记录的指标口径");
  const pending = plan?.scope_status === "needs_clarification" || Boolean(question && !question.answer);
  const nodes: FlowNode[] = [{ id: "metric", type: "frontend", label: scoped(name, 32), stage: 0, row: 0,
    sublabel: pending ? "待确认" : undefined }];
  const edges: FlowEdge[] = [];
  const add = (label: string, text: string | undefined) => {
    if (!text) return;
    const id = `rule_${nodes.length}`;
    nodes.push({ id, type: "backend", label, stage: 1, row: nodes.length - 1,
      sublabel: scoped(text, 28), explanation: scoped(text, 400) });
    edges.push({ from: "metric", to: id, label: "口径" });
  };
  add("定义依据", evidence?.metric.definition ?? plan?.definition_basis ?? task?.glossary_hits?.[0]?.definition);
  add("统计对象", plan?.population);
  add("时间范围", evidence ? `[${evidence.request.window.start}, ${evidence.request.window.end}) · ${evidence.timezone}` : plan?.window);
  add("对比基线", evidence?.request.comparison ? `[${evidence.request.comparison.start}, ${evidence.request.comparison.end})` : plan?.baseline);
  add("统计粒度", evidence ? (evidence.request.grain === "day" ? "按日" : "整个期间") : plan?.grain);
  if (evidence?.request.filters.length) add("已用筛选", evidence.request.filters.map(item => `${item.id}=${item.value}`).join(" · "));
  const measures = { count: "计数", sum: "求和", distinct: "实体去重计数", ratio: "分子除以分母", net: "扣减后的净值" };
  add("计算方法", evidence?.measure ? measures[evidence.measure] : task?.glossary_hits?.[0]?.expression);
  if (evidence?.tables.length) add("来源表", evidence.tables.map(table => `${table.schema}.${table.name}`).join(" · "));
  if (question?.answer) add("已选口径", question.answer.text);
  else if (pending) {
    for (const option of question?.options ?? []) add("待选口径", [option.label, option.field_ref].filter(Boolean).join(" · "));
  }
  if (!edges.length) add("待确认", question?.impact || "当前任务尚未记录详细口径");
  const source = flow(title, ["指标", "口径依据"], nodes, edges,
    evidence ? `目录版本 ${scoped(evidence.version, 45)}` : pending ? "待确认" : undefined);
  return { type: "dataflow", title, source, links: result ? [{ type: "result", id: result.id, label: "查看指标结果" }] : [],
    notes: evidence ? evidence.reasons : [] };
}

const toolLabels: Record<string, string> = {
  catalog_search: "查找库表", object_describe: "读取表结构", catalog_overview: "读取目录概览",
  data_profile: "样本检查", query_execute: "查询数据", query_explain: "检查查询计划",
  result_read: "读取保存结果", result_compute: "计算保存结果", result_transform: "转换结果",
  analysis_plan: "确定口径", analysis_review: "核对证据", chart_create: "生成图表", erd_create: "生成关系图",
};

export function buildTiming(task: TaskRecord, events: TaskEvent[]): DiagramDraft {
  const title = "分析耗时";
  const origin = Date.parse(task.started_at ?? "");
  const end = Date.parse(task.finished_at ?? "");
  if (!Number.isFinite(origin) || !(end >= origin)) throw new AppError("INVALID_INPUT", "任务结束后可以查看耗时");
  const elapsed = end - origin;
  const spans: Array<{ id: string; name: string; start: number; end: number; parent?: string; service?: string }> = [
    { id: "task", name: "分析任务", start: 0, end: elapsed },
  ];
  const started = new Map<string, TaskEvent>();
  for (const event of events) {
    const key = event.type === "source_request" ? `source:${event.data.id}` : `tool:${event.data.call_id}`;
    if (event.type === "tool_started" || (event.type === "source_request" && event.data.phase === "started")) started.set(key, event);
    if (event.type !== "tool_finished" && !(event.type === "source_request" && event.data.phase === "finished")) continue;
    const first = started.get(key);
    started.delete(key);
    const start = Date.parse(first?.at ?? "") - origin;
    const endAt = Date.parse(event.at) - origin;
    if (!first || !(start >= 0 && endAt >= start && endAt <= elapsed)) continue;
    const source = event.type === "source_request";
    const kind = String(event.data.kind ?? "");
    const sourceLabels: Record<string, string> = { source_select: "源查询", metadata: "目录请求", preflight: "查询预检" };
    const name = source ? sourceLabels[kind] ?? "源请求" : toolLabels[String(first.data.tool)] ?? "工具调用";
    spans.push({ id: `span_${spans.length}`, name, start, end: endAt, parent: "task", service: source ? "数据源" : "Pi" });
  }
  for (const question of task.clarifications ?? []) {
    const start = Date.parse(question.asked_at) - origin;
    const endAt = question.answer ? Date.parse(question.answer.answered_at) - origin : elapsed;
    if (start >= 0 && endAt >= start && endAt <= elapsed)
      spans.push({ id: `span_${spans.length}`, name: "等待用户确认", start, end: endAt, parent: "task", service: "工作台" });
  }
  const children = spans.slice(1).sort((a, b) => a.start - b.start);
  const notes = ["时间轴为实际事件记录。并行或嵌套阶段的耗时可能重叠。"];
  if (children.length > 40) notes.push("图中展示最先记录的 40 个阶段。");
  if (!children.length) notes.push("此任务仅保存了总耗时。");
  return { type: "waterfall", title, source: { schema_version: 1, diagram_type: "waterfall",
    meta: { ...meta(title), evidence: "measured", unit: "ms" }, spans: [spans[0], ...children.slice(0, 40)] },
    links: [], notes };
}

function reportText(text: string) {
  const literals: Record<string, string> = { "<": "＜", ">": "＞", "*": "＊", "`": "｀", "[": "［", "]": "］", "{": "｛", "}": "｝" };
  return oneLine(text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^(?:#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[<>*`\[\]{}]/g, marker => literals[marker]!)
    .replace(/^(\s*)(@|\|)/, (_, space, marker) => space + (marker === "@" ? "＠" : "｜")));
}

export function buildBrief(task: TaskRecord, lineage: DiagramDraft | undefined, links: DiagramLink[]): DiagramDraft {
  const title = "分析简报";
  const answer = task.answer?.trim();
  if (task.status !== "succeeded" || !answer) throw new AppError("INVALID_INPUT", "需要已完成的分析回答才能生成简报");
  const sections = answer.replace(/(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:`{3,}|~{3,})/g, "")
    .split(/\n\s*\n/).map(reportText).filter(Boolean);
  if (!sections.length) throw new AppError("INVALID_INPUT", "回答中没有可用于简报的结论");
  const body = crop(sections.slice(1).join("\n\n"), 5500);
  const notes = (task.analysis_review?.limitations ?? []).map(reportText).filter(Boolean);
  const shortened = sections[0]!.length > 1600 || sections.slice(1).join("\n\n").length > body.length;
  const lines = ["# 分析简报", "", crop(sections[0]!, 1600), "", '@meta locale=zh-CN quality_profile=standard style=product', ""];
  const scope = task.analysis_plan;
  if (scope) lines.push("## 分析口径", "", reportText([scope.metric, scope.population, scope.window, scope.baseline].filter(Boolean).join(" · ")), "");
  if (body) lines.push("## 主要发现", "", body, "");
  if (notes.length) lines.push("## 结论限制", "", ...notes.flatMap(note => [note, ""]));
  if (lineage) lines.push("## 证据链路 {#evidence-flow}", "", "@diagram dataflow source=lineage.json", "");
  return { type: "explainer", title, source: lines.join("\n"), links, notes: shortened ? [...notes, "简报摘录了原回答。"] : notes,
    attachments: lineage ? { "lineage.json": lineage.source as object } : undefined };
}
