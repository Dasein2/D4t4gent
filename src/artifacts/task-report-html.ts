import type { TaskReport } from "./task-report.js";
import type { DiagramLink } from "./diagram-types.js";
import type { TraceStep } from "./task-trace.js";
import { reportCss } from "./task-report-style.js";

const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const ms = (v?: number) => v === undefined ? "—" : v < 1000 ? `${Math.round(v)} ms`
  : v < 60_000 ? `${+(v / 1000).toFixed(2)} 秒` : `${Math.floor(v / 60000)} 分 ${Math.floor((v % 60000) / 1000)} 秒`;
const num = (n: number) => n.toLocaleString("zh-CN");
const when = (at: string) => Number.isFinite(Date.parse(at)) ? new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "";
const statuses = { succeeded: "已完成", incomplete: "未完成", cancelled: "已取消", failed: "失败", running: "执行中", queued: "排队中", waiting_for_user: "待确认" };
const states = { ok: "完成", error: "失败", cancelled: "已取消", running: "执行中", incomplete: "未完成", info: "" };
const issue = (step: TraceStep) => ["error", "cancelled", "incomplete"].includes(step.status) || step.kind === "retry";
const hint = (text: string) => `<p class="hint">${esc(text)}</p>`;
const action = (index: number, title: string) => index < 0 ? "" : `<button class="host" data-link="${index}">${esc(title)} ↗</button>`;
const stat = (title: string, text: string) => `<div><dt>${esc(title)}</dt><dd>${esc(text)}</dd></div>`;
const tag = (title: string) => `<span class="tag">${esc(title)}</span>`;

function sources(data: TaskReport, links: DiagramLink[]) {
  if (!data.outputs?.length) return "";
  const outputs = data.outputs.map(r => `<details class="record"><summary>${esc(r.title)} <small>${num(r.rows)} 行</small></summary>
    ${r.parents.length ? hint("上游结果 · " + r.parents.join("、")) : ""}
    ${hint("输出字段：" + r.fields)}${r.figures.map(f => hint("图表 · " + f)).join("")}
    ${r.sql ? `<pre>${esc(r.sql)}</pre>` : ""}${action(links.findIndex(l => l.id === r.id), "查看完整结果")}</details>`);
  return `<section><h2>结果与查询依据</h2>${outputs.join("")}</section>`;
}

