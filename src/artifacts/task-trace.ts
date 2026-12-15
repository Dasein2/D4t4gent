import type { TaskEvent } from "../agent/events.js";
import type { TaskRecord } from "../agent/runtime.js";

/** Only public receipts belong here. Raw events may include prompts, rows, SQL or model text. */
export interface TraceStep {
  seq: number;
  kind: "turn" | "tool" | "source" | "clarification" | "retry" | "notice" | "compaction" | "answer" | "task" | "dataset" | "presentation";
  title: string;
  status: "ok" | "error" | "cancelled" | "incomplete" | "running" | "info";
  purpose?: string;
  outcome?: string;
  turn?: number;
  tool?: string;
  sourceKind?: "metadata" | "preflight" | "source_select" | "control";
  code?: string;
  resultId?: string;
  chartId?: string;
  /** Offsets from the task's first start. Missing boundaries stay missing. */
  startMs?: number;
  endMs?: number;
  /** Use the recorded SDK/driver duration when available, otherwise the measured event span. */
  reportedMs?: number;
  durationMs?: number;
  model?: string;
  thinkingLevel?: string;
  /** Time to first response completion. The full turn can include subsequent tool execution. */
  responseMs?: number;
  reasoningObserved?: boolean;
  inputTokens?: number;
  outputTokens?: number;
}

export interface TaskTrace {
  steps: TraceStep[];
  turns: number;
  calls: number;
  failures: number;
  retries: number;
  notes: string[];
  timing: {
    elapsedMs?: number;
    /** These are separate measurements, outside the additive breakdown below. */
    queueMs?: number;
    executionMs?: number;
    sourceMs?: number;
    /** Mutually exclusive, in priority order. Unknown time stays in otherMs. */
    waitingMs?: number;
    toolMs?: number;
    modelMs?: number;
    otherMs?: number;
  };
}

const tools: Record<string, string> = {
  session_info: "检查会话能力和预算", skill_load: "加载分析方法", workspace_list: "查找可复用的结果",
  data_discover: "发现数据来源", catalog_search: "检索库表", catalog_overview: "查看表间关系",
  object_describe: "确认字段和表结构", data_profile: "抽样检查数据", query_explain: "检查查询计划",
  analysis_plan: "确定分析口径", ask_user: "发起口径确认", query_execute: "只读查询",
  result_read: "读取已存结果", result_compute: "汇总已存结果", result_transform: "在本地转换结果",
  execute_code: "在隔离环境中运行 Python", analysis_review: "核对结论依据", presentation_publish: "准备交互视图",
  chart_create: "生成图表", chart_revise: "更新图表标题", chart_archive: "调整图表归档状态", chart_list: "查找历史图表",
  erd_create: "生成库表关系图", analysis_diagram: "整理分析图解", job_get: "检查任务状态", job_cancel: "请求取消查询",
  dataset_create: "创建分析数据集", dataset_list: "查看数据集", dataset_drop: "移除数据集",
  snapshot_create: "固定结果快照", snapshot_list: "查找已存快照", snapshot_drop: "取消固定快照",
};
const sources = { metadata: "读取库表元数据", preflight: "预检查询", source_select: "向数据源查询", control: "管理数据库连接" };
const groups: Record<string, string> = { visuals: "图表和视图", compute: "本地计算", management: "任务和产物管理" };
const skills: Record<string, string> = {
  "data-analysis": "数据分析", "business-analysis": "业务分析", "data-validation": "数据校验",
  "statistical-analysis": "统计分析", "data-visualization": "数据可视化", "generative-ui": "交互视图",
};
const issues: Record<string, string> = {
  QUERY_TIMEOUT: "源库查询超时", QUERY_CANCELLED: "查询已取消", QUERY_COST_EXCEEDED: "预估查询成本超限",
  QUERY_BUDGET_EXCEEDED: "查询次数已用完", QUERY_INCOMPLETE: "未取得查询结果",
  SQL_FIELD_ERROR: "查询字段不匹配", SQL_DIALECT_ERROR: "查询语法不适用于当前数据库",
  SQL_SCOPE_VIOLATION: "查询超出授权范围", SOURCE_WRITE_FORBIDDEN: "只读规则拦截了写入",
  ANALYSIS_SCOPE_REQUIRED: "统计口径尚未确认", ANALYSIS_REVIEW_REQUIRED: "证据未通过核对",
  RESULT_NOT_FOUND: "找不到已存结果", RESULT_FAILED: "结果不可用", RESULT_ROW_LIMIT: "结果行数超限",
  SANDBOX_TIMEOUT: "隔离计算超时", SANDBOX_FAILED: "隔离计算失败", SANDBOX_UNAVAILABLE: "隔离环境不可用",
  SANDBOX_OUTPUT_INVALID: "计算输出未通过校验", SANDBOX_RESOURCE_LIMIT: "计算超出资源限制",
  MODEL_ERROR: "模型请求失败", MODEL_OUTPUT_TRUNCATED: "模型输出达到长度上限", TASK_INCOMPLETE: "未生成完整回答",
  COMPUTATION_INCOMPLETE: "计算未完成", COMPUTATION_UNCITED: "计算结果未被引用", VIEW_INCOMPLETE: "视图未完成",
  INVALID_INPUT: "参数未通过校验", FORBIDDEN: "当前账号无权访问", ASSET_ACCESS_REVOKED: "共享权限已撤销",
  ASSET_CHANGED: "共享配置已更新", SESSION_UNAVAILABLE: "数据库连接已失效", CONNECTION_FAILED: "无法连接数据源",
  CLARIFICATION_EXPIRED: "等待确认超时", SERVICE_RESTARTED: "服务重启中断了任务", TASK_TIMEOUT: "任务超时",
  TASK_BUDGET_EXCEEDED: "任务预算已用完", TASK_CANCELLED: "任务已取消", TURN_BUDGET_EXCEEDED: "分析轮次已用完",
  INTERNAL_ERROR: "执行遇到内部错误",
};
const notices: Record<string, string> = {
  CITATION_REPAIR: "发现引用不匹配，请求模型补全引用", CITATION_REPAIR_REJECTED: "补引未通过核对，保留原回答",
  CLARIFICATION_PENDING: "等待用户确认，未执行插入指令", STEERED: "收到用户补充指令",
};

