import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext, Script } from "node:vm";
import { test } from "node:test";

const source = await readFile(new URL("../web/chat-composer.js", import.meta.url), "utf8");
const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)![1]!;
const composer = createContext();
test("pre-connection drafts survive first open, stay scoped and never enable whitespace submission", () => {
  const nodes: Record<string, any> = {};
  const get = (id: string) => nodes[id] ??= {
    value: "", dataset: {}, style: {}, scrollHeight: 32, classList: { toggle() {} },
    addEventListener() {}, setAttribute() {}, querySelectorAll() { return []; },
  };
  const state = { sessionId: "", sessionReady: false, account: { username: "a" } };
  const vm = createContext({ state, document: { getElementById: get, addEventListener() {} } });
  runInContext(source.replace(/export (?=(?:async )?function)/g, ""), vm);
  const ui = runInContext("initChatComposer({state, context:{update(){}}})", vm);
  const open = (id: string) => {
    state.sessionId = id;
    state.sessionReady = !!id;
    ui.sessionChanged();
  };
  get("goal").value = "昨天的趋势 📈";
  open("first");
  assert.equal(get("goal").value, "昨天的趋势 📈");
  assert.equal(get("btnSend").disabled, false);
  open("second");
  assert.equal(get("goal").value, "");
  get("goal").value = "   ";
  ui.update();
  assert.equal(get("btnSend").disabled, true);
  open("");
  get("goal").value = "未绑定问题";
  open("first");
  assert.equal(get("goal").value, "昨天的趋势 📈");
  assert.equal(get("restoreDraft").hidden, false);
  state.account.username = "b";
  open("first");
  assert.equal(get("goal").value, "");
  assert.equal(get("restoreDraft").hidden, true);
});
test("late submission failures restore only their own session and never replace newer input", () => {
  const nodes = new Map<string, any>();
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, {
      value: "", dataset: {}, style: {}, scrollHeight: 32, classList: { toggle() {} },
      addEventListener() {}, setAttribute() {}, querySelectorAll() { return []; }, focus() {},
    });
    return nodes.get(id);
  };
  const state = { sessionId: "a", sessionReady: true, account: { username: "user1" } };
  const restored: unknown[] = [];
  const context = { update() {}, request() {}, restore(item: unknown) { restored.push(item); return true; } };
  const vm = createContext({ state, context, document: { getElementById: get, addEventListener() {} } });
  runInContext(source.replace(/export (?=(?:async )?function)/g, ""), vm);
  const ui = runInContext("initChatComposer({state, context})", vm);
  const open = (id: string) => { state.sessionId = id; ui.sessionChanged(); };
  const goal = get("goal");
  open("a");
  goal.value = "  含引用的问题 📈\n";
  const fail = ui.sent("quote");
  open("b");
  goal.value = "另一个会话";
  fail();
  assert.equal(goal.value, "另一个会话");
  assert.equal(get("submissionRecovery").hidden, true);
  open("a");
  assert.equal(goal.value, "  含引用的问题 📈\n");
  assert.deepEqual(restored, ["quote"]);
  const failAgain = ui.sent("selection");
  goal.value = "后来写的草稿";
  open("b");
  failAgain();
  open("a");
  assert.equal(goal.value, "后来写的草稿");
  assert.equal(get("appendSubmission").hidden, false);
  goal.value = "长".repeat(20000);
  get("appendSubmission").onclick();
  assert.equal(goal.value.length, 20000);
  assert.match(get("submissionMessage").textContent, /字数限制/);
  goal.value = "新问题";
  get("appendSubmission").onclick();
  assert.equal(goal.value, "新问题\n\n  含引用的问题 📈\n");
  assert.deepEqual(restored, ["quote", "selection"]);
  ui.sent("outdated view")(true);
  assert.match(get("submissionMessage").textContent, /问题已恢复/);
  assert.doesNotMatch(get("submissionMessage").textContent, /未确认/);
  const stale = ui.sent("private");
  state.account.username = "user2";
  open("a");
  stale();
  assert.equal(goal.value, "");
  assert.equal(get("submissionRecovery").hidden, true);
});
runInContext(source.replace(/export (?=(?:async )?function)/g, ""), composer);
const warning = (agent: unknown, target: unknown) => {
  composer.agent = agent; composer.target = target;
  return runInContext("contextSwitchWarning(agent, target)", composer);
};

test("context switch compares current occupancy, handles unknown usage and warns at 80%", () => {
  assert.equal(warning({ context_window: 128000, context_usage: { tokens: 10000 } }, { context_window: 256000 }), null);
  assert.equal(warning({ context_window: 128000, context_usage: { tokens: 9000 } }, { context_window: 128000 }), null);
  assert.match(warning({ context_window: 128000, context_usage: { tokens: 50080 } }, { context_window: 16000 }), /313\.0%[\s\S]*超过目标容量/);
  assert.match(warning({ context_window: 128000, context_usage: { tokens: 105000 } }, { context_window: 128000 }), /接近上限/);
  assert.match(warning({ context_window: 128000, context_usage: { tokens: null } }, { context_window: 16000 }), /暂不可准确估算/);
  assert.match(warning({ context_window: 128000, context_usage: { tokens: 2000 } }, { context_window: 64000 }), /后续可能更早触发历史压缩/);
  assert.equal(warning({ context_window: 128000, context_usage: null }, {}), null);
});

