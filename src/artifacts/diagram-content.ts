import { AppError } from "../errors.js";
import type { ObjectDescription } from "../db/types.js";
import { parentResultIds, type ResultMeta } from "../results/store.js";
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

function evidenceText(...lines: Array<string | undefined>) {
  const characters = Array.from(lines.filter(Boolean).join("\n"));
  return characters.length > 1200 ? characters.slice(0, 1199).join("") + "…" : characters.join("");
}

function sqlEvidence(sql: string | undefined, label = "SQL", limit = 750) {
  if (!sql?.trim()) return undefined;
  const clean = sql.trim().replace(/\r\n?/g, "\n");
  return `${label}${clean.length > limit ? "（节选）" : ""}\n${crop(clean, limit)}`;
}

function businessEvidence(evidence: ResultMeta["business"]) {
  if (!evidence) return undefined;
  const { metric, request, timezone } = evidence;
  const methods = { count: "计数", sum: "求和", distinct: "去重计数", ratio: "比率", net: "净值" };
  return evidenceText(
    `业务指标：${scoped(metric.label, 80)}`,
    `统计时间：[${request.window.start}, ${request.window.end}) · ${timezone}`,
    `统计粒度：${request.grain === "day" ? "按日" : "整个期间"}${evidence.dimension ? ` · ${scoped(evidence.dimension.label, 50)}` : ""}`,
    evidence.measure ? `计算方法：${methods[evidence.measure]}` : undefined,
    request.comparison ? `对比区间：[${request.comparison.start}, ${request.comparison.end})` : undefined,
    `定义：${scoped(metric.definition, 180)}`,
    request.filters.length ? `筛选：${scoped(request.filters.map(filter => `${filter.id}=${filter.value}`).join("、"), 150)}` : undefined,
    evidence.tables.length ? `来源表：${scoped(evidence.tables.map(table => `${table.schema}.${table.name}`).join("、"), 150)}` : undefined,
  );
}

function flow(title: string, labels: string[], nodes: FlowNode[], flows: FlowEdge[], subtitle?: string) {
  const height = Math.max(360, 128 + 114 * Math.max(...nodes.map(node => node.row)) + 58 + 90);
  const width = Math.max(480, 240 + 215 * (labels.length - 1));
  return { schema_version: 1, diagram_type: "dataflow", meta: { ...meta(title), subtitle, viewBox: [width, height] },
    stages: labels.map(label => ({ label })), nodes, flows };
}

