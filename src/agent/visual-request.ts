import type { TaskRecord } from "./runtime.js";

// Only the user's request and their answers can select this route. Never infer that
// a measure is additive from a chart request, a column name or the shape of rows.
export function visualRequest(task: Pick<TaskRecord, "goal" | "original_goal" | "clarifications" | "context">) {
  if (task.context?.recovery === "verify") return;
  if (task.context?.visualization) return { interactive: true, trend: false };
  const request = [task.original_goal ?? task.goal, ...(task.clarifications ?? []).map(q => q.answer?.text)].join("\n");
  const clauses = request.split(/[。！？!?\n]/).map(s => s.trim()).filter(Boolean);
  let interactive = false, trend = false;
  for (const s of clauses) {
    if (/(?:为什么|为何|不能|无法|有什么区别|是什么|支持吗|解释|介绍|教程|why\b|how (?:can|do)|(?:怎么|如何).{0,10}(?:创建|生成|保存|使用|触发))/i.test(s)) continue;
    if (/(?:无需|不要|不用|不想|不需要|别|不做).{0,12}(?:画布|仪表[盘板]|交互|看板|圈选|dashboard)|(?:without|no) (?:a )?(?:dashboard|interactive|canvas)/i.test(s)) {
      interactive = trend = false;
      continue;
    }
    if (/(?:生成|做|创建|制作|绘制|提供|需要|想要|想看|展示|增加|给我|搭建|转成|改成|发布|出一|我要|帮我|来一|请用|换成).{0,60}(?:画布|交互(?:式)?(?:视图|图表|表格|明细|看板|仪表|趋势|分析)|可交互|可圈选|可拖选)|(?:build|create|generate|make) .{0,40}(?:interactive (?:view|chart|table|dashboard)|canvas)\b/i.test(s)) interactive = true;
    if (/圈选|拖选|选区对比|增减来源|变化来源|增减贡献|分项贡献|变化贡献|brushable|contribution breakdown/i.test(s)) trend = true;
  }
  const daily = /趋势|每日|每天|按日|按天|天的|日度|daily|trend/i.test(request);
  if (!interactive && !(daily && trend)) return;
  return { interactive, trend: daily };
}

export function visualGuidance(request: ReturnType<typeof visualRequest>, canvases: boolean) {
  if (!request) return "";
  return [
    "For this request use a ready analysis_plan and publish ONE interactive view with presentation_publish. Ordinary chart_create artifacts and d4t4-view fences cannot deliver it.",
    request.trend && 'For additive daily amounts prefer dashboard.trend (no kind). Plan the query BEFORE plotting: one ascending ISO day per row, daily total and separate wide columns for each requested breakdown. Each group must reconcile independently every day. Never sum unique users, rates or snapshots.',
    "For repeated dates, distinct counts, multiple measures, or limited evidence use analysis_review with exact displayed result refs, THEN publish version:1 components (root Column, Select or DateRange and DataTable with concise Chinese column_labels; optionally one relevant plot). Keep the original grain, distinct counts and material limitations. For a heatmap bind its saved Artifact. Cite at least one displayed result cell per dataset in the concise conclusion.",
    canvases ? "After publication the user can click 保存到画布. Never claim the board is already saved." : "Persistent canvas saving is disabled here.",
  ].filter(Boolean).join("\n");
}
