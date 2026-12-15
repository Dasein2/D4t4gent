import { replaceAnswerValueRefs } from "../agent/analysis-workflow.js";
import type { TaskRecord } from "../agent/runtime.js";

export interface TaskBrief {
  headline: string;
  lead: string;
  sections: Array<{ title: string; items: string[] }>;
  limits: string[];
  shortened: boolean;
}

const missing = "〔依据不可用〕";
const citation = /\[\d+\]/;
const headingKind = (title: string) => {
  if (/^(?:核心|主要|关键|一句话|总体|整体)?(?:结论|发现|要点|概览|摘要|小结|总结|结果)$/.test(title)) return "主要发现";
  if (/^(?:适用范围与|分析|证据|数据|结论)?(?:限制|局限性?|注意|注意事项|不确定性)$/.test(title)) return "结论限制";
  if (/^(?:风险|主要风险|风险点|风险提示|需关注|值得关注)$/.test(title)) return "风险提示";
  if (/^(?:建议|行动|下一步|后续建议|改进建议|行动建议|建议与下一步)$/.test(title)) return "行动建议";
  if (/^(?:变化|差异|对比|比较|对比与变化)$/.test(title)) return "对比与变化";
  if (/^(?:分析口径|口径说明|统计口径|口径|使用范围|统计范围|数据范围|分析方法)$/.test(title)) return "分析口径";
  return undefined;
};

