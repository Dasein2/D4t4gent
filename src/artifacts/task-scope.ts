import type { TaskRecord } from "../agent/runtime.js";
import { parseResultValueRef, type BusinessEvidence, type Window } from "../business/types.js";
import type { ResultMeta } from "../results/store.js";
import type { Artifact, ChartSpec } from "./types.js";

export interface ScopeSection {
  title: string;
  source: string;
  rows: Array<{ label: string; value: string }>;
  resultId?: string;
  pending?: boolean;
}

type Field = [label: string, value?: string];
type Scope = NonNullable<ChartSpec["scope"]>;

// Only project named metadata below. Free-text labels may themselves contain pasted
// queries, credentials, snippets or internal references. Never use them as markup.
function text(value: string | undefined, limit = 200): string {
  if (typeof value !== "string" || value.length > 2048) return "";
  const line = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/gu, " ").trim();
  if (/[\x60\\{}@]|~{3}|<\/?[a-z!]|:\/\/|\b(?:res|art|task|sess|run)_[a-z0-9]{8,}/i.test(line)) return "";
  if (/\b(?:select|insert into|delete from|update \w+ set|drop table|where|group by|import|exec|def|function|return)\b/i.test(line)) return "";
  if (/\b(?:sum|avg|count|print|require|eval|fetch|alert|console\.log)\s*\(|=>/i.test(line)) return "";
  if (/\bbearer\s|\bsk-|password|secret|api[_ -]?key|token|authorization|密码|密钥|令牌|\d{11,}/i.test(line)) return "";
  const chars = Array.from(line);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : line;
}

function scopeFields(scope: Scope): Field[] {
  return [
    ["定义依据", scope.definition_basis], ["统计对象", scope.population],
    ["时间范围", scope.window], ["对比基线", scope.baseline], ["统计粒度", scope.grain],
  ];
}

function businessFields(evidence: BusinessEvidence): Field[] {
  const { metric, request, dimension } = evidence;
  const period = (w: Window) => `${w.start} 至 ${w.end}（不含结束日）`;
  const methods = {
    count: "计数", distinct: "去重计数", sum: "求和", net: "原值减去扣减项",
    ratio: evidence.ratio_multiplier === 100 ? "分子 ÷ 分母 × 100" : "分子 ÷ 分母",
  };
  const filters = request.filters.map(({ id, value }) => {
    const visible = !/(?:^|_)(?:id|email|phone|mobile|user|account|token|address|name)(?:_|$)/i.test(id) && text(String(value));
    return visible ? `${id} = ${visible}` : `${id}（已隐藏取值）`;
  });
  const grouping = [request.grain === "day" ? "按日" : "整个期间", dimension?.label,
    dimension?.additive === false ? "各组不可加总" : ""].filter(Boolean).join(" · ");
  return [
    ["指标定义", metric.definition], ["计算方法", evidence.measure && methods[evidence.measure]], ["单位", metric.unit],
    ["统计期间", period(request.window)], ["时区", evidence.timezone],
    ["对比期间", request.comparison && period(request.comparison)], ["分组粒度", grouping],
    ["已用筛选", filters.join("、")],
    ["来源表", evidence.tables.map(t => `${t.schema}.${t.name}`).join("、")],
    ["核验限制", evidence.status === "verified" ? undefined : evidence.reasons.join("；") ||
      (evidence.status === "limited" ? "仅适用于已覆盖范围" : "指标尚未核实")],
  ];
}

function resultFields(meta: ResultMeta, task: TaskRecord): Field[] {
  const operation = meta.lineage_v2?.operation ?? meta.lineage?.operation;
  const inputs = meta.lineage_v2 ? new Set(meta.lineage_v2.parents.map(p => p.result_id)).size : Number(Boolean(meta.lineage));
  const method = operation === "python" ? `Python 计算 · ${inputs} 份输入`
    : operation === "local_sql" ? "基于保存结果做本地变换" : undefined;
  const reviewed = task.status === "succeeded" && task.evidence_status !== "unverified" ? task.analysis_review?.refs ?? [] : [];
  const cited = new Set<string>();
  for (const ref of reviewed.slice(0, 16)) {
    const cell = parseResultValueRef(ref);
    if (cell?.id !== meta.id || cell.row >= meta.rowCount) continue;
    const field = text(meta.columns[cell.column]?.name, 40);
    if (field) cited.add(field);
  }
  const fields = meta.columns.slice(0, 8).map(column => text(column.name, 40)).filter(Boolean);
  const limits = [
    meta.synthetic && "含模拟数据",
    meta.truncated === "rows" && "达到行数上限，仅覆盖保留的行",
    meta.truncated === "bytes" && "达到大小上限，仅覆盖保留的行",
    (task.reused_results?.includes(meta.id) || meta.cached) && "复用已有结果",
  ].filter(Boolean);
  return [
    ["处理方式", method], ["使用限制", limits.join(" · ")],
    ["保存规模", `${meta.rowCount} 行 · ${meta.columns.length} 列`],
    ["复核引用字段", [...cited].join("、")],
    ["输出字段", fields.length && cited.size !== meta.columns.length ? fields.join("、") + (meta.columns.length > fields.length ? "…" : "") : undefined],
    ["记录时区", meta.timezone],
  ];
}

