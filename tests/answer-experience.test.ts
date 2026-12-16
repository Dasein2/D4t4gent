import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { splitAnswerEvidence } from "../web/answer-evidence.js";
import { parseAnswerView, scenarioEstimate } from "../web/answer-views.js";

class Element {
  className = ""; text = ""; innerHTML = ""; hidden = false; disabled = false; open = false;
  value = "";
  dataset: Record<string, string> = {}; attrs: Record<string, string> = {}; children: Element[] = [];
  onclick?: () => Promise<void> | void;
  oninput?: () => void;
  ontoggle?: () => Promise<void> | void;
  constructor(readonly tag: string) {}
  set textContent(value: string) { this.text = value; this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; this.text = ""; }
  setAttribute(key: string, value: string) { this.attrs[key] = value; }
  querySelector(selector: string): Element | undefined { return this.children.find(child => "." + child.className === selector) || this.children.map(child => child.querySelector(selector)).find(Boolean); }
}
const doc = { createElement: (tag: string) => new Element(tag) };
async function progressHarness(task: any = { status: "submitting" }) {
  const source = await readFile(new URL("../web/task-progress.js", import.meta.url), "utf8");
  let now = 1_000, cancellations = 0;
  const context = createContext({ document: doc, formatActivityDuration: (ms: number) => Math.floor(ms / 1000) + "s", task,
    host: new Element("div"), now: () => now, onCancel: async () => { cancellations++; } });
  runInContext(source.replace(/^import .*;\r?\n/m, "").replace(/export function/g, "function"), context);
  const card = runInContext("createTaskProgress(host, { task, now, onCancel })", context);
  return { card, advance(ms: number) { now += ms; card.tick(); }, cancellations: () => cancellations,
    event(type: string, data = {}, seq?: number) { card.observe({ type, data, seq, at: new Date(now).toISOString() }); } };
}

test("status card is immediate, uses real stages, freezes user wait and resumes cumulative execution time", async () => {
  const h = await progressHarness();
  assert.match(h.card.root.textContent, /正在提交/);
  h.card.bind({ id: "task_1", status: "queued" });
  h.event("task_started", { execution_ms: 0 }, 1); h.advance(2_000);
  h.event("tool_started", { call_id: "a", tool: "query_execute" }, 2);
  assert.match(h.card.root.textContent, /正在查询数据/); assert.doesNotMatch(h.card.root.textContent, /query_execute|%/);
  h.advance(16_000); assert.match(h.card.root.textContent, /查询仍在执行/);
  h.event("tool_finished", { call_id: "a" }, 3); assert.match(h.card.root.textContent, /正在核对/);
  h.event("question_asked", { execution_ms: 18_000 }, 4);
  assert.equal(h.card.root.dataset.state, "waiting");
  h.advance(90_000); assert.match(h.card.root.textContent, /18s.*已暂停计时/);
  h.event("question_answered", {}, 5); h.advance(4_000);
  h.event("task_started", { resumed: true, execution_ms: 18_000 }, 6); h.advance(3_000);
  assert.match(h.card.root.textContent, /21s/);
  h.event("task_finished", { status: "succeeded", execution_ms: 21_000 }, 7);
  h.advance(50_000); assert.match(h.card.root.textContent, /21s/);
  assert.equal(h.card.root.dataset.state, "succeeded");
  assert.equal(h.card.root.querySelector(".task-progress-title")?.attrs["aria-live"], "polite");
});

test("a rejected submission keeps its message and stops the clock across timer ticks", async () => {
  const h = await progressHarness();
  h.advance(1_000); h.card.failSubmission(); h.advance(30_000);
  assert.equal(h.card.root.dataset.state, "submission_failed");
  assert.match(h.card.root.textContent, /任务未提交成功.*1s.*原问题已保留/);
});

