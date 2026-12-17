import { parseResultValueRef } from "../business/types.js";
import type { TaskRecord } from "./runtime.js";
import type { ResultMeta } from "../results/store.js";
import { answerValueRefs } from "./analysis-workflow.js";
import { visualRequest } from "./visual-request.js";

export const localTools = new Set(["result_transform", "result_compute", "execute_code"]);

export interface Deliveries {
  local: string[];
  input?: string;
  failed?: string;
  worker_reason?: string;
  queryFailed?: string;
  viewFailed?: boolean;
}

// Use successful execution receipts and surviving session metadata, never model claims.
export function missingDelivery(task: TaskRecord, results: ResultMeta[], staged: boolean, answer: string, goal = task.goal, presentation = false) {
  if (task.context?.recovery === "verify") return;
  if (task.context?.visualization && (!task.visual_plan || !staged))
    return { code: "VIEW_INCOMPLETE", message: task.context.visualization.result_id && !task.visual_plan?.allow_query
      ? "未能仅凭选中的结果生成视图。可调整图表或允许补查。" : "未能生成已选视图，请检查数据范围和图表所需的字段。" };
  const d = task.deliveries;
  const local = !/(?:不要|无需|不需要)本地计算/.test(goal) && /本地(?:进行|重新|执行)?(?:计算|汇总|求和|统计)|(?:训练|拟合|建立)(?:回归)?模型|回归建模|训练模型|用(?:已有|已存|已保存)结果计算|\bcompute locally\b/i.test(goal);
  const save = !/(?:不要|不需要|无需)保存/.test(goal) && /(?:计算|汇总).{0,12}保存|保存(?:计算结果|合计|汇总结果|结果)|save (?:the )?(?:result|sum)/i.test(goal);
  const dashboard = /(?:做|生成|创建|制作|绘制|提供|需要|展示|增加|给我|搭建).{0,60}(?:仪表板|仪表盘|dashboard)|(?:build|create|generate|make) .{0,40}dashboard/i.test(goal)
    && !/(?:无需|不需要|不要|不做).{0,8}(?:仪表板|仪表盘|dashboard)/i.test(goal);
  const refs = answerValueRefs(answer).map(parseResultValueRef).filter(cell => !!cell);
  const saved = results.filter(m => !m.error && !m.upload && task.results.includes(m.id));
  const outputs = saved.filter(m => d?.local.includes(m.id));
  const required = local || d?.local.length ? outputs : saved.filter(m => m.taskId === task.id);
  if (d?.failed || ((local || save) && !required.length))
    return { code: "COMPUTATION_INCOMPLETE", message: d?.failed ?? "未找到本轮要求的已保存结果。" };
  const citesOutput = required.some(m => refs.some(cell => cell.id === m.id
    && cell.row < m.rowCount && cell.column < m.columns.length));
  if ((local || save) && !citesOutput)
    return { code: "COMPUTATION_UNCITED", message: "回答没有引用本轮计算结果的单元格。" };
  if (!staged && presentation && visualRequest(task)?.interactive && (saved.length || task.artifacts?.length || task.analysis_review?.refs.length))
    return { code: "VIEW_INCOMPLETE", message: "本轮未发布交互视图，已保留可用的分析结果。可继续生成视图。" };
  if (!staged && (dashboard || (d?.viewFailed && (task.analysis_plan?.delivery === "chart" || /图表|折线图|柱状图|chart/i.test(goal)) && !task.artifacts?.length)))
    return { code: "VIEW_INCOMPLETE", message: "本轮没有可发布的视图。" };
  if (d?.queryFailed && !saved.length && !task.analysis_review?.refs.length)
    return { code: "QUERY_INCOMPLETE", message: d.queryFailed };
}
