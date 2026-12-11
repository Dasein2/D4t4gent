import { join } from "node:path";
import type { TaskRecord } from "../agent/runtime.js";
import type { TaskEvent } from "../agent/events.js";
import { answerValueRefs, replaceAnswerValueRefs } from "../agent/analysis-workflow.js";
import type { DbSession } from "../db/session.js";
import type { ObjectDescription } from "../db/types.js";
import { cellText } from "../db/engines/base.js";
import { parseResultValueRef } from "../business/types.js";
import { AppError } from "../errors.js";
import { parentResultIds, type ResultMeta, type ResultStore } from "../results/store.js";
import type { ArtifactService } from "./service.js";
import type { Artifact } from "./types.js";
import { buildBrief, buildErd, buildLineage, buildMetric, buildTiming } from "./diagram-content.js";
import { DiagramRenderer } from "./diagram-renderer.js";
import { MAX_ERD_OBJECTS, type DiagramLink, type DiagramRequest } from "./diagram-types.js";

interface DiagramContext {
  sessionId: string;
  db?: DbSession;
  task(id: string): TaskRecord;
  events(id: string): TaskEvent[];
}

const qualified = (item: ObjectDescription) => `${item.object.schema}.${item.object.name}`;
const key = (item: { schema?: string; name: string }) => JSON.stringify([item.schema, item.name]);
const maxResults = 10;
const maxCharts = 3;

export class DiagramService {
  readonly renderer: DiagramRenderer;
  private readonly active = new Map<string, Set<Promise<unknown>>>();
  private readonly deleting = new Set<string>();

  constructor(dataDir: string, private readonly results: ResultStore, private readonly charts: ArtifactService) {
    this.renderer = new DiagramRenderer(join(dataDir, "artifacts", "diagrams"));
  }

  async create(context: DiagramContext, request: DiagramRequest) {
    const id = context.sessionId;
    if (this.deleting.has(id)) throw new AppError("SESSION_BUSY", "会话正在清理");
    const queue = this.active.get(id) ?? new Set<Promise<unknown>>();
    if (queue.size >= 12) throw new AppError("DIAGRAM_BUSY", "此会话的分析图队列繁忙");
    this.active.set(id, queue);
    const work = this.build(context, request);
    queue.add(work);
    try {
      return await work;
    } finally {
      queue.delete(work);
      if (!queue.size) this.active.delete(id);
    }
  }

  async deleteSession(sessionId: string) {
    this.deleting.add(sessionId);
    try {
      await Promise.allSettled(this.active.get(sessionId) ?? []);
      await this.renderer.deleteSession(sessionId);
    } finally {
      this.deleting.delete(sessionId);
    }
  }

  private async build(context: DiagramContext, request: DiagramRequest) {
    const checkedTask = (id: string) => {
      const task = context.task(id);
      if (task.session_id !== context.sessionId) throw new AppError("NOT_FOUND", "该任务不在当前会话");
      return task;
    };
    switch (request.kind) {
      case "erd":
        return this.renderer.create(context.sessionId, request.kind, await this.erd(context.db, request));
      case "metric": {
        if (request.target.type === "result") {
          const result = await this.result(context.sessionId, request.target.id);
          return this.renderer.create(context.sessionId, request.kind, buildMetric(undefined, result));
        }
        const task = checkedTask(request.target.id);
        const business = task.business_results?.[0];
        const metric = business ? await this.result(context.sessionId, business) : undefined;
        return this.renderer.create(context.sessionId, request.kind, buildMetric(task, metric));
      }
      case "lineage": {
        const target = request.target;
        const task = target.type === "task" ? checkedTask(target.id) : undefined;
        const records = await this.lineage(context.sessionId, task, target.type === "result" ? target.id : undefined,
          target.type === "chart" ? target.id : undefined);
        return this.renderer.create(context.sessionId, request.kind,
          buildLineage(records.results, records.charts, Boolean(task?.answer), records.links, records.notes));
      }
      case "timing": {
        const task = checkedTask(request.task_id);
        return this.renderer.create(context.sessionId, request.kind, buildTiming(task, context.events(task.id)));
      }
      case "brief": {
        const task = checkedTask(request.task_id);
        if (task.status !== "succeeded" || !task.answer?.trim())
          throw new AppError("INVALID_INPUT", "需要已完成的分析回答才能生成简报");
        const records = await this.lineage(context.sessionId, task);
        const flow = records.results.size ? buildLineage(records.results, records.charts, true, records.links, records.notes) : undefined;
        const answer = await this.briefAnswer(task.answer, records.links, records.charts, records.results);
        const brief = buildBrief({ ...task, answer }, flow, records.links);
        if (records.notes.length) brief.notes.push(...records.notes);
        brief.figures = records.charts.flatMap(chart => chart.compiled?.option
          ? [{ title: chart.spec.title || "分析图表", option: chart.compiled.option }]
          : []);
        return this.renderer.create(context.sessionId, request.kind, brief);
      }
    }
  }

