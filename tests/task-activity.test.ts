import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { test } from "node:test";
import { taskActivity } from "../src/agent/task-activity.js";
import type { TaskRecord } from "../src/agent/runtime.js";
import type { TaskEvent } from "../src/agent/events.js";

const task: TaskRecord = { id: "task_activity", session_id: "sess_activity", goal: "Analyze", status: "succeeded",
  created_at: "2026-11-23T00:00:00Z", started_at: "2026-11-23T00:01:00Z", finished_at: "2026-11-23T00:25:24Z",
  turns: 3, queries_used: 1, results: [], answer: "Final report" };
const ev = (type: string, data: unknown, seq = 1) => ({ type, data, seq, task_id: task.id, id: task.id + ":" + seq, at: task.started_at } as TaskEvent);

test("activity compacts deltas, counts tool calls/results/retries once, and excludes final answer and reasoning", () => {
  const events = [ev("task_started", {}), ev("message_delta", { text: "Let me " }), ev("reasoning_delta", { text: "hidden" }),
    ev("message_delta", { text: "inspect" }), ev("tool_started", { call_id: "a", tool: "query_execute" }),
    ev("tool_started", { call_id: "a", tool: "query_execute" }),
    ev("tool_finished", { call_id: "a", is_error: true, summary: "timeout" }),
    ev("tool_finished", { call_id: "a", is_error: true }), ev("retry", { attempt: 1, error: "connection" }),
    ev("message_delta", { text: "Final " }), ev("message_delta", { text: "report" }), ev("usage", {}), ev("task_finished", {})];
  const result = taskActivity(task, events);
  assert.deepEqual(result.summary, { messages: 3, tool_calls: 1, errors: 1, retries: 1, duration_ms: 1_464_000, available: true });
  assert.deepEqual(result.events.map((e) => e.type), ["message_delta", "tool_started", "tool_finished", "retry"]);
  assert.equal(result.events[0]?.data.text, "Let me inspect");
  assert.ok(!JSON.stringify(result).includes("hidden"));
  assert.equal(events[1]?.data.text, "Let me ", "compaction never mutates stored history");
});

test("same text before tools is not mistaken for the final report; missing history stays explicit", () => {
  const result = taskActivity(task, [ev("message_delta", { text: task.answer }), ev("tool_started", { call_id: "b" }), ev("tool_finished", { call_id: "b" })]);
  assert.equal(result.summary.messages, 2);
  assert.equal(result.events[0]?.data.text, task.answer);
  const empty = taskActivity({ ...task, started_at: undefined, finished_at: undefined }, []);
  assert.equal(empty.summary.available, false);
  assert.equal(empty.summary.duration_ms, undefined);
});

class Element {
  tag: string; className = ""; dataset: any = {}; children: Element[] = []; parent?: Element;
  hidden = false; open = false; text = ""; isConnected = true; listeners: Record<string, Function> = {};
  onclick?: Function;
  constructor(tag: string) { this.tag = tag; }
  append(...nodes: Element[]) { for (const n of nodes) { n.remove(); n.parent = this; this.children.push(n); } }
  appendChild(node: Element) { this.append(node); return node; }
  insertBefore(node: Element, ref?: Element) { node.remove(); node.parent = this; const index = ref ? this.children.indexOf(ref) : -1; if (index < 0) this.children.push(node); else this.children.splice(index, 0, node); return node; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((n) => n !== this); this.parent = undefined; }
  classList = { add() {}, remove() {} };
  get childNodes() { return this.children; }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(text: string) { this.text = text; this.children = []; }
  replaceChildren(...nodes: Element[]) { this.text = ""; this.children = []; this.append(...nodes); }
  addEventListener(name: string, callback: Function) { this.listeners[name] = callback; }
  setAttribute() {}
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selectors: string): Element[] {
    const tags = selectors.split(",").map(tag => tag.trim());
    return this.children.flatMap(child => [...(tags.includes(child.tag) ? [child] : []), ...child.querySelectorAll(selectors)]);
  }
}
async function harness() {
  const source = await readFile(new URL("../web/task-activity.js", import.meta.url), "utf8");
  const context = createContext({ document: { createElement: (tag: string) => new Element(tag) } });
  runInContext(source.replace(/export function/g, "function"), context);
  const host = new Element("div"); context.host = host;
  return { context, host, create(options: any) { context.options = options; return runInContext("createTaskActivity(host, options)", context); } };
}