function timeline(data: TaskReport, links: DiagramLink[]) {
  const trace = data.trace!;
  const { steps, timing, turns, calls, failures, retries } = trace;
  const detailed = calls > 0 || steps.some(s => s.kind === "turn");
  const compact = detailed && steps.some(s => s.kind === "source" && !issue(s));
  const intro = `<dl class="stats">${stat("Pi 轮次", turns || detailed ? num(turns) : "—")}${stat("工具调用", detailed ? num(calls) : "—")}${stat("工具失败 / 模型重试", detailed ? `${failures} / ${retries}` : "—")}${stat("总历时", ms(timing.elapsedMs))}</dl>`;
  const toolbar = `<div class="toolbar"><h2>执行顺序</h2><div class="filters" role="group" aria-label="筛选执行记录">
    ${compact ? '<button data-mode="key" aria-pressed="true">主要步骤</button>' : ""}
    <button data-mode="all" aria-pressed="${!compact}">全部</button>${calls ? '<button data-mode="tools" aria-pressed="false">仅工具</button>' : ""}
    ${steps.some(issue) ? '<button data-mode="issues" aria-pressed="false">异常与重试</button>' : ""}</div></div>`;
  // Group actions by their actual turn event. Turn numbers may restart after a clarification.
  const actions = new Map<TraceStep, TraceStep[]>();
  let current: TraceStep | undefined;
  for (const step of steps) {
    if (step.kind === "turn") {
      current = step;
      actions.set(step, []);
    } else if (step.kind === "task") current = undefined;
    else if (current && step.kind === "tool" && step.turn === current.turn) actions.get(current)!.push(step);
  }
  const shortcuts = Array.from(actions, ([turn, tools]) => {
    const first = tools[0];
    const name = first ? (first.tool === "query_execute" && first.purpose || first.title) +
      (tools.length > 1 ? ` 等 ${tools.length} 次调用` : "") : turn.outcome || states[turn.status] || turn.title;
    return `<button data-jump="turn-${turn.seq}" ${issue(turn) || tools.some(issue) ? "data-issue" : ""}>
      <small>${esc(turn.title)} <span aria-hidden="true">↓</span></small>${esc(name)}</button>`;
  });
  const path = `<nav aria-label="跳转到 Pi 轮次">${shortcuts.join("")}</nav>`;
  const overview = shortcuts.length > 8 ? `<details class="record"><summary>查看全部 ${shortcuts.length} 轮调用</summary>${path}</details>`
    : shortcuts.length > 1 ? path : "";
  const rows = steps.map(step => {
    const isTurn = step.kind === "turn";
    const outcome = [step.outcome, step.code].filter(Boolean).join(" · ");
    const tools = actions.get(step);
    const decision = tools?.length ? [...new Set(tools.map(t => t.title))].join("、") : !issue(step) && step.outcome;
    const title = isTurn && decision ? step.title + " · " + decision : step.purpose && step.kind === "tool" ? step.purpose : step.title;
    const secondary = isTurn ? [step.model, step.thinkingLevel && "推理档位 " + step.thinkingLevel,
      step.reasoningObserved && "收到推理事件", step.responseMs !== undefined && "响应 " + ms(step.responseMs),
      step.inputTokens !== undefined && step.outputTokens !== undefined && (step.inputTokens || step.outputTokens) &&
        `输入 ${num(step.inputTokens)} / 输出 ${num(step.outputTokens)} tokens`,
      issue(step) && outcome].filter(Boolean).join(" · ") :
      [title === step.title ? step.purpose : step.title, outcome].filter(Boolean).join(" · ");
    const id = step.resultId || step.chartId;
    const link = id ? action(links.findIndex(l => l.id === id), step.chartId ? "查看图表" : "查看结果") : "";
    const state = step.kind === "task" || (isTurn && !issue(step)) ? "" : states[step.status];
    return `<li data-kind="${step.kind}" data-status="${step.status}" ${issue(step) ? 'data-issue' : ""} ${isTurn ? `id="turn-${step.seq}" tabindex="-1"` : ""}>
      <span class="offset">${step.startMs === undefined ? "—" : "+" + ms(step.startMs)}</span>
      <div class="step"><div class="line">${!isTurn && step.turn ? `<small class="turn-ref">第 ${step.turn} 轮</small>` : ""}
      <strong>${esc(title)}</strong>${step.tool ? `<code>${esc(step.tool)}</code>` : ""}${link}</div>
      ${secondary ? `<p>${esc(secondary)}</p>` : ""}</div>
      <div class="right">${state ? `<span class="state">${state}</span>` : ""}${step.durationMs !== undefined ? `<b>${ms(step.durationMs)}</b>` : ""}</div>
    </li>`;
  }).join("");
  return intro + overview + (data.plan && !steps.some(step => step.tool === "analysis_plan" && step.purpose)
    ? `<div class="scope-line"><b>分析计划</b>${esc(data.plan)}</div>` : "") +
    (rows ? toolbar + hint("按实际开始顺序排列，轮次用时包含同轮工具，并行调用可能重叠。" +
      (compact ? "在「全部」中查看数据源请求。" : "") +
      (steps.some(s => s.reasoningObserved) ? "推理标记只说明收到过推理事件。" : "")) +
    `<ol class="timeline" data-filter="${compact ? "key" : "all"}">${rows}</ol>` : "") + sources(data, links);
}