type Fields = Record<string, unknown>;
const fields = (x: unknown): Fields => x && typeof x === "object" && !Array.isArray(x) ? x as Fields : {};
const count = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined;
const ms = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined;
const length = (x: unknown) => Array.isArray(x) ? x.length : undefined;
const known = (map: object, key: unknown): key is string => typeof key === "string" && Object.hasOwn(map, key);
const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ") || undefined;

// Only short public labels are eligible. Drop code-like or credential-like labels as a whole.
function label(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^[\p{L}\p{N} （）【】_.，。？、%+-]{1,80}$/u.test(value)) return;
  if (/\b(select|from|where|with|insert|update|delete|drop|show|describe|explain|import|return|print|exec|def|bearer)\b/i.test(value)) return;
  if (/password|secret|token|authorization|api[_ -]?key|sk-|密钥|密码|令牌|\d{11}|\b(res|art|task|sess|run)_[a-z0-9]{8,}/i.test(value)) return;
  return value.trim() || undefined;
}

function failure(step: TraceStep, code: unknown) {
  step.status = code === "TASK_CANCELLED" || code === "QUERY_CANCELLED" ? "cancelled" : "error";
  if (known(issues, code)) step.code = code;
  step.outcome = step.code ? issues[step.code] : "调用未成功";
}

function resultSummary(data: Fields) {
  const rows = count(data.row_count ?? data.rows);
  const columns = length(data.columns);
  return join(data.cached === true ? "复用已存结果" : "已保存结果", rows === undefined ? undefined : `${rows} 行`,
    columns === undefined ? undefined : `${columns} 列`,
    data.truncated === "rows" || data.truncated === "bytes" || data.completeness === "partial" ? "仅保留部分数据" : undefined,
    data.synthetic === true ? "含模拟数据" : undefined);
}