test("network recovery preserves waiting state, cancellation is explicit and terminal state wins", async () => {
  const h = await progressHarness({ status: "running" });
  h.event("question_asked", { execution_ms: 2_000 }, 1);
  h.card.connection("reconnecting"); assert.match(h.card.root.textContent, /连接中断不代表分析失败/);
  h.card.connection("connected"); assert.equal(h.card.root.dataset.state, "waiting");
  h.card.connection("unavailable"); assert.equal(h.card.root.dataset.state, "unavailable");
  assert.equal(h.card.root.children[0].children.at(-1).hidden, false);
  h.card.connection("connected");
  const cancel = h.card.root.children[0].children[3];
  await cancel.onclick(); await cancel.onclick(); assert.equal(h.cancellations(), 1);
  assert.equal(h.card.root.dataset.state, "cancelling");
  h.event("task_finished", { status: "cancelled", duration_ms: 2_000 }, 2);
  h.card.connection("reconnecting"); assert.equal(h.card.root.dataset.state, "cancelled");
});

test("replayed events are idempotent and polling repairs an unanswered question without counting wait", async () => {
  const h = await progressHarness({ status: "running", execution_ms: 100 });
  h.event("task_started", { execution_ms: 0 }, 1); h.advance(1_000);
  h.event("task_started", { execution_ms: 0 }, 1); // duplicate cannot reset time
  h.advance(1_000); assert.match(h.card.root.textContent, /2s/);
  h.card.snapshot({ status: "waiting_for_user", execution_ms: 2_000 }); h.advance(20_000);
  assert.match(h.card.root.textContent, /2s.*已暂停计时/);
  h.card.snapshot({ status: "running", execution_ms: 2_000 }); h.advance(1_000);
  assert.match(h.card.root.textContent, /3s/);
});

test("SQL moves to evidence without swallowing caveats or other fenced code", () => {
  const parts = splitAnswerEvidence("共 2 单。\n```SQL\nSELECT '<script>' AS value;\n```\n注意：缺少一天。\n~~~python\nprint(2)\n~~~");
  assert.match(parts.answer, /共 2 单[\s\S]*缺少一天[\s\S]*python/);
  assert.equal(parts.sql.length, 1); assert.match(parts.sql[0], /SELECT/);
  assert.doesNotMatch(parts.answer, /SELECT/);
  assert.equal(splitAnswerEvidence("````text\n```sql\nnot SQL\n```\n````").sql.length, 0);
  assert.equal(splitAnswerEvidence("```\nWITH x AS (SELECT 1) SELECT * FROM x;\n```").sql.length, 1);
  assert.equal(splitAnswerEvidence("```sql\nSELECT 1").sql.length, 1);
});

test("answer evidence is collapsed, source text is escaped by the renderer and result links deduplicate", async () => {
  const source = await readFile(new URL("../web/answer-evidence.js", import.meta.url), "utf8");
  const host = new Element("div"), answer = new Element("div"), opened: string[] = [];
  const context = createContext({ document: doc, host, answer, openResult: (id: string) => opened.push(id),
    renderMarkdown: (text: string) => text.replaceAll("<", "&lt;") });
  runInContext(source.replace(/export function/g, "function"), context);
  runInContext('renderAnswer(answer, "共 2 单。\\n```sql\\nSELECT \'<script>\';\\n```", { renderMarkdown, status: "incomplete" })', context);
  assert.match(answer.textContent, /未完成的分析/);
  const details = answer.querySelector(".answer-sql")!;
  assert.equal(details.open, false); assert.match(details.children[1]!.innerHTML, /&lt;script>/);
  runInContext('attachResultEvidence(host, ["res_a", "res_a", "res_b"], openResult); attachResultEvidence(host, ["res_a"], openResult)', context);
  assert.equal(host.children.length, 1); assert.equal(host.children[0]!.open, false);
  assert.match(host.textContent, /2 份结果/); host.querySelector(".evidence-action")!.onclick!();
  assert.deepEqual(opened, ["res_a"]);
});