function percent(value: number, total: number) {
  return total > 0 ? Math.min(100, Math.max(0, value / total * 100)) : 0;
}
function timingView(data: TaskReport, links: DiagramLink[]) {
  const { steps, timing: t } = data.trace!;
  const elapsed = t.elapsedMs;
  const groups = [
    { key: "model", name: "模型响应", value: t.modelMs },
    { key: "tool", name: "工具执行", value: t.toolMs },
    { key: "wait", name: "等待确认", value: t.waitingMs },
    { key: "other", name: "未归因", value: t.otherMs },
  ].filter(g => g.value !== undefined);
  const fallback = t.executionMs === undefined ? "" : `<p class="scope-line"><b>记录执行时间</b>${ms(t.executionMs)}</p>`;
  const breakdown = elapsed === undefined ? fallback : `<section class="timing-top">
    <div class="time-lead"><div>总历时 <strong>${ms(elapsed)}</strong></div>
    <small>${[t.queueMs !== undefined && "开始前排队 " + ms(t.queueMs), t.executionMs !== undefined && "记录执行 " + ms(t.executionMs),
      t.sourceMs !== undefined && "数据源占用 " + ms(t.sourceMs)].filter(Boolean).join("　")}</small></div>
    <div class="stack">${groups.map(g => `<i class="${g.key}" style="width:${percent(g.value!, elapsed)}%"></i>`).join("")}</div>
    <dl class="parts">${groups.map(g => `<div><dt><i class="${g.key}"></i>${g.name}</dt><dd>${ms(g.value)} <small>${+percent(g.value!, elapsed).toFixed(1)}%</small></dd></div>`).join("")}</dl>
    ${hint("总历时从开始执行算起。并行区间合并计算，等待确认优先。数据源请求可能嵌套在工具内，单独列出，不再相加。")}
    ${hint(t.modelMs === undefined ? "这轮记录没有完整的模型响应边界，无法区分模型用时和其他开销。" : "模型响应从每轮开始计至模型返回消息，含网络等开销。未归因包括调度和缺少边界的区间。")}</section>`;
  const timed = steps.flatMap(s => {
    const model = s.kind === "turn";
    if (model ? s.responseMs === undefined : !["tool", "source", "clarification", "compaction"].includes(s.kind)) return [];
    const end = model ? s.startMs! + s.responseMs! : s.endMs;
    return [{ s, name: model ? s.title + " · 模型响应" : s.purpose || s.title,
      key: model ? "model" : s.kind === "clarification" ? "wait" : s.kind,
      end, duration: model ? s.responseMs : s.durationMs }];
  });
  const longest = timed.filter(item => item.s.kind === "tool" && item.duration !== undefined).sort((a,b) => b.duration! - a.duration!)[0];
  const rows: string[] = [], requests: string[] = [];
  for (const { s, name, key, end, duration } of timed) {
    const a = s.startMs;
    const positioned = a !== undefined && end !== undefined && elapsed !== undefined && end <= elapsed;
    const width = positioned ? percent(end - a, elapsed) : 0;
    const bar = positioned ? `<i class="${key}" style="left:${Math.min(99.6, percent(a, elapsed))}%;width:${width}%"></i>` : "";
    const detail = [s.tool && "工具：" + s.tool, "状态：" + states[s.status], s.code, s.outcome,
      s.reportedMs !== undefined && `记录耗时：${s.reportedMs} ms`,
      positioned ? `区间 +${a} 至 +${end} ms` : "缺少有效区间"].filter(Boolean).join(" · ");
    const target = s.kind === "source" && !issue(s) ? requests : rows;
    target.push(`<details class="span" data-status="${s.status}"><summary><span>${esc(name)}${issue(s) ? `<em>${states[s.status]}</em>` : ""}</span>
      <span class="rail">${bar}</span><b>${ms(duration)}</b></summary>${hint(detail)}</details>`);
  }
  const detail = requests.length ? `<details class="record"><summary>已完成的数据源请求 · ${requests.length} 次</summary>${requests.join("")}</details>` : "";
  return breakdown + (longest ? `<p class="scope-line"><b>最耗时的工具</b>${esc(longest.name)} · ${ms(longest.duration)}</p>` : "") +
    (rows.length || detail ? `<section><h2>调用时间线</h2>${hint("展开查看记录详情。条形按任务时间轴定位，右侧优先显示工具或驱动上报的耗时。")}${rows.join("")}${detail}</section>` : "") + sources(data, links);
}

function scopeView(data: TaskReport, links: DiagramLink[]) {
  if (!data.scope?.length) return hint("本轮没有可核实的指标定义、用户确认或结果字段。");
  return `<div class="scopes">${data.scope.map(s => `<section class="scope ${s.pending ? "pending" : ""}">
    <div class="line">${tag(s.source)}${s.pending ? "待确认" : ""}${s.resultId ? action(links.findIndex(l => l.id === s.resultId), "查看结果") : ""}</div>
    <h2>${esc(s.title)}</h2><dl>${s.rows.map(r => stat(r.label, r.value)).join("")}</dl></section>`).join("")}</div>`;
}