function toolPurpose(step: TraceStep, args: Fields) {
  switch (step.tool) {
    case "query_execute":
      if (args.dry_run === true) step.title = "预估查询成本";
      return label(args.label);
    case "session_info":
      if (known(groups, args.tool_group)) step.title = "请求启用" + groups[args.tool_group] + "工具";
      break;
    case "skill_load": return known(skills, args.id) ? `查阅${skills[args.id]}指引` : undefined;
    case "result_read": return args.mode === "summary" ? "查看列统计摘要" : "查看已保存的明细";
    case "result_transform": return fields(args.source).kind === "snapshot" ? "使用已固定快照" : "使用已保存的数据";
    case "result_compute": {
      const op = fields(args.operation);
      return join(length(op.filters) ? "筛选" : undefined, length(op.group_by) ? "分组" : undefined,
        length(op.aggregates) ? "聚合" : undefined, length(op.rates) ? "计算比率" : undefined, op.share ? "计算占比" : undefined);
    }
    case "chart_create": return label(args.title);
    case "object_describe": case "data_discover": case "catalog_overview":
      if (args.mode === "overview" || args.objects && step.tool === "data_discover") step.title = "查看表间关系";
      return length(args.objects) ? `检查 ${length(args.objects)} 个对象` : undefined;
    case "workspace_list": return args.section === "runs" ? "检查历史执行" : args.section === "artifacts" ? "查找已有图表" : undefined;
  }
}

function toolResult(step: TraceStep, data: Fields) {
  switch (step.tool) {
    case "query_execute": case "result_transform": case "result_compute":
      if (data.result_id) return resultSummary(data);
      if (data.blocked === true) return "预检提示查询将被拦截";
      if (count(data.estimated_scan_rows) !== undefined) return `预计扫描 ${data.estimated_scan_rows} 行`;
      break;
    case "result_read":
      if (count(data.row_count) !== undefined) return `已存结果共 ${data.row_count} 行`;
      break;
    case "analysis_plan":
      step.purpose = join(label(data.metric), label(data.window), label(data.grain));
      return join(data.scope_status === "ready" ? "已记录分析口径" : data.scope_status === "needs_clarification" ? "需要用户确认" : undefined,
        label(data.definition_basis));
    case "analysis_review":
      return join(Array.isArray(data.refs) ? `已核对 ${data.refs.length} 个引用` : undefined,
        data.status === "limited" ? "结论有适用限制" : undefined);
    case "presentation_publish":
      return join(Array.isArray(data.citations) ? `已核对 ${data.citations.length} 组引用` : undefined,
        data.surface_id ? "视图已暂存，等待最终确认" : undefined);
    case "data_discover": case "catalog_search": case "catalog_overview": case "object_describe": {
      const n = length(data.objects ?? data.tables);
      if (n !== undefined) return `返回 ${n} 个对象`;
      break;
    }
    case "data_profile": {
      const n = count(fields(data.profile).sampleRows);
      if (n !== undefined) return `抽样 ${n} 行`;
      break;
    }
    case "execute_code":
      if (Array.isArray(data.datasets)) return data.datasets.length === 1
        ? resultSummary(fields(data.datasets[0])) : `输出 ${data.datasets.length} 份结果`;
      break;
    case "chart_create": return data.reused ? "复用已有图表" : "图表已保存";
    case "skill_load": return data.reused ? "复用已加载的方法" : "已加载分析指引";
    case "session_info": return known(groups, data.group) ? "已启用可用工具" : undefined;
    case "workspace_list":
      if (Array.isArray(data.entries)) return `返回 ${data.entries.length} 项`;
      break;
  }
  return undefined;
}