/** The caller supplies only authorized evidence for this task, including its saved upstream results. */
export function projectTaskScope(task: TaskRecord, results: Map<string, ResultMeta>, charts: Artifact[]): ScopeSection[] {
  const sections: ScopeSection[] = [];
  const seen = new Set<string>();
  function add(title: string, source: string, pairs: Field[], extra: Pick<ScopeSection, "resultId" | "pending"> = {}) {
    const heading = text(title, 72);
    const rows: ScopeSection["rows"] = [];
    for (const [key, raw] of pairs) {
      const label = text(key, 32), value = text(raw);
      if (label && value && !rows.some(row => row.label === label && row.value === value)) rows.push({ label, value });
      if (rows.length >= 12) break;
    }
    if (!heading || !rows.length) return;
    const section = { title: heading, source, rows, ...extra };
    const key = JSON.stringify(section);
    if (seen.has(key)) return;
    seen.add(key);
    sections.push(section);
  }

  const plan = task.analysis_plan;
  const questions = task.clarifications ?? [];
  for (const q of questions.slice(-8).reverse()) {
    const answer = q.answer;
    if (answer) {
      add(q.question, "用户已答复", [[answer.option_id ? "已选口径" : "补充说明", answer.text], ["对应字段", answer.field_ref]]);
    } else {
      const options: Field[] = (q.options ?? []).slice(0, 4).map(item =>
        ["备选口径", [item.label, item.field_ref].filter(Boolean).join(" · ")]);
      add(q.question, task.status === "waiting_for_user" ? "待用户确认" : "未答复",
        [["影响", q.impact], ...options], { pending: true });
    }
  }
  if (plan) add(plan.metric, "分析计划", scopeFields(plan),
    plan.scope_status === "needs_clarification" ? { pending: true } : {});

  const saved: ResultMeta[] = [];
  for (const [id, meta] of results) {
    if (meta.sessionId !== task.session_id || id !== meta.id || meta.error) continue;
    saved.push(meta);
    if (saved.length >= 10) break;
  }
  for (const meta of saved) {
    if (meta.business) add(meta.business.metric.label, "指标执行记录", businessFields(meta.business), { resultId: meta.id });
  }
  const limitations = task.analysis_review?.limitations ?? [];
  add("结论适用范围", "证据复核", limitations.slice(0, 6).map(note => ["限制", note]));

  for (const chart of charts.slice(0, 3)) {
    const { spec, source } = chart;
    if (!spec.scope || chart.status !== "ready" || chart.session_id !== task.session_id ||
        source.session_id !== task.session_id || source.result_id !== spec.result_id ||
        !saved.some(meta => meta.id === source.result_id)) continue;
    // Charts take a snapshot at creation. Keep the old scope visible if the plan later changed.
    const snapshot = scopeFields(spec.scope);
    const same = plan && plan.metric === spec.scope.metric &&
      scopeFields(plan).every(([, value], i) => value === snapshot[i]![1]);
    const fields: Field[] = same ? [] : snapshot;
    fields.push(["图表", spec.title !== spec.scope.metric ? spec.title : undefined],
      ["坐标与系列", [spec.x?.field, spec.y?.field, spec.series?.field].filter(Boolean).join("、")],
      ["数值字段", spec.value?.field], ["单位", spec.unit]);
    add(spec.scope.metric, "图表口径", fields, { resultId: source.result_id });
  }

  const terms = task.glossary_hits ?? [];
  add("术语参考", "术语库匹配", terms.slice(0, 6).map(hit => [hit.term, hit.definition]));

  for (const [index, meta] of saved.entries()) {
    const title = text(meta.business?.metric.label, 72) || (!meta.upload && text(meta.label, 72)) ||
      meta.columns.slice(0, 3).map(c => text(c.name, 24)).filter(Boolean).join("、") || `结果 ${index + 1}`;
    const source = meta.upload ? "上传表格" : meta.lineage_v2 || meta.lineage ? "派生结果" : "保存结果";
    add(title, source, resultFields(meta, task), { resultId: meta.id });
  }
  return sections;
}