test("context meter shows Pi occupancy and treats post-compaction usage as unknown, not zero", () => {
  const progress = { hidden: false, value: 0, max: 0, setAttribute() {} };
  const label = { textContent: "" }, status = { textContent: "" };
  const root = { hidden: false, title: "", dataset: { nearLimit: "" }, querySelector: (selector: string) => ({
    progress, ".context-meter-value": label, ".context-meter-status": status,
  })[selector] };
  const render = (agent: unknown) => {
    composer.meter = root; composer.agent = agent;
    runInContext("renderContextMeter(meter, agent)", composer);
  };
  render(null);
  assert.equal(root.hidden, true);
  render({ context_window: 1_000_000, context_usage: { tokens: 148_000 } });
  assert.equal(root.hidden, false);
  assert.equal(label.textContent, "148K / 1M");
  assert.equal(progress.value, 148_000);
  assert.equal(progress.max, 1_000_000);
  render({ context_window: 64_000, context_compacting: true, context_usage: { tokens: 65_000 } });
  assert.equal(root.dataset.nearLimit, "true");
  assert.equal(progress.value, 64_000);
  assert.equal(status.textContent, "压缩中…");
  render({ context_usage: { tokens: null, contextWindow: 64_000 } });
  assert.equal(progress.hidden, true);
  assert.equal(label.textContent, "— / 64K");
  assert.equal(status.textContent, "");
  render({ context_usage: { tokens: 9_000, contextWindow: 64_000 } });
  assert.equal(progress.hidden, false);
  assert.equal(label.textContent, "9K / 64K");
  assert.equal(root.dataset.nearLimit, "false");
});

function markdownHarness() {
  const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const context = createContext({ escapeHtml, document: { addEventListener() {} }, $: () => ({ addEventListener() {} }) });
  const inline = script.slice(script.indexOf("function renderInline("), script.indexOf('$("messages").addEventListener("click"'));
  const markdown = script.slice(script.indexOf("function renderMarkdown("), script.indexOf('$("btnSend").onclick'));
  runInContext(inline + markdown, context);
  return (text: string, streaming = false) => {
    context.input = text; context.streaming = streaming;
    return runInContext("renderMarkdown(input, { streaming })", context) as string;
  };
}

test("numeric citations stay with their value and quoted replies use readable text", () => {
  const render = markdownHarness();
  const answer = "**各地区销售额** 华南（res_abc12345#row=1&col=0） 98.1200 元（res_abc12345#row=1&col=1）。";
  assert.match(render(answer), /<span class="cited-value">98\.1200 元<sup class="citation">/);
  const ctx = createContext({ answer });
  runInContext(source.replace(/^export /gm, ""), ctx);
  assert.equal(runInContext("replySummary(answer)", ctx), "各地区销售额 华南 98.1200 元。");
  assert.equal(runInContext('replySummary("**单价** 3*4*5")', ctx), "单价 3*4*5");
});