test("running disclosure starts and finishes collapsed and keeps error/retry counts", async () => {
  const { create } = await harness();
  const panel = create({ task: { id: task.id, started_at: task.started_at }, now: () => Date.parse(task.finished_at!) });
  assert.equal(panel.root.open, false);
  panel.body.append(new Element("div"));
  for (const e of [ev("message_delta", { text: "working" }), ev("message_delta", { text: "…" }),
    ev("tool_started", { call_id: "a" }), ev("tool_started", { call_id: "a" }),
    ev("tool_finished", { call_id: "a", is_error: true }), ev("retry", { attempt: 1 }),
    ev("message_delta", { text: "report" })]) panel.observe(e);
  panel.finish({ status: "succeeded", duration_ms: 1_464_000 }, { answerOutside: true });
  assert.equal(panel.root.open, false);
  assert.match(panel.root.textContent, /3 条消息 · 1 次工具调用 · 耗时 24m 24s/);
  assert.match(panel.root.textContent, /1 次工具错误 · 1 次重试/);
  panel.finish({ status: "succeeded" }, { answerOutside: true });
  assert.match(panel.root.textContent, /3 条消息/, "polling repair never subtracts twice");
});

test("historical process loads only on expand, reuses DOM, and allows retry after load failure", async () => {
  const { create } = await harness();
  let requests = 0, renders = 0;
  const panel = create({ task: { ...task, activity: { messages: 4, tool_calls: 3 } },
    load: async () => { requests++; if (requests === 1) throw Error("offline"); return { events: [ev("retry", {})], summary: { messages: 5, tool_calls: 3 } }; },
    onEvents: (_events: unknown[], host: Element) => { renders++; host.append(new Element("pre")); },
  });
  assert.equal(panel.root.open, false); assert.equal(requests, 0);
  panel.root.open = true;
  panel.root.listeners.toggle(); await new Promise((r) => setTimeout(r, 0));
  assert.match(panel.body.textContent, /加载失败/);
  panel.body.children[0]!.onclick!(); await new Promise((r) => setTimeout(r, 0));
  assert.equal(requests, 2); assert.equal(renders, 1);
  panel.root.listeners.toggle(); await new Promise((r) => setTimeout(r, 0));
  assert.equal(requests, 2);
  assert.match(panel.root.textContent, /5 条消息 · 3 次工具调用/);
});