export function buildLineage(
  results: Map<string, ResultMeta>, charts: Artifact[], links: DiagramLink[], notes: string[],
): DiagramDraft {
  const title = "计算链路";
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const byResult = new Map<string, string>();
  const baseStages = ["来源", "保存结果", "派生结果", "图表"];
  const rows = baseStages.map(() => 0);
  const node = (type: string, label: string, stage: number, sublabel?: string, explanation?: string) => {
    const id = `step_${nodes.length}`;
    const row = rows[stage]!; rows[stage] = row + 1;
    nodes.push({ id, type, label, stage, row, sublabel, explanation });
    return id;
  };
  const resultNode = (result: ResultMeta): string => {
    const known = byResult.get(result.id);
    if (known) return known;
    const parents = parentResultIds(result);
    const operation = result.lineage_v2?.operation ?? result.lineage?.operation;
    const id = node("database", operation ? "派生结果" : "保存结果", operation ? 2 : 1,
      scoped(result.label || `${result.rowCount} 行`, 24),
      evidenceText(
        `结果：${result.id}`, `已保存：${result.rowCount} 行、${result.columns.length} 列${result.truncated === "none" ? "" : ` · 已截断（${result.truncated === "rows" ? "行数" : "大小"}上限）`}`,
        result.columns.length ? `输出字段：${scoped(result.columns.map(column => `${column.name} (${column.type})`).join("、"), 220)}` : undefined,
        businessEvidence(result.business),
        operation ? `变换：${operation === "local_sql" ? "本地 SQL" : scoped(operation, 60)}` : undefined,
        parents.length ? `上游结果：${[...new Set(parents)].join("、")}` : undefined,
        result.lineage ? sqlEvidence(result.sql, "变换 SQL") : undefined,
        result.warnings?.length ? `结果说明：${scoped(result.warnings.join("；"), 160)}` : undefined,
      ));
    byResult.set(result.id, id);
    if (!operation) {
      const source = node("backend", result.cached ? "复用已保存查询" : "源库查询", 0,
        scoped(`${result.rowCount} 行${Number.isFinite(result.durationMs) ? ` · ${result.durationMs} ms` : ""}`, 25),
        evidenceText(
          sqlEvidence(result.sql, "记录的查询 SQL") ?? "历史结果未保存 SQL。",
          `记录时间：${result.createdAt}${result.timezone ? ` · 查询时区 ${result.timezone}` : ""}`,
          result.cached ? "使用了已缓存结果。" : undefined,
          Number.isFinite(result.durationMs) ? `记录查询耗时：${result.durationMs} ms` : undefined,
        ));
      edges.push({ from: source, to: id, label: "保存" });
    } else {
      for (const parentId of new Set(parents)) {
        const parent = results.get(parentId);
        const from = parent ? resultNode(parent) : node("external", "上游记录缺失", 0);
        if (from !== id) edges.push({ from, to: id, label: "本地变换" });
      }
    }
    return id;
  };
  for (const result of results.values()) resultNode(result);
  for (const chart of charts) {
    const source = byResult.get(chart.source.result_id);
    if (!source) continue;
    const { spec } = chart;
    const id = node("frontend", "分析图表", 3, scoped(spec.title || spec.type, 24), evidenceText(
      `图表：${chart.id}`, `图型：${spec.type}`,
      spec.x ? `X 轴：${scoped(spec.x.field, 80)}` : undefined,
      spec.y ? `Y 轴：${scoped(spec.y.field, 80)}` : undefined,
      spec.value ? `数值：${scoped(spec.value.field, 80)}${spec.unit ? ` · ${scoped(spec.unit, 40)}` : ""}` : undefined,
      spec.series ? `系列：${scoped(spec.series.field, 80)}${spec.series.stack && spec.series.stack !== "none" ? ` · ${spec.series.stack === "percent" ? "百分比堆叠" : "堆叠"}` : ""}` : undefined,
      spec.scope ? `记录的图表口径：${scoped([spec.scope.metric, spec.scope.population, spec.scope.window, spec.scope.grain, spec.scope.baseline].filter(Boolean).join(" · "), 260)}` : undefined,
      spec.scope ? `定义依据：${scoped(spec.scope.definition_basis, 160)}` : undefined,
    ));
    edges.push({ from: source, to: id, label: "绘制" });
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
  const hasSqlExcerpt = [...results.values()].some(result => result.sql?.trim().replace(/\r\n?/g, "\n").length > 750);
  return { type: "dataflow", title, source: flow(title, present.map(stage => baseStages[stage]!), remapped, routed),
    links, notes: hasSqlExcerpt ? [...notes, "较长的 SQL 在节点内显示节选，可从「来源与说明」打开对应结果查看完整 SQL。"] : notes };
}

export function buildMetric(result: ResultMeta): DiagramDraft {
  const title = "指标口径图";
  const evidence = result.business;
  if (!evidence) throw new AppError("NOT_FOUND", "没有已记录的指标口径");
  const nodes: FlowNode[] = [{ id: "metric", type: "frontend", label: scoped(evidence.metric.label, 32), stage: 0, row: 0 }];
  const edges: FlowEdge[] = [];
  const add = (label: string, text: string | undefined) => {
    if (!text) return;
    const id = `rule_${nodes.length}`;
    nodes.push({ id, type: "backend", label, stage: 1, row: nodes.length - 1,
      sublabel: scoped(text, 28), explanation: scoped(text, 400) });
    edges.push({ from: "metric", to: id, label: "口径" });
  };
  add("定义依据", evidence.metric.definition);
  add("时间范围", `[${evidence.request.window.start}, ${evidence.request.window.end}) · ${evidence.timezone}`);
  if (evidence.request.comparison)
    add("对比基线", `[${evidence.request.comparison.start}, ${evidence.request.comparison.end})`);
  add("统计粒度", evidence.request.grain === "day" ? "按日" : "整个期间");
  if (evidence.request.filters.length) add("已用筛选", evidence.request.filters.map(item => `${item.id}=${item.value}`).join(" · "));
  const measures = { count: "计数", sum: "求和", distinct: "实体去重计数", ratio: "分子除以分母", net: "扣减后的净值" };
  add("计算方法", evidence.measure ? measures[evidence.measure] : undefined);
  if (evidence.tables.length) add("来源表", evidence.tables.map(table => `${table.schema}.${table.name}`).join(" · "));
  const source = flow(title, ["指标", "口径依据"], nodes, edges, `目录版本 ${scoped(evidence.version, 45)}`);
  return { type: "dataflow", title, source, links: [{ type: "result", id: result.id, label: "查看指标结果" }], notes: evidence.reasons };
}