test("attachment evidence retains the data action and only offers SQL saving for queried results", async () => {
  const host = new Element("div");
  const context = createContext({ document: doc, host });
  const source = await readFile(new URL("../web/answer-evidence.js", import.meta.url), "utf8");
  runInContext(source.replace(/export function/g, "function"), context);
  runInContext('attachResultEvidence(host, ["uploaded", "queried"], () => {}, { attachments: [{results:["uploaded"]}], saveResult() {} })', context);
  const [uploaded, queried] = host.querySelector(".evidence-results")!.children;
  assert.match(uploaded!.textContent, /查看数据/);
  assert.doesNotMatch(uploaded!.textContent, /保存到 SQL 库/);
  assert.match(queried!.textContent, /保存到 SQL 库/);
});

test("glossary evidence renders snapshots as text and saves exact fenced SQL", async () => {
  const host = new Element("div"), saved: string[] = [];
  const context = createContext({ document: doc, host, saved });
  const source = await readFile(new URL("../web/answer-evidence.js", import.meta.url), "utf8");
  runInContext(source.replace(/export function/g, "function"), context);
  runInContext(`renderAnswer(host, "~~~sql\\nSELECT '<x>';\\n~~~", { renderMarkdown: () => "", saveSql: sql => saved.push(sql) });
    attachResultEvidence(host, [], () => {}, { glossaryHits: [{ matched: "近期", definition: "<业务释义>" }] });`, context);
  host.querySelector(".answer-sql")!.children.at(-1)!.onclick!();
  assert.deepEqual(saved, ["SELECT '<x>';"]);
  const hit = host.querySelector(".glossary-hit")!;
  assert.match(hit.textContent, /命中术语：近期 → <业务释义>/);
  assert.equal(hit.innerHTML, "");
});

test("analysis prompt requires proportional work, stop rules and keeps correctness checks", async () => {
  const source = await readFile(new URL("../src/agent/prompts.ts", import.meta.url), "utf8");
  for (const text of ["Stop using tools once", "JOIN cardinality", "Single value:", "Why-question:", "SQL and tool traces", "no quota of questions", "Do not paste SQL", "full report is appropriate only when requested"]) assert.ok(source.includes(text), text);
});

const baseRef = "res_abcdefgh#row=0&col=0";
const scaleRef = "res_abcdefgh#row=0&col=1";
const citedAnswer = "基准值为 200（" + baseRef + "），收入为 1000（" + scaleRef + "）。";
const sensitivityView = { type: "scenario", mode: "points", base: baseRef, scale: scaleRef, initial: 2 };

test("answer views require cited cells and fall back to the prose for malformed or unfinished blocks", () => {
  const fence = "~~~d4t4-view\n" + JSON.stringify(sensitivityView) + "\n~~~";
  const { answer, view } = splitAnswerEvidence(citedAnswer + "\n\n" + fence);
  assert.equal(answer, citedAnswer);
  assert.deepEqual(parseAnswerView(view!, answer), sensitivityView);
  assert.equal(splitAnswerEvidence(citedAnswer + "\n" + fence.slice(0, -3)).view, undefined);
  assert.equal(splitAnswerEvidence(citedAnswer + "\n" + fence + "\n" + fence).view, undefined);
  assert.equal(parseAnswerView(view!, baseRef), undefined);
  assert.equal(parseAnswerView(JSON.stringify({ ...sensitivityView, html: "<script>" }), citedAnswer), undefined);
  const relative = { type: "scenario", mode: "relative", base: baseRef };
  assert.deepEqual(parseAnswerView(JSON.stringify({ ...relative, scale: baseRef }), citedAnswer), relative);
  assert.equal(parseAnswerView(JSON.stringify({ ...relative, scale: scaleRef }), citedAnswer), undefined);
  assert.deepEqual(parseAnswerView(JSON.stringify({ type: "table", source: scaleRef }), baseRef),
    { type: "table", source: "res_abcdefgh" });
  assert.equal(parseAnswerView(JSON.stringify({ type: "table", source: "res_12345678" }), baseRef), undefined);
  assert.equal(scenarioEstimate(200, 1000, 2), 220);
  assert.equal(scenarioEstimate(200, 200, -10), 180);
});