for (const status of ["succeeded", "failed", "cancelled", "incomplete"]) {
  test("terminal " + status + " keeps final answer and task error outside one process fold", async () => {
    const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)![1]!;
    const answer = "Final report";
    const host = new Element("div"), processBody = new Element("div"), text = new Element("div");
    const fold = new Element("details"); fold.append(processBody); host.append(fold); processBody.append(text);
    let closed = false, copied = "", jumpLabel = "";
    const elements: Record<string, any> = {};
    const state = { assistantEl: host, activity: { root: fold, observe() {}, finish() { closed = true; } }, taskId: "task_live",
      trailingText: true, lastSegmentText: answer, lastTextNode: text, sessionReady: true, clarificationCards: new Map() };
    const context = createContext({ state, document: { createElement: (tag: string) => new Element(tag) },
      $: (id: string) => elements[id] ??= { textContent: "", dataset: {}, click() {} },
      workbench: { refreshContext: async () => {}, updateUsage() {} },
      latestTurn: { finish(label: string) { jumpLabel = label; } },
      composer: { setSource(_body: Element, source: string) { copied = source; }, update() {} },
      // Terminal handling of an interactive view: a confirmed surface is fetched, a withdrawn one is cleared.
      showPresentation: async (target: Element, finished: { surface_id?: string }) => { target.append(new Element("d4-analysis")); target.dataset.surface = finished.surface_id; },
      clearPresentation: (target: Element) => { target.querySelectorAll("d4-analysis").forEach(node => node.remove()); },
      sqlEvidenceAction: () => undefined, taskErrorNote: (error: { code: string; message: string }) => { const note = new Element("div"); note.className = "task-error"; note.append(new Element("div"), new Element("p")); note.children[0]!.textContent = "分析没有顺利完成"; const details = new Element("details"); details.append(new Element("summary"), new Element("div")); note.append(details); note.dataset.code = error.code; return note; },
      ensureAssistant() {}, closeSegment() {}, isNearBottom: () => false, renderMarkdown: (s: string) => s,
      splitAnswerEvidence: (text: string) => ({ copy: text }), renderAnswerView() {},
      renderAnswer(node: Element, source: string) { node.className = "text final"; node.textContent = source; }, attachResultEvidence() {}, openResult() {},
      diagrams: { attachTask() {} },
      statusNote: (s: string) => { const note = new Element("div"); note.textContent = s; return note; },
      draftCanvas() {},
      renderArtifactInto() {},
      renderBusinessReport() {},
    });
    const charts = await readFile(new URL("../web/charts.js", import.meta.url), "utf8");
    runInContext(charts.replaceAll("export function", "function"), context);
    runInContext(script.slice(script.indexOf("function showAnswer("), script.indexOf("/** Agent-level status")), context);
    runInContext(script.slice(script.indexOf("function taskErrorNote("), script.indexOf("function isNearBottom(")), context);
    context.event = { task_id: "task_live", type: "answer_ready", data: { answer } };
    runInContext("handleEvent(event)", context);
    assert.equal(host.childNodes.filter(n => n.className === "text final").length, 1);
    context.event = { task_id: "task_live", type: "task_finished", data: { status, answer, error: status === "succeeded" ? null : { code: "TASK_" + status.toUpperCase(), message: "fixture" } } };
    runInContext("handleEvent(event)", context);
    assert.equal(text.parent, undefined, "the trailing process copy is removed when the answer is promoted");
    assert.equal(host.children[0]?.className, "text final", "the answer precedes technical history");
    assert.equal(processBody.childNodes.length, 0);
    assert.equal(host.childNodes.filter((n) => n.className === "text final").length, 1);
    assert.equal(closed, true); assert.equal(state.taskId, null); assert.equal(copied, answer);
    assert.match(jumpLabel, status === "succeeded" ? /查看最新回答/ : /查看原因/);
    if (status !== "succeeded") {
      const error = host.children.find(node => node.className === "task-error");
      assert.match(error?.children[0]?.textContent ?? "", /分析没有顺利完成/);
      const details = error?.children.find(node => node.tag === "details");
      assert.equal(details?.open, false);
      assert.match(details?.textContent ?? "", /TASK_/);
    }
    const childCount = host.children.length;
    runInContext("handleEvent(event)", context);
    assert.equal(host.children.length, childCount, "late terminal replay never duplicates answer or error");
  });
}