  private async result(sessionId: string, id: string) {
    const result = await this.results.get(id);
    if (!result || result.sessionId !== sessionId || result.error) throw new AppError("NOT_FOUND", "已保存结果不可用");
    return result;
  }

  private async briefAnswer(answer: string, links: DiagramLink[], charts: Artifact[], results: Map<string, ResultMeta>) {
    const refs = new Set(links.filter(link => link.type === "ref").map(link => link.id));
    const entries = await Promise.all([...refs].map(async ref => {
      const result = parseResultValueRef(ref);
      if (result && results.has(result.id)) {
        const page = await this.results.read(result.id, result.row, 1, 200);
        const row = page?.rows[0];
        if (page?.offset === result.row && row && result.column < row.length)
          return [ref, cellText(row[result.column], 200)] as const;
      }
      const chart = charts.find(item => ref.startsWith(item.id + "#"));
      const cell = chart && this.charts.resolve(ref, chart);
      return [ref, cell ? cellText(cell.value, 200) : "〔依据已不可用〕"] as const;
    }));
    const values = new Map(entries);
    return replaceAnswerValueRefs(answer, ref => values.get(ref) ?? "〔依据已不可用〕");
  }

  private async erd(db: DbSession | undefined, request: Extract<DiagramRequest, { kind: "erd" }>) {
    if (!db) throw new AppError("SESSION_UNAVAILABLE", "恢复数据库连接后可生成库表关系图");
    if (!db.engineProfile.foreignKeys) throw new AppError("FEATURE_UNSUPPORTED", "当前引擎不支持读取声明外键");
    const selections = [...new Map(request.objects.map(item => [key(item), item])).values()];
    const allowed = new Set(db.catalogScopeNames());
    if (selections.some(item => item.schema && !allowed.has(item.schema))) throw new AppError("NOT_FOUND", "所选对象不可访问");
    const initial = await db.describeMany(selections);
    const tables = new Map<string, ObjectDescription>();
    for (const item of initial) {
      if (!("description" in item)) throw new AppError("NOT_FOUND", "部分所选对象不可访问或已不存在，请刷新目录");
      const table = item.description;
      tables.set(key(table.object), table);
    }
    const notes: string[] = [];
    if (request.neighbors) {
      const neighbors = new Map<string, { schema: string; name: string }>();
      for (const table of tables.values()) for (const fk of table.foreignKeys) {
        const matches = [...allowed].filter(scope => fk.references.startsWith(scope + "."));
        if (matches.length !== 1) continue;
        const schema = matches[0]!;
        const item = { schema, name: fk.references.slice(schema.length + 1) };
        if (item.name && !tables.has(key(item))) neighbors.set(key(item), item);
      }
      const openSlots = MAX_ERD_OBJECTS - tables.size;
      if (neighbors.size > openSlots) notes.push(`外键引用扩展达到 ${MAX_ERD_OBJECTS} 个对象上限。`);
      const bounded = [...neighbors.entries()].sort(([a], [b]) => a.localeCompare(b, "en")).slice(0, openSlots);
      if (bounded.length) {
        for (const item of await db.describeMany(bounded.map(([, object]) => object))) {
          if ("description" in item) tables.set(key(item.description.object), item.description);
        }
      }
    }
    const described = [...tables.values()];
    if (described.reduce((count, item) => count + item.columns.length, 0) > 250)
      throw new AppError("ARTIFACT_LIMIT_REACHED", "所选对象合计超过 250 个字段，请减少表数量");
    const names = new Set(described.map(qualified));
    // Only references between authorized, published objects enter the artifact.
    return buildErd(described.map(item => ({ ...item, foreignKeys: item.foreignKeys.filter(fk => names.has(fk.references)) })), notes);
  }