test("filtering and scenario input reuse saved results without another API request", async () => {
  const source = await readFile(new URL("../web/answer-views.js", import.meta.url), "utf8");
  const calls: string[] = [], opened: string[] = [];
  const context = createContext({
    document: doc,
    raw: JSON.stringify(sensitivityView),
    prose: citedAnswer,
    openRef: (ref: string) => opened.push(ref),
    cell: String,
    api: async (path: string) => {
      calls.push(path);
      if (path.startsWith("/v1/results/")) return {
        columns: [{ name: "地区" }, { name: "金额" }], rows: [["华东", 200], ["华南", 99]], rowCount: 600, nextOffset: 100, truncated: "none",
      };
      return { value: path.endsWith(encodeURIComponent(baseRef)) ? "200" : "1000" };
    },
  });
  runInContext(source.replace(/export function/g, "function"), context);
  runInContext("this.mount = createAnswerViews({ api, openRef, cell });", context);
  const scenario: Element = context.mount(context.raw, citedAnswer);
  scenario.open = true;
  await scenario.ontoggle!();
  const [sources, , , slider, output] = scenario.children[1]!.children;
  assert.match(output!.textContent, /220/);
  slider!.value = "-3";
  slider!.oninput!();
  assert.match(output!.textContent, /170/);
  sources!.children[1]!.onclick!();
  assert.deepEqual(opened, [scaleRef]);
  assert.equal(calls.length, 2);

  const table: Element = context.mount(JSON.stringify({ type: "table", source: baseRef }), citedAnswer);
  const duplicate = { hidden: false, querySelectorAll: () => [
    { cells: [{ textContent: "华东" }, { textContent: "200" }] },
    { cells: [{ textContent: "华南" }, { textContent: "99" }] },
  ] };
  Object.assign(table, { parentElement: { querySelectorAll: () => [duplicate] } });
  table.open = true;
  await table.ontoggle!();
  assert.equal(duplicate.hidden, true);
  const [scope, filter, tools, count, rows] = table.children[1]!.children;
  assert.match(scope!.textContent, /仅作用于已加载行/);
  assert.doesNotMatch(scope!.textContent, /源结果已截断/);
  assert.equal(tools!.children[1]!.dataset.tableZoom, "筛选分析结果");
  filter!.value = "华南";
  filter!.oninput!();
  assert.match(count!.textContent, /显示 1 行/);
  assert.match(rows!.textContent, /华南99/);
  assert.doesNotMatch(rows!.textContent, /华东/);
  assert.equal(calls.length, 3);
  table.open = false;
  await table.ontoggle!();
  assert.equal(duplicate.hidden, false);

  const extra: Element = context.mount(JSON.stringify({ type: "table", source: baseRef }), citedAnswer);
  const folded = { hidden: false };
  let toggle!: () => void;
  const more = { open: true, addEventListener(_event: string, listener: () => void) { toggle = listener; } };
  const turn = { querySelectorAll: () => [{ ...duplicate, closest: () => folded }] };
  Object.assign(extra, { closest: (selector: string) => selector === ".answer-more" ? more : turn });
  extra.open = true;
  await extra.ontoggle!();
  assert.ok(folded.hidden, "the whole identical prose table, including its summary, hides while filtering");
  more.open = false;
  toggle();
  assert.equal(folded.hidden, false, "closing other views restores the original table");
  more.open = true;
  toggle();
  assert.ok(folded.hidden);
  assert.equal(calls.length, 4, "reopening the parent reuses the table");
});

test("the answer's opening paragraph is marked as the conclusion", async () => {
  const source = await readFile(new URL("../web/answer-evidence.js", import.meta.url), "utf8");
  assert.match(source, /const lead = prose\.querySelector\("p"\)/);
  assert.match(source, /lead\.classList\.add\("answer-lead"\)/);
});

test("streamed and saved answer prose share regular weight, with emphasis reserved for inline content", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
  assert.match(css, /:is\(\.answer-prose, \.task-process-body > \.text\) > :is\(p, ul, ol\)\s*\{[^}]*font:\s*400\b/);
  assert.doesNotMatch(css, /\.answer-lead\s*\{[^}]*font(?:-weight)?:\s*(?:bold|[5-9]00)/);
  assert.match(css, /:is\(strong, \.cited-value\)\s*\{[^}]*font-weight:\s*550/);
});