// Numbers, units and qualifiers stay where the answer put them. Only exact, resolved
// references can create numbered citations. Plain [1] from the author is not a link.
function plainText(source: string, refs: string[]) {
  // Protect chart keys such as #cell[region=east] before removing Markdown links.
  return replaceAnswerValueRefs(source.replaceAll("\0", ""), ref => `\0${refs.indexOf(ref) + 1}\0`)
    .replace(/\b(?:res|art)_[a-z0-9]{8,40}\b(?:#(?:row=\d+(?:&col=\d+)?|cell\[[^\]\s]*\]))?/g, missing)
    .replace(/!?\[([^\[\]\n]+)\]\([^()\n]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[(\d+)\]/g, "［$1］")
    .replace(/[（(\[]\s*(?:(?:数据)?(?:证据|依据|引用|来源)\s*[:：]?\s*)?(\0\d+\0(?:[\s,，、;；]*\0\d+\0)*)\s*(?:等)?\s*[)）\]]/g, "$1")
    .replace(/\0(\d+)\0/g, (_, n) => n === "0" ? missing : `[${n}]`)
    .replace(/\s+/g, " ").trim();
}

// Track the original fence length. A shorter inner fence or missing terminator
// must never turn a query, script or interactive-view binding into a finding.
function prose(source: string) {
  let fence = "";
  const lines: string[] = [];
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim().replace(/^(?:>\s+)+/, "");
    if (fence) {
      if (line.startsWith(fence) && /^(`+|~+)$/.test(line)) fence = "";
      continue;
    }
    const open = /^(`{3,}|~{3,})/.exec(line);
    if (open) { fence = open[1]!; continue; }
    if (line && !/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) lines.push(line);
  }
  return lines;
}

const cells = (line: string) => line.replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(s => s.replace(/\\\|/g, "|").trim());
const sentenceKey = (title: string, s: string) => title + "\0" + s.replace(/[。.!！]$/, "").trim();

/** Extract rather than synthesize. An omitted item is preferable to a clipped value or a guessed explanation. */
export function projectTaskBrief(task: TaskRecord, refs: string[]): TaskBrief {
  const clean = (s: string) => plainText(s, refs);
  const headline = [task.analysis_plan?.metric, task.original_goal, task.goal]
    .map(s => clean(s ? prose(s)[0] ?? "" : "")).find(s => s.length && s.length <= 80 && !citation.test(s) && !s.includes(missing)) ?? "";
  const brief: TaskBrief = { headline, lead: "", sections: [], limits: [], shortened: false };
  if (task.status !== "succeeded" || !task.answer) return brief;
  const facts: Array<{ title: string; text: string; primary: boolean }> = [];
  const tableRows: string[] = [];
  const seen = new Set<string>();
  const add = (title: string, text: string, primary = false) => {
    const key = sentenceKey(title, text);
    if (!text || seen.has(key)) return;
    seen.add(key);
    if (title === "结论限制") {
      if (brief.limits.length < 8 && text.length <= 480) brief.limits.push(text);
      else brief.shortened = true;
    } else if (text.length <= 400) facts.push({ title, text, primary });
    else brief.shortened = true;
  };
  for (const note of task.analysis_review?.limitations ?? []) {
    const text = clean(prose(note).join(" "));
    if (text) add("结论限制", text);
  }

  const lines = prose(task.answer);
  let section = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.includes("|") && lines[i + 1]?.includes("|") && cells(lines[i + 1]!).every(cell => /^:?-+:?$/.test(cell))) {
      const headers = cells(line).map(clean);
      i++;
      while (lines[i + 1]?.includes("|")) {
        i++;
        if (tableRows.length >= 4) { brief.shortened = true; continue; }
        const row = cells(lines[i]!).map(clean);
        if (row.length !== headers.length || !row.some(Boolean)) { brief.shortened = true; continue; }
        tableRows.push(row.map((cell, j) => [headers[j], cell].filter(Boolean).join(" ")).join(" · "));
      }
      continue;
    }
    const text = clean(line.replace(/^#{1,6}\s+/, "").replace(/^(?:[-*+]\s+|\d{1,2}[.、)]\s+|[一二三四五六七八九十]+、\s*)/, ""));
    if (!text || /^\[\[(?:findings|dashboard)\]\]$/.test(text)) continue;
    const label = text.replace(/[:：]$/, "");
    const kind = headingKind(label);
    const heading = /^#{1,6}\s/.test(line) || /^\*\*[^*：:]+[:：]?\*\*[:：]?$/.test(line);
    if (label.length <= 40 && !citation.test(label) && !label.includes(missing) &&
        (heading || /[:：]$/.test(text) || kind === "主要发现" || kind === "结论限制")) {
      if (!kind && heading && !section && !facts.length && i + 1 < lines.length) {
        brief.headline = label;
      } else if (i + 1 < lines.length || kind) section = kind ?? label;
      else add("主要发现", text);
      continue;
    }
    // Split at sentence boundaries, never inside a decimal or between a value and its citation.
    for (const piece of text.split(/(?<=[。！？])\s*(?!\s*[\[〔”’）)])/)) {
      const part = piece.trim();
      const prefix = /^([^：:]{1,12})[：:]\s*(.+)$/.exec(part);
      const explicit = prefix && headingKind(prefix[1]!);
      const content = explicit ? prefix![2]! : part;
      const inferred = /^(?:建议|下一步|可考虑)/.test(content) ? "行动建议"
        : /^(?:请注意|仅限|仅覆盖|无法确定|无法证明)/.test(content) ? "结论限制"
        : /(?:同比|环比|相比|相较|较上)/.test(content) ? "对比与变化" : "主要发现";
      add(explicit ?? (!section || section === "主要发现" ? inferred : section), content, (explicit || section) === "主要发现");
    }
  }
  // A prose conclusion takes priority over a second rendering of its table.
  const isFinding = (fact: typeof facts[number]) => !["行动建议", "风险提示", "分析口径"].includes(fact.title);
  if (facts.some(isFinding)) brief.shortened ||= tableRows.length > 0;
  else for (const row of tableRows) add("表格摘录", row);
  // If the same point is repeated, prefer its cited wording. Never combine different
  // references or silently reassign a citation to another section.
  const cited = new Set(facts.filter(f => citation.test(f.text))
    .map(f => sentenceKey(f.title, f.text.replace(/\s*\[\d+\]/g, ""))));
  const distinct = facts.filter(f => !cited.has(sentenceKey(f.title, f.text)));
  const lead = distinct.find(f => isFinding(f) && f.primary) ?? distinct.find(f => isFinding(f) && citation.test(f.text)) ?? distinct.find(isFinding);
  brief.lead = lead?.text ?? "";
  const sections = new Map<string, string[]>();
  let remaining = 1400;
  for (const fact of distinct) {
    if (fact === lead) continue;
    const { title, text } = fact;
    const items = sections.get(title) ?? [];
    if (items.length >= 3 || (!items.length && sections.size >= 4) || text.length > remaining) {
      brief.shortened = true;
      continue;
    }
    remaining -= text.length;
    items.push(text);
    sections.set(title, items);
  }
  brief.sections = [...sections].map(([title, items]) => ({ title, items }));
  return brief;
}
