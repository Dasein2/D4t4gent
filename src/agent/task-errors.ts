import { explainReview, type ReviewProblem } from "./review-recovery.js";

/** User-facing classification of why an analysis task ended without a clean answer. */
export type TaskErrorCategory = "evidence" | "scope" | "budget" | "model" | "source" | "interrupted" | "internal";

export interface TaskErrorInfo {
  code: string;
  /** Technical message, kept for the details panel and support. */
  message: string;
  review?: ReviewProblem;
  category?: TaskErrorCategory;
  title?: string;
  hint?: string;
  retryable?: boolean;
}

type Entry = { category: TaskErrorCategory; title: string; hint: string; retryable: boolean };

const entry = (category: TaskErrorCategory, title: string, hint: string, retryable = true): Entry => ({ category, title, hint, retryable });

const TABLE: Record<string, Entry> = {
  COMPUTATION_INCOMPLETE: entry("evidence", "计算未完成", "缺少成功保存的计算结果。回答中的推算尚未核实，请基于已存数据重试计算。"),
  COMPUTATION_UNCITED: entry("evidence", "已保存结果，回答缺少对应依据", "请查看结果表或继续核对引用。"),
  VIEW_INCOMPLETE: entry("evidence", "图表未生成", "可继续生成图表，或先查看已保存的表格。"),
  QUERY_INCOMPLETE: entry("source", "未取得查询结果", "请检查字段、筛选条件和数据范围。"),
  ANALYSIS_REVIEW_REQUIRED: entry("evidence", "答案里的数值引用没有通过核对", "这份答案尚未通过证据核对。请先查看原始依据，缺少必要数据时再按原口径重算。"),
  ANALYSIS_SCOPE_REQUIRED: entry("scope", "统计口径还没有确认", "这个问题有多种合理口径。请先回答追问，或在问题里写明口径后重试。"),
  TASK_BUDGET_EXCEEDED: entry("budget", "分析步骤已用完", "问题涉及的内容较多，在步数上限内没有写出结论。可以缩小范围，或拆成几个小问题。"),
  TASK_TIMEOUT: entry("budget", "分析超时", "分析超过了时间上限。可以缩小时间范围，或先看汇总再看明细。"),
  QUERY_BUDGET_EXCEEDED: entry("budget", "查询次数已用完", "本会话的源库查询额度已经用完。可以基于已保存的结果继续提问，或新建会话。", false),
  QUERY_TIMEOUT: entry("source", "源库查询超时", "查询在源库上执行太久。请缩小时间范围，或加上分区、时间过滤条件。"),
  QUERY_COST_EXCEEDED: entry("source", "查询成本过高", "预估扫描量超过上限。请缩小范围后重试。"),
  SESSION_UNAVAILABLE: entry("source", "数据库连接已失效", "请重新连接数据库后再提问。已保存的结果仍可查看。"),
  ASSET_ACCESS_REVOKED: entry("source", "共享资产已不可用", "请联系管理员确认资产状态和授权。已保存的结果仍可查看。", false),
  ASSET_CHANGED: entry("source", "共享资产配置已更新", "请恢复会话以使用最新连接配置。已保存的结果仍可查看。"),
  CONNECTION_FAILED: entry("source", "无法连接数据库", "请检查连接配置和网络后重试。"),
  MODEL_ERROR: entry("model", "模型服务返回错误", "模型接口暂时不可用或拒绝了请求。稍后重试，或在输入框下方换一个模型。"),
  MODEL_OUTPUT_TRUNCATED: entry("model", "回答被截断", "模型输出达到长度上限。请缩小问题范围，或换一个输出更长的模型。"),
  MODEL_NOT_CONFIGURED: entry("model", "尚未配置模型", "请先在模型管理里配置并选择一个可用模型。", false),
  TASK_INCOMPLETE: entry("model", "没有生成完整答案", "模型在给出最终答案前就停止了。已保留执行过程，可以直接重试。"),
  TASK_INTERRUPTED: entry("interrupted", "分析被中断", "执行过程被打断。可以重新发起分析。"),
  TASK_CANCELLED: entry("interrupted", "分析已取消", "你取消了这次分析。", false),
  SERVICE_RESTARTED: entry("interrupted", "服务重启，分析已结束", "服务重启时这次分析还没有完成，不会自动重放。可以在历史中查看已有内容并重新发起。"),
  CLARIFICATION_EXPIRED: entry("interrupted", "追问已过期", "等待回答超时，这次分析已结束。可以重新发起分析。"),
  SESSION_CLOSED: entry("interrupted", "会话已关闭", "会话关闭时这次分析还没有完成。", false),
  SESSION_EXPIRED: entry("interrupted", "会话已过期", "请新建会话后重新提问。", false),
};

const FALLBACK = entry("internal", "分析过程出现内部错误", "这不是你的操作问题。已保留执行过程，可以重试；如果反复出现，请把任务编号反馈给管理员。");

const PREFIXES: Array<[RegExp, Entry]> = [
  [/^SQL_/, entry("source", "SQL 没有通过检查", "生成的 SQL 被只读规则拦截，或存在语法、字段问题。可以换个说法重新提问，或指明要用的表和字段。")],
  [/^(RESULT|DATASET|WORKSPACE)_/, entry("source", "已保存的结果不可用", "引用的结果或数据集已过期或不存在。请重新发起查询。")],
  [/^(CHART|ARTIFACT|DIAGRAM)_/, entry("internal", "图表生成失败", "数据已经取得，只是图表没有画出来。可以改用表格查看，或换一种图表类型再试。")],
  [/^(SESSION|CONNECTION|SSH|RECONNECT)_/, entry("source", "数据库连接异常", "请检查连接后重试，必要时重新连接数据库。")],
];

/** Attach the category, a plain-language title and a next step to a raw task error. */
export function describeTaskError(error: TaskErrorInfo): TaskErrorInfo {
  if (error.code === "MODEL_ERROR" && /\b400\b|bad request/i.test(error.message))
    return { code: error.code, message: error.message, ...entry("model", "模型拒绝了请求（400）", "可能与工具参数格式或上下文限制有关。可切换模型继续，已有结果仍可查看。") };
  const exact = Object.hasOwn(TABLE, error.code) ? TABLE[error.code] : undefined;
  const known = exact ?? PREFIXES.find(([pattern]) => pattern.test(error.code))?.[1] ?? FALLBACK;
  const review = error.code === "ANALYSIS_REVIEW_REQUIRED" && error.review;
  return { code: error.code, message: error.message, ...known, ...(review && { review, ...explainReview(review) }) };
}