for (const kind of ["follow_up", "intent_confirmation"]) for (const freeText of [false, true]) test(`${kind} card submits ${freeText ? "Other corrections" : "the selected answer"} once and leaves the answer area`, async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const composerSource = await readFile(new URL("../web/chat-composer.js", import.meta.url), "utf8");
  const host = new Element("div");
  const question = { id: "question-fixture", kind, question: "<strong>按哪一天统计？</strong>", impact: "影响统计范围。", options: [
    { id: "paid", label: "按支付时间" }, { id: "created", label: "按下单时间" },
  ] };
  const requests: unknown[] = [];
  const failFirst = freeText && kind === "follow_up";
  const state = { sessionId: "sess_live", sessionReady: true, taskId: "task_live", pendingQuestion: null, clarificationInput: null, clarificationCards: new Map(), assistantEl: host };
  let focused = false;
  const elements: Record<string, any> = {};
  const $ = (id: string) => elements[id] ??= {
    dataset: {}, style: {}, value: "", scrollHeight: 32, classList: { toggle() {} },
    addEventListener() {}, querySelectorAll() { return []; }, setAttribute() {}, focus() { focused = true; },
  };
  const diagrams: unknown[] = [];
  const context = createContext({ state, question, pendingSessionId: null, submittingTask: false,
    diagrams: { generate: (request: unknown) => diagrams.push(request) },
    document: { getElementById: $, createElement: (tag: string) => new Element(tag), addEventListener() {} }, $,
    isNearBottom: () => false, ensureAssistant() {}, closeSegment() {},
    api: async (path: string, options: unknown) => {
      requests.push({ path, options });
      if (failFirst && requests.length === 1) throw new Error("发送失败，请重试");
      return { task: { clarifications: [{ ...question, answer: { text: "按支付时间" } }] } };
    },
  });
  runInContext(composerSource.replace(/export (?=(?:async )?function)/g, "") +
    '\nconst composer = initChatComposer({ api, state, context: { update() {} } }); composer.sessionChanged(); $("goal").value = "保留原草稿";', context);
  runInContext(html.slice(html.indexOf('$("btnSend").onclick'), html.indexOf("function streamTask(")) +
    html.slice(html.indexOf("function clarificationCard("), html.indexOf("function handleEvent(")), context);
  runInContext('showClarification(question, "task_live"); showClarification(question, "task_live")', context);
  assert.equal(host.children.length, 1, "SSE replay cannot duplicate a restored card");
  assert.match(host.textContent, /<strong>/, "a model-authored question is rendered as text");
  const explanation = host.querySelector("details")!;
  assert.equal(explanation.open, false);
  assert.equal(explanation.querySelector("summary")!.textContent, "为什么要确认");
  assert.ok(explanation.textContent.includes(question.impact));
  assert.equal(host.querySelector("h3")!.textContent, question.question);
  assert.equal(elements.taskPill.textContent, "等待回答");
  assert.ok(host.textContent.includes(kind === "intent_confirmation" ? "需求确认" : "需要你确认"));
  assert.ok(!host.textContent.includes("确认并开始分析"));
  const buttons = host.querySelectorAll("button");
  const metric = buttons.find(button => button.textContent === "查看指标口径");
  assert.ok(metric);
  metric.onclick!();
  assert.equal(diagrams.length, 1);
  assert.equal(requests.length, 0);
  const choices = buttons.filter(button => button.className === "clarification-choice");
  assert.deepEqual(choices.map(button => button.textContent), ["按支付时间", "按下单时间", "其他／补充"]);
  assert.ok(choices.every(button => button.className === "clarification-choice"));
  assert.ok(choices.every(button => button.dataset.selected === undefined), "no answer is preselected");
  const controls = choices[0]!.parent!;
  let focusedIndex = -1;
  choices.forEach((choice, index) => Object.assign(choice, { focus: () => { focusedIndex = index; } }));
  for (const [key, from, to] of [["ArrowDown", 0, 1], ["End", 1, 2], ["ArrowUp", 2, 1], ["Home", 1, 0]] as const) {
    controls.listeners.keydown!({ key, target: choices[from], preventDefault() {} });
    assert.equal(focusedIndex, to);
  }
  assert.equal(requests.length, 0, "moving focus never answers the question");
  const other = choices.at(-1)!;
  assert.equal(other.dataset.entry, "other");
  assert.equal(host.querySelectorAll("textarea").length, 0, "free text uses the main composer");
  if (freeText) {
    other.onclick!();
    assert.equal(other.dataset.selected, "true");
    assert.equal(focused, true);
    assert.equal(requests.length, 0, "opening the composer must not answer the question");
    assert.equal(state.pendingQuestion, question.id);
    assert.equal(elements.goal.value, "", "new reply does not accidentally submit the old draft");
    assert.equal(elements.btnSend.hidden, false);
    assert.equal(elements.btnSend.disabled, true);
    await elements.btnSend.onclick(); // blank input is not an answer
    assert.equal(requests.length, 0);
    elements.goal.value = "  请按支付时间  ";
    runInContext("composer.update()", context);
    assert.equal(elements.btnSend.disabled, false);
    const sent = elements.btnSend.onclick();
    assert.equal(elements.btnSend.disabled, true, "in-flight clarification cannot be resubmitted");
    await Promise.all([sent, elements.btnSend.onclick()]);
    if (failFirst) {
      assert.equal(requests.length, 1);
      assert.equal(state.pendingQuestion, question.id);
      assert.equal(elements.goal.value, "  请按支付时间  ");
      assert.equal(elements.btnSend.disabled, false);
      assert.equal(other.dataset.selected, "true", "a retry keeps the free-text choice highlighted");
      assert.match(host.textContent, /发送失败，请重试/);
      await elements.btnSend.onclick();
    }
  } else {
    const choice = choices[0]!;
    choice.onclick!(); choice.onclick!();
    assert.equal(choice.dataset.selected, "true");
    assert.equal(other.dataset.selected, undefined);
  }
  await new Promise(resolve => setImmediate(resolve));
  const request = { path: "/v1/tasks/task_live/answer", options: {
    method: "POST", body: { question_id: question.id, ...(freeText ? { text: "请按支付时间" } : { option_id: "paid" }) },
  } };
  assert.equal(JSON.stringify(requests), JSON.stringify(failFirst ? [request, request] : [request]));
  assert.equal(host.children.length, 0, "a confirmed choice is never a conclusion");
  runInContext('showClarification(question, "task_live")', context);
  assert.equal(host.children.length, 0, "a late replay cannot re-open a completed question");
  assert.deepEqual(host.querySelectorAll("button"), []);
  assert.equal(state.pendingQuestion, null);
  assert.equal(elements.goal.value, "保留原草稿");
  assert.equal(elements.btnSend.hidden, true, "the existing task resumes instead of starting a new task");
});