function briefView(data: TaskReport) {
  const brief = data.brief!, values = data.values ?? [];
  const cite = (s: string) => esc(s)
    .replace(/[+−-]?[¥$€]?\d[\d,]{0,19}(?:\.\d{1,12})? ?(?:[%‰]|[\u4e00-\u9fff]{1,5})? ?\[\d+\]/g,
      '<span class="cited-value">$&</span>')
    .replace(/\[(\d+)\]/g, (raw, n) => values[Number(n) - 1]
    ? `<a href="#value-${n}" data-link="${Number(n) - 1}" aria-label="查看依据 ${n}"><sup>${raw}</sup></a>` : raw);
  const ask = '<button class="host ask" data-ask>追问本节</button>';
  const lead = brief.lead ? `<section class="lead" data-section="核心结论"><div class="line"><h2>核心结论</h2>${ask}</div><p>${cite(brief.lead)}</p></section>` : "";
  const findings = brief.sections.map(section => `<section data-section="${esc(section.title)}">
    <div class="line"><h2>${esc(section.title)}</h2>${ask}</div><ul>${section.items.map(text => `<li>${cite(text)}</li>`).join("")}</ul></section>`).join("");
  const cells = values.map((cell, i) => `<li id="value-${i + 1}"><div>
    <strong>${esc(cell.field)}</strong><small>${esc(cell.source)} · 第 ${num(cell.row)} 行</small></div>
    <b>${esc(cell.value)}</b>${action(i, `[${i + 1}]`)}<span class="offline">[${i + 1}]</span></li>`).join("");
  const facts = cells ? `<section><h2>引用原值</h2>${hint("按原始单元格列示，显示单位和舍入方式可能与正文不同。")}<ol class="values">${cells}</ol></section>` : "";
  const context = data.scope?.filter(s => ["指标执行记录", "分析计划", "用户已答复"].includes(s.source))
    .map(s => `<details class="record"${s.source === "分析计划" ? " open" : ""}><summary>${tag(s.source)} ${esc(s.title)}${s.pending ? " · 待确认" : ""}</summary>
      <dl>${s.rows.map(r => stat(r.label, r.value)).join("")}</dl></details>`).join("");
  return lead +
    (!lead && !findings ? hint("本轮没有可摘录的文字结论。") : "") + findings + '<div id="report-figures"></div>' + facts +
    (context ? `<section class="basis"><h2>统计范围与依据</h2>${context}</section>` : "");
}

export function reportHtml(data: TaskReport, title: string, links: DiagramLink[]) {
  const heading = data.brief?.headline || data.goal || title;
  const content = data.view === "lineage" ? timeline(data, links) : data.view === "timing" ? timingView(data, links)
    : data.view === "metric" ? scopeView(data, links) : briefView(data);
  const notes = data.limitations.length ? `<aside><h2>适用范围与说明</h2><ul>${data.limitations.map(note => `<li>${esc(note)}</li>`).join("")}</ul></aside>` : "";
  return `<!doctype html><html lang="zh-CN" data-report="${data.view}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${reportCss}</style></head>
    <body><main><header><div class="eyebrow">${esc(title)} <time datetime="${esc(data.at)}">${when(data.at)}</time>${tag(data.review || statuses[data.status])}</div>
      <h1>${esc(heading)}</h1></header>${content}${notes}</main>
    <script>const date=document.querySelector("time");
    if(date.textContent) date.textContent=new Date(date.dateTime).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'});
    document.querySelectorAll('[data-mode]').forEach(function(button) {
      button.onclick=function(){document.querySelector('.timeline').dataset.filter=button.dataset.mode;
        document.querySelectorAll('[data-mode]').forEach(function(item){item.setAttribute('aria-pressed',String(item===button))})}
    });
    document.querySelectorAll('[data-jump]').forEach(function(button) {
      button.onclick=function(){
        const row=document.getElementById(button.dataset.jump);
        if(row.hidden || !row.getClientRects().length) (document.querySelector('[data-mode=key]') || document.querySelector('[data-mode=all]')).click();
        row.focus({preventScroll:true});
        row.scrollIntoView({block:'start'});
      }
    })</script></body></html>`;
}