test("streaming markdown renders headings/tables/bold and incomplete SQL without unsafe HTML", () => {
  const render = markdownHarness();
  const partial = render('# 收入\n\n**总额**\n\n| 月 | 值 |\n| --- | --- |\n| 一 | 100 |\n\n```sql\nSELECT \'<script>\';', true);
  assert.match(partial, /<h3>收入<\/h3>/); assert.match(partial, /<strong>总额<\/strong>/);
  assert.match(partial, /<table>/); assert.match(partial, /code-block streaming/);
  assert.match(partial, /&lt;script&gt;/); assert.doesNotMatch(partial, /<script>/);
  assert.match(partial, /复制 SQL/);
  assert.match(render('```sql\nSELECT 1;\n```'), /SELECT 1;\n<\/code>/);
  assert.doesNotMatch(render('```sql\nSELECT 1;\n```', true), /code-block streaming/);
  assert.match(render('~~~c++\nstd::cout << 1;\n~~~'), /data-lang="c\+\+"/);
  assert.match(render('````text\na ``` b\n````'), /a ``` b/);
  assert.match(render('```sql\nSELECT 1;', false), /<pre><code>SELECT 1;<\/code>/);
});

test("answers number clickable citations by first appearance across blocks and preserve their exact targets", () => {
  const render = markdownHarness();
  const count = "res_abc12345#row=0&col=1";
  const median = "res_abc12345#row=0&col=8";
  const chart = "art_abc12345#cell[day=Mon,hour=20]";
  const source = [
    `31,240 条结束记录（\`${count}\`），中位时长 27.6 秒 (${median})。`,
    `\`SELECT '${median}'\``, "```sql", `SELECT '${chart}'`, "```",
    "| 指标 | 依据 |", "| --- | --- |", `| 分布 | ${chart} |`,
    `- 总计（来源：${count}、${median}）。（仅统计已结束事件 ${count}）`,
  ].join("\n");
  const html = render(source);
  assert.equal(html.match(/data-table-zoom=/g)?.length, 1);
  assert.match(html, /class="table-pan" tabindex="0" role="region"/);
  const citations = [...html.matchAll(/<sup class="citation"><button [^>]*data-value-ref="([^"]+)"[^>]*>\[(\d+)\]<\/button><\/sup>/g)]
    .map(([, target, n]) => [target.replaceAll("&amp;", "&"), Number(n)]);
  assert.deepEqual(citations, [[count, 1], [median, 2], [chart, 3], [count, 1], [median, 2], [count, 1]]);
  const visible = html.replace(/<[^>]+>/g, "");
  assert.ok(visible.includes("31,240 条结束记录[1]，中位时长 27.6 秒[2]。"));
  assert.ok(visible.includes("总计[1][2]。（仅统计已结束事件 [1]）"));
  assert.match(html, /<code>SELECT &#39;res_abc12345#row=0&amp;col=8&#39;<\/code>/);
  assert.ok(html.includes(`SELECT &#39;${chart}&#39;`));
  assert.equal(render(source, true), html);
  assert.ok(render(median).includes(">[1]</button>"), "a new answer starts at one");
});

test("stream rendering batches deltas, cancels stale frames and preserves scroll/fold state", () => {
  let pending: (() => void) | undefined, renders = 0, htmlValue = "", folded = 0;
  const node: any = { contains: () => false, classList: { add() {} },
    querySelectorAll: () => [{ classList: { contains: () => true }, querySelector: () => null }] };
  Object.defineProperty(node, "innerHTML", { set(value) { renders++; htmlValue = value; } });
  const state = { textNode: node, segmentText: "first" };
  const box = { scrollHeight: 2000, clientHeight: 500, scrollTop: 0 };
  const context = createContext({ state, latestTurn: { following: () => true }, $: () => box, document: { addEventListener() {} },
    window: { getSelection: () => ({ isCollapsed: true }) },
    requestAnimationFrame: (fn: () => void) => { pending = fn; return 1; },
    cancelAnimationFrame: () => { pending = undefined; }, setTimeout, clearTimeout,
    renderMarkdown: (text: string) => text, setSqlOpen: () => { folded++; },
  });
  runInContext(script.slice(script.indexOf("function isNearBottom("), script.indexOf("/** Finalize the active text segment")), context);
  runInContext("scheduleStreamRender(); scheduleStreamRender();", context);
  assert.equal(renders, 0); state.segmentText += " second"; pending!();
  assert.equal(renders, 1); assert.equal(htmlValue, "first second"); assert.equal(folded, 1);
  assert.equal(box.scrollTop, 0, "reading old messages never forces bottom scrolling");
  box.scrollTop = 1500;
  runInContext("scheduleStreamRender()", context); pending!();
  assert.equal(box.scrollTop, 2000);
  runInContext("scheduleStreamRender(); cancelStreamRender();", context);
  assert.equal(pending, undefined, "switching session cannot draw an old frame into the new transcript");
});

test("composer parses and retains IME guards, draft-only editing, new-message submission and session-scoped catalogue", () => {
  new Script(source.replace(/export (?=(?:async )?function)/g, ""));
  assert.match(source, /event\.isComposing \|\| event\.keyCode === 229/);
  assert.match(source, /goal\.value = text/);
  assert.doesNotMatch(source, /api\([^\n]*(?:\/steer|\/cancel)|method: "PATCH"/);
  assert.match(source, /\/v1\/sessions\/\$\{encodeURIComponent\(state.sessionId\)\}\/models/);
  assert.match(script, /addMessage\("user", \{ text: goal \}\)/);
  assert.match(script, /userBody\.closest\("\.msg"\)\.dataset\.taskId = data\.task\.id/);
  for (const id of ["goal", "btnSend", "btnCancel", "btnModelChip", "composerEditing", "modelConfirm"]) {
    assert.equal((html.match(new RegExp(`id="${id}"`, "g")) || []).length, 1);
  }
});

test("thinking strength is a session-scoped switch in the composer, not a static label", () => {
  new Script(source.replace(/export (?=(?:async )?function)/g, ""));
  for (const id of ["btnThinking", "thinkingPopover", "thinkingChoices", "thinkingNote", "modelThinking"]) {
    assert.equal((html.match(new RegExp(`id="${id}"`, "g")) || []).length, 1);
  }
  // The chip renders the level Pi will actually send, and opens a menu of every level.
  assert.match(source, /思考 · " \+ level/);
  assert.match(source, /const THINKING_CHOICES = \[[\s\S]*关闭推理[\s\S]*高强度推理/);
  assert.match(source, /\/v1\/sessions\/\$\{encodeURIComponent\(id\)\}\/thinking/);
  // A clamped level is reported instead of silently ignored.
  assert.match(source, /模型不支持 \$\{level\}/);
});