test("ASK preserves long options, units and text-only replies and starts tall prompts at the question", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const host = new Element("div"), elements: Record<string, any> = {};
  const state = { taskId: "task", assistantEl: host, clarificationCards: new Map(), pendingQuestion: null, clarificationInput: null };
  const options = [
    { id: "daily", label: "按每日收入统计（按交易发生日汇总，剔除退款）" },
    { id: "hourly", label: "按小时汇总（元）" },
    { id: "custom", label: "按下单日期汇总\n包含跨月付款的订单" },
  ];
  const messages = elements.messages = { clientHeight: 225, scrollHeight: 900, scrollTop: 300, getBoundingClientRect: () => ({ top: 100 }) };
  const $ = (id: string) => elements[id] ??= { dataset: {}, focus() {} };
  const context = createContext({ state, $, options, pendingSessionId: null,
    document: { createElement: (tag: string) => Object.assign(new Element(tag), {
      offsetHeight: 500, getBoundingClientRect: () => ({ top: 240 }),
    }) },
    composer: { update() {} }, ensureAssistant() {}, closeSegment() {}, isNearBottom: () => true,
  });
  runInContext(html.slice(html.indexOf("function clarificationCard("), html.indexOf("function handleEvent(")), context);
  runInContext('showClarification({ id: "q", question: "统计方式？", impact: "统计方式？", options }, "task")', context);
  assert.equal(messages.scrollTop, 432);
  assert.equal(host.querySelector("details"), null, "identical supporting text is not repeated");
  const buttons = host.querySelectorAll("button").filter(button => button.className === "clarification-choice");
  assert.deepEqual(buttons.slice(0, 3).map(button => button.textContent), options.map(option => option.label));
  assert.equal(buttons[0]!.querySelectorAll("span")[1]!.className, "ask-detail");
  assert.equal(buttons[1]!.querySelectorAll("span").length, 1);
  runInContext('handleClarificationAnswer({ question_id: "q" }, "task"); showClarification({ id: "new", question: "请填写日期" }, "task")', context);
  assert.deepEqual(host.querySelectorAll("button").map(b => b.textContent), ["输入回答"]);
  host.querySelector("button")!.onclick!();
  assert.equal(state.clarificationInput, "new");
});

test("visualization confirmations use their own prompt and never duplicate it on reconnect", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const host = new Element("div"), elements: Record<string, any> = {};
  const state = { taskId: "task", assistantEl: host, clarificationCards: new Map(), pendingQuestion: null };
  const question = { id: "q", visualization: {} };
  let created = 0, closed = 0;
  const context = createContext({ state, question, $: (id: string) => elements[id] ??= { dataset: {} },
    composer: { update() {} }, ensureAssistant() {}, closeSegment() {}, isNearBottom: () => false,
    confirmVisualPlan(target: Element, payload: unknown, id: string) {
      assert.equal(target, host); assert.equal(payload, question); assert.equal(id, "task");
      created++;
      return { finish: () => { closed++; } };
    },
  });
  runInContext(html.slice(html.indexOf("function showClarification("), html.indexOf("function calculationDownload(")), context);
  runInContext('showClarification(question, "task"); showClarification(question, "task")', context);
  assert.equal(created, 1);
  assert.equal(state.pendingQuestion, question.id);
  assert.equal(elements.taskActivity.textContent, "请确认可视化口径和图表");
  runInContext('handleClarificationAnswer({ question_id: "q" }, "task"); showClarification(question, "task")', context);
  assert.equal(closed, 1);
  assert.equal(created, 1);
  assert.equal(state.pendingQuestion, null);
});

test("duration formatting does not invent elapsed time; plain answers hide an empty process", async () => {
  const { context, create } = await harness();
  for (const [ms, text] of [[undefined, "—"], [0, "0s"], [60001, "1m 0s"], [3661000, "1h 1m 1s"]] as const) {
    context.ms = ms; assert.equal(runInContext("formatActivityDuration(ms)", context), text);
  }
  const panel = create({ task: { id: "task_plain" } });
  panel.observe(ev("message_delta", { text: "plain" }));
  panel.finish({ status: "succeeded" }, { answerOutside: true });
  assert.equal(panel.root.hidden, true);
});