type Interval = [number, number];
function coverage(spans: Interval[]) {
  let end = 0, total = 0;
  for (const [a, b] of spans.sort(([x], [y]) => x - y)) {
    total += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return total;
}

/** Wall time is not the sum of SDK durations: requests nest inside tools, and tools can overlap. */
function allocateTime(timing: TaskTrace["timing"], steps: TraceStep[], notes: Set<string>) {
  const elapsed = timing.elapsedMs;
  if (elapsed === undefined) return;
  const waits: Interval[] = [], calls: Interval[] = [], models: Interval[] = [], requests: Interval[] = [];
  for (const { kind, startMs: a, endMs, responseMs } of steps) {
    const spans = kind === "clarification" ? waits : kind === "tool" ? calls : kind === "turn" ? models : kind === "source" ? requests : undefined;
    if (!spans || a === undefined) continue;
    const b = kind !== "turn" ? endMs : responseMs === undefined ? undefined : a + responseMs;
    if (b === undefined || b < a || b > elapsed) continue;
    spans.push([a, b]);
  }
  const waiting = coverage(waits);
  const tools = coverage([...waits, ...calls]) - waiting;
  // In older records only the aggregate waiting time may remain, without its location.
  timing.waitingMs = Math.min(elapsed, Math.max(waiting, timing.waitingMs ?? 0));
  if (timing.waitingMs > waiting) notes.add("部分等待时间只有总计，无法定位到具体区间。");
  timing.toolMs = Math.min(elapsed - timing.waitingMs, tools);
  const rest = elapsed - timing.waitingMs - timing.toolMs;
  if (models.length) timing.modelMs = Math.min(rest, coverage([...waits, ...calls, ...models]) - waiting - tools);
  timing.otherMs = rest - (timing.modelMs ?? 0);
  if (requests.length) timing.sourceMs = coverage(requests);
}

/** The caller authorizes task + session first. Links are limited to the task's own recorded IDs. */
export function projectTaskTrace(task: TaskRecord, events: TaskEvent[]): TaskTrace {
  const log = events.filter(e => e.task_id === task.id && count(e.seq) !== undefined && e.type !== "message_delta")
    .sort((a, b) => a.seq - b.seq);
  const steps: TraceStep[] = [], notes = new Set<string>();
  const started = log.find(e => e.type === "task_started" && !e.data.resumed);
  const ended = log.find(e => e.type === "task_finished");
  const origin = Date.parse(task.started_at ?? started?.at ?? "");
  const elapsedMs = ms(Date.parse(task.finished_at ?? ended?.at ?? "") - origin);
  const timing: TaskTrace["timing"] = {
    elapsedMs, queueMs: ms(origin - Date.parse(task.created_at)),
    executionMs: ms(task.execution_ms), waitingMs: ms(task.waiting_ms),
  };
  const offset = (at?: string) => ms(Date.parse(at ?? "") - origin);
  const resultIds = new Set([...(task.results ?? []), ...(task.reused_results ?? []), ...(task.recovery_results ?? [])]);
  const chartIds = new Set(task.artifacts);
  const reportedResults = new Set<string>();
  function link(step: TraceStep, data: Fields) {
    const id = data.result_id, chart = data.chart_id;
    if (typeof id === "string" && /^res_[a-z0-9]{8,40}$/.test(id) && resultIds.has(id)) step.resultId = id;
    if (typeof chart === "string" && /^art_[a-z0-9]{8,32}$/.test(chart) && chartIds.has(chart)) step.chartId = chart;
  }

  const closed = !["queued", "running", "waiting_for_user"].includes(task.status);
  const pending = closed ? "incomplete" : "running";
  const open = new Map<string, TraceStep>();
  const questions = new Map<string, TraceStep>();
  const responded = new Set<TraceStep>();
  const completed = new Set<string>();
  let turn: TraceStep | undefined, compact: TraceStep | undefined;
  let lastSeq: number | undefined, turns = 0;
  function begin(ev: TaskEvent, kind: TraceStep["kind"], title: string, status: TraceStep["status"] = "info") {
    const step: TraceStep = { seq: ev.seq, kind, title, status, turn: turn?.turn, startMs: offset(ev.at) };
    steps.push(step);
    return step;
  }
  function finish(step: TraceStep, end: number | undefined, reported?: unknown) {
    if (step.status === pending) step.status = "ok";
    step.reportedMs = ms(reported);
    if (step.startMs !== undefined && end !== undefined && (end < step.startMs || elapsedMs !== undefined && end > elapsedMs)) {
      notes.add("存在时间异常的步骤，未计入耗时分布。");
    } else step.endMs = end;
    step.durationMs = step.reportedMs ?? (step.endMs !== undefined && step.startMs !== undefined ? step.endMs - step.startMs : undefined);
  }

  for (const ev of log) {
    if (ev.seq === lastSeq) continue;
    lastSeq = ev.seq;
    const d = ev.data;
    switch (ev.type) {
      case "task_started": {
        turn = undefined;
        open.clear();
        completed.clear();
        const start = begin(ev, "task", d.resumed ? "按确认的口径继续分析" : "开始分析");
        const recovery = task.context?.recovery;
        if (!d.resumed) start.purpose = recovery === "verify" ? "核对之前的证据" : recovery === "recalculate" ? "按原口径重新计算"
          : recovery === "continue" ? "接续已保存的结果" : undefined;
        break;
      }
      case "turn_started": {
        turns++;
        const n = count(d.turn);
        turn = begin(ev, "turn", n ? `Pi 第 ${n} 轮` : "Pi 分析轮次", pending);
        turn.turn = n;
        if (typeof d.model === "string" && /^[\p{L}\p{N}._/+:-]{1,160}$/u.test(d.model)
            && !/(:\/\/|\.\.|secret|token|password|api[_-]?key|sk-)/i.test(d.model)) turn.model = d.model;
        if (typeof d.thinking_level === "string" && /^(off|minimal|low|medium|high|xhigh|max)$/.test(d.thinking_level))
          turn.thinkingLevel = d.thinking_level;
        break;
      }
      case "reasoning_delta":
        if (turn && !responded.has(turn)) turn.reasoningObserved = true;
        break;
      case "model_response": {
        if (!turn?.turn || d.turn !== turn.turn || responded.has(turn)) break;
        responded.add(turn);
        const end = offset(ev.at);
        if (turn.startMs !== undefined && end !== undefined && (elapsedMs === undefined || end <= elapsedMs))
          turn.responseMs = ms(end - turn.startMs);
        turn.inputTokens = count(d.input_tokens);
        turn.outputTokens = count(d.output_tokens);
        if (d.stop_reason === "error") failure(turn, "MODEL_ERROR");
        else if (d.stop_reason === "aborted") turn.status = "cancelled";
        else if (d.stop_reason === "length") failure(turn, "MODEL_OUTPUT_TRUNCATED");
        else if (d.has_tools) turn.outcome = "请求调用工具";
        else if (d.stop_reason === "stop") turn.outcome = "模型已返回答复";
        break;
      }
      case "usage":
        // usage is a session-wide cumulative snapshot, not this turn's token count.
        if (turn) finish(turn, offset(ev.at));
        turn = undefined;
        break;
      case "tool_started": case "tool_finished": case "source_request": {
        const source = ev.type === "source_request";
        if (source && d.phase !== "started" && d.phase !== "finished") break;
        const first = source ? d.phase === "started" : ev.type === "tool_started";
        const id = source ? d.id : d.call_id;
        // Source IDs restart at 1 after a new prompt, including clarification and repair.
        const key = typeof id === "string" || typeof id === "number" ? `${source ? "source" : "tool"}:${id}` : undefined;
        const unique = `${turn?.seq}:${key}`;
        let step = key ? open.get(key) : undefined;
        if (first && step && step.turn === turn?.turn) break;
        if (first) step = undefined;
        if (key && completed.has(unique) && (!source || !first)) break;
        if (!step) {
          if (source) {
            const kind = known(sources, d.kind) ? d.kind as keyof typeof sources : undefined;
            step = begin(ev, "source", kind ? sources[kind] : "数据源请求", pending);
            step.sourceKind = kind;
          } else {
            const tool = known(tools, d.tool) ? d.tool : undefined;
            step = begin(ev, "tool", tool ? tools[tool]! : "调用工具", pending);
            step.tool = tool;
            if (first) step.purpose = toolPurpose(step, fields(d.args));
          }
          if (!first) {
            delete step.startMs;
            notes.add("部分调用缺少开始记录，未计入耗时分布。");
          }
        }
        if (first) {
          if (key) {
            open.set(key, step);
            completed.delete(unique);
          }
          break;
        }
        if (key) {
          open.delete(key);
          completed.add(unique);
        }
        finish(step, offset(ev.at), d.duration_ms);
        const details = fields(d.details);
        const code = source ? d.code : d.error_code ?? details.code;
        if (d.is_error || code) failure(step, code);
        else if (!source && step.tool) {
          step.outcome = join(toolResult(step, details), details.repeated === true ? "已用相同参数调用过" : undefined);
          link(step, step.tool === "execute_code" && Array.isArray(details.datasets) ? fields(details.datasets[0]) : details);
          if (step.resultId) reportedResults.add(step.resultId);
        }
        break;
      }
      case "question_asked": {
        const question = begin(ev, "clarification", "等待用户确认", pending);
        question.startMs = typeof d.asked_at === "string" ? offset(d.asked_at) : question.startMs;
        question.purpose = label(d.question);
        const id = d.id ?? d.question_id;
        if (typeof id === "string") questions.set(id, question);
        break;
      }
      case "question_answered": {
        const question = typeof d.question_id === "string" && questions.get(d.question_id);
        if (question) {
          finish(question, offset(typeof d.answered_at === "string" ? d.answered_at : ev.at));
          question.outcome = "用户已补充口径";
        } else begin(ev, "clarification", "用户已补充口径", "ok");
        break;
      }
      case "retry":
        begin(ev, "retry", count(d.attempt) ? `模型请求重试 · 第 ${d.attempt} 次` : "重试模型请求");
        break;
      case "notice": {
        if (known(notices, d.code)) begin(ev, "notice", notices[d.code]!).code = d.code;
        else if (known(issues, d.code)) begin(ev, "notice", issues[d.code]!, "error").code = d.code;
        break;
      }
      case "context_compacting":
        compact = begin(ev, "compaction", "压缩会话上下文", pending);
        break;
      case "context_compacted":
        if (compact) finish(compact, offset(ev.at));
        else {
          compact = begin(ev, "compaction", "结束上下文压缩");
          compact.endMs = compact.startMs;
          delete compact.startMs;
        }
        compact.status = d.aborted ? "cancelled" : d.completed ? "ok" : "incomplete";
        compact = undefined;
        break;
      case "dataset_ready":
        // Most dataset receipts duplicate a finished tool. Keep uploads and additional outputs.
        if (d.tool === "attachment_import" || typeof d.result_id === "string" && !reportedResults.has(d.result_id)) {
          const dataset = begin(ev, "dataset", d.tool === "attachment_import" ? "导入附件表格" : "数据集就绪", "ok");
          dataset.outcome = resultSummary(d);
          link(dataset, d);
        }
        break;
      case "ui_ready": begin(ev, "presentation", "交互视图已发布", "ok"); break;
      case "ui_error": begin(ev, "presentation", "暂存视图已撤回", "incomplete"); break;
      case "answer_ready": begin(ev, "answer", "回答就绪", "ok"); break;
      case "task_finished": {
        const status = task.status === "succeeded" ? "ok" : task.status === "failed" ? "error" : task.status === "cancelled" ? "cancelled" : "incomplete";
        const end = begin(ev, "task", { ok: "分析完成", error: "分析失败", cancelled: "分析已取消", incomplete: "分析未完成" }[status], status);
        end.startMs = elapsedMs ?? end.startMs;
        const code = task.error?.code;
        if (known(issues, code)) { end.code = code; end.outcome = issues[code]; }
        else if (status === "ok" && task.analysis_review) end.outcome = join(
          `最终核对 ${task.analysis_review.refs.length} 个引用`, task.analysis_review.status === "limited" ? "结论有适用限制" : undefined);
        break;
      }
    }
  }

  // A saved clarification can survive a crash between saving the task and appending an event.
  for (const [i, q] of (task.clarifications ?? []).entries()) {
    let step = questions.get(q.id);
    if (!step) {
      const startMs = offset(q.asked_at);
      step = { kind: "clarification", seq: -1 - i, status: pending, title: "等待用户确认", startMs, purpose: label(q.question) };
      const index = steps.findIndex(s => startMs !== undefined && s.startMs !== undefined && s.startMs > startMs);
      steps.splice(index === -1 ? steps.length : index, 0, step);
    }
    if (q.answer) {
      finish(step, offset(q.answer.answered_at));
      const choice = q.options?.find(option => option.id === q.answer?.option_id);
      step.outcome = join("用户已补充口径", label(choice?.label));
    } else if (closed && elapsedMs !== undefined && step.endMs === undefined) {
      finish(step, Math.min(elapsedMs, offset(q.expires_at) ?? elapsedMs));
      step.status = task.status === "cancelled" ? "cancelled" : "incomplete";
    }
  }
  const calls = steps.filter(s => s.kind === "tool");
  if (closed && steps.some(s => (s.kind === "tool" || s.kind === "source") && s.endMs === undefined))
    notes.add("部分调用缺少有效结束记录，未计入耗时分布。");
  if (!turns && !calls.length) notes.add("未保存逐轮调用明细，无法还原具体步骤。");
  else if (turns < task.turns || (task.activity?.tool_calls ?? 0) > calls.length) notes.add("仅展示可恢复的部分调用记录。");
  if (elapsedMs === undefined && closed) notes.add("缺少有效起止时间，无法计算总历时。");
  allocateTime(timing, steps, notes);
  return {
    steps, timing, turns: Math.max(turns, count(task.turns) ?? 0), calls: calls.length,
    failures: calls.filter(step => step.status === "error").length,
    retries: steps.filter(step => step.kind === "retry").length, notes: [...notes],
  };
}