  private async lineage(sessionId: string, task?: TaskRecord, resultId?: string, chartId?: string) {
    const results = new Map<string, ResultMeta>();
    const charts: Artifact[] = [];
    const links: DiagramLink[] = [];
    const notes: string[] = [];
    const refs = [...new Set(task?.analysis_review?.refs ?? answerValueRefs(task?.answer ?? ""))].slice(0, 16);
    const chartIds = [...new Set([...(chartId ? [chartId] : []),
      ...refs.filter(ref => ref.startsWith("art_")).map(ref => ref.split("#")[0]!),
      ...(task?.artifacts ?? [])])];
    if (chartIds.length > maxCharts) notes.push("制图来源展示最先引用的 3 张图表。");
    for (const id of chartIds.slice(0, maxCharts)) {
      const chart = await this.charts.get(id);
      if (!chart || chart.session_id !== sessionId) {
        if (chartId) throw new AppError("NOT_FOUND", "该图表不在当前会话");
        continue;
      }
      charts.push(chart);
    }
    const roots = [...new Set([...(resultId ? [resultId] : []), ...charts.map(chart => chart.source.result_id),
      ...refs.flatMap(ref => parseResultValueRef(ref)?.id ?? []), ...(refs.length ? [] : task?.results ?? [])])];
    const load = async (id: string, root: boolean) => {
      try {
        return await this.result(sessionId, id);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "NOT_FOUND" || (root && id === resultId)) throw error;
        return undefined;
      }
    };
    const selected = await Promise.all(roots.slice(0, maxResults).map(id => load(id, true)));
    for (const item of selected) if (item) results.set(item.id, item);
    for (const item of results.values()) {
      for (const parent of parentResultIds(item)) {
        if (results.has(parent) || results.size >= maxResults) continue;
        const record = await load(parent, false);
        if (record) results.set(parent, record);
      }
    }
    if (roots.length > maxResults || [...results.values()].some(result => parentResultIds(result).some(parent => !results.has(parent))))
      notes.push("部分上游结果超出展示范围或已不可用。");
    if (selected.some(item => !item)) notes.push("部分历史结果已不可用。");
    const linkedCharts = charts.filter(chart => results.has(chart.source.result_id));
    for (const ref of refs) {
      const resultRef = parseResultValueRef(ref);
      const chart = resultRef ? undefined : linkedCharts.find(item => ref.startsWith(item.id + "#"));
      if (resultRef ? results.has(resultRef.id) : chart && this.charts.resolve(ref, chart))
        links.push({ type: "ref", id: ref, label: `数值引用 ${links.length + 1}` });
    }
    for (const record of results.values()) links.push({ type: "result", id: record.id,
      label: record.label || (record.lineage || record.lineage_v2 ? "查看派生结果" : "查看保存结果") });
    for (const chart of linkedCharts) links.push({ type: "chart", id: chart.id, label: chart.spec.title || "查看图表" });
    return { results, charts: linkedCharts, links, notes };
  }
}
