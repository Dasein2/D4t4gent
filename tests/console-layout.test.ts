import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { test } from "node:test";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../web/workbench.css", import.meta.url), "utf8");
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
assert.ok(script);

function sourceBetween(start: string, end: string): string {
  const begin = script!.indexOf(start);
  const finish = script!.indexOf(end, begin);
  assert.ok(begin >= 0 && finish > begin);
  return script!.slice(begin, finish);
}

test("the compact header contains connection status and no duplicate workspace heading", () => {
  const header = html.match(/<header>[\s\S]*?<\/header>/)?.[0];
  assert.ok(header);
  assert.match(header, /class="header-actions"[\s\S]*id="connBadge"[\s\S]*id="tabModel"[\s\S]*id="tabTools"/);
  // The health probe was retired: the header keeps only session and panel controls.
  assert.doesNotMatch(html, /id="btnHealth"|id="modelBadge"/);
  assert.doesNotMatch(html, /workspace-heading|数据分析工作台|连接数据，让每一个问题都有据可循/);
  assert.match(html, /<h2 class="chat-title-text" id="chatTitle"[^>]*>分析对话<\/h2>/);
  assert.equal((html.match(/id="chatTitle"/g) ?? []).length, 1);
});

test("the model configuration button stays label-only while session models remain in the composer", () => {
  const button = html.match(/<button[^>]*id="tabModel"[^>]*>[\s\S]*?<\/button>/)?.[0];
  assert.ok(button);
  assert.match(button, /模型配置/);
  assert.doesNotMatch(button, /tab-tag|modelTabTag/);
  assert.doesNotMatch(script!, /modelTabTag/);
  assert.match(html, /id="modelChipName"/);
});

test("the connection dialog picks an existing group instead of free text, and the sidebar creates folders", () => {
  // A free-text group field produced near-duplicate folders; the saved groups are the only options.
  assert.match(html, /<select id="profileGroup"[^>]*><\/select>/);
  assert.doesNotMatch(html, /<datalist id="profileGroups"/);
  assert.match(html, /function fillGroupOptions\(current\)[\s\S]*?new Option\("未分组", ""\)/);
  assert.match(html, /id="btnNewGroup"[^>]*aria-label="添加分组"/);
  assert.match(html, /id="btnNewConnection"[^>]*aria-label="添加数据库连接"/);
  assert.match(html, /groupButton: \$\("btnNewGroup"\)/);
  assert.match(html, /onCreateGroup: createConnectionGroup/);
  assert.match(html, /onMoveToGroup: \(profile, group\) => void moveConnectionToGroup\(profile, group\)/);
  // Dragging only relabels the profile, so stored credentials survive the move.
  assert.match(html, /method: "PATCH", body: \{ group: target \}/);
});

test("chart dashboard keeps its close header fixed while only the chart list scrolls", () => {
  assert.match(css, /\.dashboard-dialog\.chart-dashboard \{ overflow: hidden; padding: 0; \}/);
  assert.match(css, /\.dashboard-header\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*3/);
  assert.match(css, /\.dashboard-body\s*\{[^}]*overflow:\s*auto;[^}]*overscroll-behavior:\s*contain/);
});

test("both rails resize from their seam without collapsing", () => {
  assert.match(html, /import \{ initRailResize \} from "\/rail-resize\.js"/);
  assert.match(html, /initRailResize\(\{ main: document\.querySelector\("main"\) \}\)/);
  // A dragged width must live below the collapse variables, or collapsing would be overridden.
  assert.match(css, /--asset-width: var\(--asset-w\)/);
  assert.match(css, /--context-width: var\(--context-w\)/);
  assert.match(css, /main\.assets-collapsed \{ --asset-width: 48px; \}/);
  assert.match(css, /\.rail-splitter\[data-rail="assets"\] \{ left: calc\(var\(--asset-width\) - 4px\); \}/);
  assert.match(css, /\.rail-splitter\[data-rail="context"\] \{ right: calc\(var\(--context-width\) - 4px\); \}/);
  assert.match(css, /main\.context-collapsed \.rail-splitter\[data-rail="context"\] \{ display: none; \}/);
  // Stacked layouts have no seam between rails to drag.
  assert.match(css, /@media \(max-width: 1001px\) \{[\s\S]*?\.rail-splitter \{ display: none; \}/);
});

test("table details stay within the chat pane and above the context tabs and splitters", () => {
  // main became positioned for the resize handles: without a nearer containing block the
  // non-modal detail dialog spans the entire grid and its Close button sits under the tabs.
  const chat = css.match(/#chat\s*\{([^}]+)\}/)?.[1];
  const drawer = css.match(/\.catalog-drawer\s*\{([^}]+)\}/)?.[1];
  assert.ok(chat); assert.ok(drawer);
  assert.match(chat, /position:\s*relative/);
  assert.match(drawer, /position:\s*absolute/);
  assert.match(drawer, /width:\s*min\(100%,/);
  const layer = (selector: string) => {
    const rule = css.slice(css.indexOf(selector)).match(/\{([^}]+)\}/)?.[1];
    return Number(rule?.match(/z-index:\s*(\d+)/)?.[1]);
  };
  assert.ok(layer(".catalog-drawer {") > layer(".context-tabs {"));
  assert.ok(layer(".catalog-drawer {") > layer(".rail-splitter {"));
  // On narrow layouts the context rail stacks below chat; the detail sheet instead uses
  // the viewport and must still sit above the sticky tab bar.
  assert.match(css, /@media \(max-width: 1001px\) \{[\s\S]*?\.catalog-drawer \{ position: fixed;/);
});

test("user messages align right with content-sized bubbles and bounded wrapping", () => {
  const user = css.match(/\.msg\.user\s*\{([^}]+)\}/)?.[1];
  const bubble = css.match(/^\.msg\.user \.body\s*\{([^}]+)\}/m)?.[1];
  assert.ok(user); assert.ok(bubble);
  assert.match(user, /align-self: flex-end/);
  assert.match(user, /align-items: flex-end/);
  assert.match(user, /width: fit-content/);
  assert.match(user, /max-width: min\(85%, 72ch\)/);
  assert.match(bubble, /width: fit-content/);
  assert.match(bubble, /max-width: 100%/);
  assert.match(bubble, /text-align: left/);
  assert.match(bubble, /overflow-wrap: anywhere/);
  assert.match(css, /\.msg\.user \.who\s*\{\s*text-align: right/);
  assert.match(css, /@media \(max-width: 760px\) \{\s*\.msg\.user \{ max-width: 92%; \}/);
});

test("connection validation focuses the first missing field and respects saved SSH credentials", () => {
  const fields: Record<string, any> = {};
  let focused = "";
  let hasSecret = false;
  const $ = (id: string) => fields[id] ??= {
    value: "", addEventListener() {}, querySelectorAll: () => [], setAttribute() {}, focus() { focused = id; },
  };
  const vm = createContext({ $, setStatus() {}, selectedProfileEntry: () => ({ hasSecret }) });
  runInContext(sourceBetween("function clearConnectionErrors(", "function connectionPayload("), vm);
  const valid = () => runInContext("validateConnection()", vm);
  for (const [id, value] of [["host", "localhost"], ["port", "5432"], ["database", "reports"], ["user", "reader"]] as const) {
    if (id === "port") $(id).value = "65536";
    assert.equal(valid(), false);
    assert.equal(focused, id);
    $(id).value = value;
  }
  assert.equal(valid(), true);
  $("sshUser").value = "analyst";
  assert.equal(valid(), false);
  assert.equal(focused, "sshHost");
  $("sshHost").value = "jump.example";
  $("sshAuth").value = "privateKey";
  assert.equal(valid(), false);
  assert.equal(focused, "sshKey");
  hasSecret = true;
  assert.equal(valid(), true);
});

test("connection status updates preserve the ellipsis wrapper and full hover text", () => {
  const badge = { dataset: {} as Record<string, string>, title: "" };
  const label = { textContent: "" }, compact = { textContent: "" };
  const nodes = { connBadge: badge, connBadgeText: label, connBadgeCompact: compact };
  const context = createContext({ $: (id: keyof typeof nodes) => nodes[id] });
  runInContext(sourceBetween("function setConnectionBadge(", "function applySession("), context);
  runInContext('setConnectionBadge({ engine: "doris", database: "analytics", status: "ready" })', context);
  assert.equal(badge.dataset.ready, "true");
  assert.equal(label.textContent, "doris · analytics · 已连接");
  assert.equal(badge.title, label.textContent);
  assert.equal(compact.textContent, "已连接");

  runInContext('setConnectionBadge({ engine: "doris", database: "analytics", status: "disconnected" })', context);
  assert.equal(badge.dataset.ready, "false");
  assert.equal(label.textContent, "doris · analytics · 已断开");
  assert.equal(compact.textContent, "已断开");
  runInContext("setConnectionBadge(null)", context);
  assert.equal(label.textContent, "未连接");
  assert.equal(badge.title, "未连接");
});

test("the tool pane follows the active session and ignores stale catalogue responses", async () => {
  const state = { sessionId: null as string | null, session: null as { status: string } | null, tools: [] };
  const elements: Record<string, { textContent?: string; innerHTML?: string }> = {};
  const pending: Array<{ path: string; resolve: (body: unknown) => void }> = [];
  const context = createContext({
    state, $: (id: string) => elements[id] ??= {}, escapeHtml: String, renderToolDetail() {},
    api: (path: string) => new Promise((resolve) => pending.push({ path, resolve })),
  });
  runInContext(sourceBetween("let toolRequestId =", "function renderToolDetail("), context);
  const catalogue = runInContext("loadTools()", context);
  state.sessionId = "sess_active";
  state.session = { status: "ready" };
  const session = runInContext("loadTools()", context);
  assert.deepEqual(pending.map(({ path }) => path), ["/v1/tools", "/v1/tools?session_id=sess_active"]);
  pending[1]!.resolve({ tools: [{ name: "result_read", readOnly: true }] });
  await session;
  pending[0]!.resolve({ tools: [{ name: "chart_archive" }, { name: "chart_revise" }] });
  await catalogue;
  assert.equal(elements.toolScope?.textContent, "当前会话工具");
  assert.equal(elements.toolCountSide?.textContent, "1");
  assert.match(elements.toolList!.innerHTML!, /result_read/);
  assert.doesNotMatch(elements.toolList!.innerHTML!, /chart_archive/);

  state.session = { status: "disconnected" };
  const history = runInContext("loadTools()", context);
  assert.equal(pending[2]?.path, "/v1/tools");
  assert.equal(elements.toolScope?.textContent, "服务工具目录");
  pending[2]!.resolve({ tools: [] });
  await history;

  state.session = { status: "ready" };
  for (const names of [[], ["data_discover"], ["old_session_tool"]]) {
    const request = runInContext("loadTools()", context);
    pending.at(-1)!.resolve({
      tools: [{ name: "data_discover" }, { name: "chart_archive" }],
      runtime: { core: true, model_last_request: { names, count: names.length, schema_bytes: 12 } },
    });
    await request;
    assert.match(elements.toolList!.innerHTML!, /核心注册 已启用/);
    const fallback = names.includes("old_session_tool");
    assert.equal(elements.toolCountSide?.textContent, fallback ? "2" : String(names.length));
    assert.equal(elements.toolList!.innerHTML!.includes("chart_archive"), fallback);
  }
});

function historyHarness() {
  const state = { sessionId: null as string | null, sessions: [] as any[], taskId: null, hasConversation: false };
  const rendered: Array<{ who: string; options: any; innerHTML?: string; textContent?: string }> = [];
  const frames: Array<() => void> = [];
  let height = 0, scrollTop = 0, extraBeforeAnswer = 0;
  const messages = {
    get scrollHeight() { return height; }, clientHeight: 400,
    getBoundingClientRect: () => ({ top: 0 }),
    get scrollTop() { return scrollTop; },
    set scrollTop(value: number) { scrollTop = Math.max(0, Math.min(value, height - 400)); },
  };
  const elements: Record<string, any> = { messages, taskPill: {}, btnCancel: {}, taskId: {}, turnInfo: {} };
  const context = createContext({
    state, sessionViewVersion: 0, pendingSessionId: null,
    $: (id: string) => elements[id],
    clearTranscript() { height = 0; scrollTop = 0; extraBeforeAnswer = 0; rendered.length = 0; state.taskId = null; },
    getComputedStyle: () => ({ paddingTop: '12px' }),
    document: { createElement: () => ({ className: "", innerHTML: "" }) },
    addMessage(who: string, options: any = {}) {
      const offset = height;
      const parentElement = { getBoundingClientRect: () => ({ top: offset + extraBeforeAnswer + 12 - scrollTop }) };
      const body = { who, options, parentElement, dataset: {}, innerHTML: "", replaceChildren() { this.innerHTML = ""; }, append(node: any) { this.innerHTML += node.innerHTML || ""; }, insertBefore(node: any) { this.innerHTML = (node.innerHTML || "") + this.innerHTML; } };
      rendered.push(body); height += who === "assistant" ? 500 : 100; return body;
    },
    renderMarkdown: (text: string) => text,
    renderAnswerView() {},
    splitAnswerEvidence: (text: string) => ({ copy: text }),
    renderAnswer(node: any, source: string) { node.innerHTML = source; }, attachResultEvidence() {}, openResult() {},
    diagrams: { attachTask() {} },
    applySession() {}, renderAssets() {}, streamTask() {}, sqlEvidenceAction() {},
    answerFigures() {}, showPresentation() {}, draftCanvas() {}, renderBusinessReport() {},
    renderArtifactInto() { return Promise.resolve(); },
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
  });
  runInContext(sourceBetween("function showSession(", "function clearSessionFailure("), context);
  const show = (id: string) => {
    context.session = { session_id: id, status: "ready", current_task_id: null };
    context.tasks = Array.from({ length: 10 }, (_, i) => ({ id: "task_" + i, goal: "问题 " + i, answer: "回答 " + i,
      clarifications: [{ question: "已处理的确认问题", answer: { text: "保留在口径中" } }] }));
    // Legacy result metadata must never become extra assistant messages/buttons.
    context.results = [{ id: "res_old", label: "旧查询快捷入口" }];
    runInContext("showSession(session, tasks, results)", context);
  };
  return { state, rendered, frames, messages, show, growBeforeAnswer: (amount: number) => { height += amount; extraBeforeAnswer += amount; } };
}

test("opening history shows only conversation turns and anchors the latest answer after layout", () => {
  const h = historyHarness();
  h.show("sess_history");
  assert.equal(h.rendered.length, 20, "no extra assistant turn containing result shortcuts");
  assert.equal(h.rendered.at(-1)?.innerHTML, "回答 9");
  assert.equal(h.messages.scrollTop, 5_500);
  h.growBeforeAnswer(200); h.frames.shift()!();
  assert.equal(h.messages.scrollTop, 5_700);
});

test("initial history scrolling does not override reading up or a newer session", () => {
  const h = historyHarness();
  h.show("sess_first");
  h.messages.scrollTop = 200;
  h.frames.shift()!();
  assert.equal(h.messages.scrollTop, 200);
  h.show("sess_old"); const staleFrame = h.frames.shift()!;
  h.show("sess_new"); h.messages.scrollTop = 300;
  staleFrame();
  assert.equal(h.messages.scrollTop, 300);
  h.frames.shift()!();
  assert.equal(h.messages.scrollTop, 300);
});

test("the asset menu creates an empty session with the saved profile without opening connection settings", async () => {
  const assets = await readFile(new URL("../web/assets.js", import.meta.url), "utf8");
  assert.match(assets, /label: "新建会话", run: \(\) => onCreateSession\(asset.profile\)/);
  assert.match(assets, /label: "连接设置", run: \(\) => onEdit\(asset.profile\)/);
  assert.match(script!, /onCreateSession: createSessionFromProfile/);
  const requests: Array<{ path: string; options: unknown; resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  const shown: unknown[][] = [], notices: unknown[][] = [];
  const state = { sessions: [] as Array<{ session_id: string; connection_profile_id: string }> };
  let historyLoads = 0, focused = 0;
  const context = createContext({
    state, sessionViewVersion: 0, pendingSessionId: null,
    profile: { name: "Doris", id: "profile-id", queryTimeoutMs: 180_000 },
    api: (path: string, options: unknown) => new Promise((resolve, reject) => requests.push({ path, options, resolve, reject })),
    $: (id: string) => { assert.equal(id, "goal", "the connection form is never opened or read"); return { focus() { focused++; } }; },
    setAnalysisStatus: (...args: unknown[]) => notices.push(args),
    setMobilePanel() {},
    showSession: (...args: unknown[]) => { shown.push(args); return ++context.sessionViewVersion; },
    loadHistory: () => { historyLoads++; },
  });
  runInContext(sourceBetween("let creatingProfileSession =", "function openConnectionEditor("), context);
  const click = () => runInContext("createSessionFromProfile(profile)", context);
  const first = click();
  await click();
  assert.equal(requests.length, 1, "ignore repeat clicks while connecting");
  assert.equal(requests[0]!.path, "/v1/sessions");
  assert.equal(JSON.stringify(requests[0]!.options), '{"method":"POST","body":{"profile":"Doris"}}');
  requests[0]!.resolve({ session: { session_id: "sess_created", status: "ready" } });
  await first;
  assert.equal(state.sessions[0]?.connection_profile_id, "profile-id");
  assert.equal(shown[0]?.[0], state.sessions[0]);
  assert.equal((shown[0]?.[1] as unknown[]).length, 0);
  assert.equal(focused, 1);
  assert.equal(historyLoads, 1);

  const failure = click();
  requests[1]!.reject(new Error("连接被拒绝"));
  await failure;
  assert.match(String(notices.at(-1)?.[0]), /新建会话失败.*连接设置/);
  assert.equal(notices.at(-1)?.[1], true);
  assert.equal(shown.length, 1, "failure does not clear or change the open session");

  const retry = click();
  context.sessionViewVersion++;
  requests[2]!.resolve({ session: { session_id: "sess_after_navigation", status: "ready" } });
  await retry;
  assert.equal(shown.length, 1, "a late result cannot switch away from a newer session");
  assert.equal(historyLoads, 2, "a late creation still refreshes the sidebar");
});

test("opening a session no longer fetches result shortcuts for the transcript", async () => {
  const paths: string[] = [], shown: unknown[][] = [];
  let focused = -1;
  const replies = [0, 1].map(index => ({ focus(options: { preventScroll: boolean }) {
    assert.equal(options.preventScroll, true); focused = index;
  } }));
  const context = createContext({
    sessionViewVersion: 0, pendingSessionId: null,
    state: { unreadSessions: new Set(), sessionId: null, sessionReady: false, taskId: null },
    $: () => ({ querySelectorAll: () => replies }), setAnalysisStatus() {}, setMobilePanel() {}, composer: { update() {} },
    api: async (path: string) => { paths.push(path); return path.endsWith("/tasks") ? { tasks: [] } : { session: { session_id: "sess_open" } }; },
    showSession: (...args: unknown[]) => shown.push(args),
  });
  runInContext(sourceBetween("async function openSession(", '$("btnReconnect").onclick'), context);
  await runInContext('openSession("sess_open")', context);
  assert.deepEqual(paths, ["/v1/sessions/sess_open", "/v1/sessions/sess_open/tasks"]);
  assert.equal(shown[0]?.length, 2);
  assert.equal(focused, 1, "keyboard navigation starts at the visible answer");
});

test("failed session switches surface both titles and require retry or confirmation before sending", async () => {
  const current = { session_id: "s1", title: "一月" };
  const state = { sessionId: "s1", session: current, unreadSessions: new Set(), sessions: [current, { session_id: "s2", title: "二月" }] };
  const elements: Record<string, any> = {};
  const context = createContext({
    state, sessionViewVersion: 0, pendingSessionId: null, sessionTitle: (s: any) => s.title,
    $: (id: string) => elements[id] ??= { focus() {} }, setAnalysisStatus() {}, setMobilePanel() {},
    composer: { update() {} }, api: async () => { throw new Error("offline"); },
  });
  runInContext(sourceBetween("function clearSessionFailure(", '$("btnReconnect").onclick'), context);
  runInContext(sourceBetween('$("keepSession").onclick', '$("retrySession").onclick'), context);
  await runInContext('openSession("s2")', context);
  assert.equal(state.sessionId, "s1");
  assert.equal(context.state.failedSession, "s2");
  assert.equal(elements.sessionFailure.hidden, false);
  assert.match(elements.sessionFailureText.textContent, /二月.*一月/);
  assert.match(script!, /isOpening: .*pendingSessionId \|\| state.failedSession/);
  elements.keepSession.onclick();
  assert.equal(context.state.failedSession, null);
  assert.equal(elements.sessionFailure.hidden, true);
});

test("late charts follow live output and preserve completed-answer anchors", async () => {
  const charts = await readFile(new URL("../web/charts.js", import.meta.url), "utf8");
  const source = charts.slice(charts.indexOf("  async function renderArtifactInto("), charts.indexOf("  function artifactTable("));
  for (const { nearBottom, followBottom } of [
    { nearBottom: true, followBottom: true },
    { nearBottom: false, followBottom: true },
    { nearBottom: true, followBottom: false },
  ]) {
    const initialScrollTop = nearBottom ? 600 : 100;
    let height = 1000, scrollTop = initialScrollTop;
    let resolve!: (value: unknown) => void;
    const messages = {
      get scrollHeight() { return height; }, clientHeight: 400,
      get scrollTop() { return scrollTop; }, set scrollTop(value: number) { scrollTop = value; },
    };
    const host = { isConnected: true, querySelector: () => null, appendChild() {}, closest: () => messages };
    const context = createContext({
      host, followBottom, document: { createElement: () => ({ dataset: {}, replaceWith() { height += 300; } }) },
      api: () => new Promise((done) => { resolve = done; }), buildChartCard: () => ({}),
    });
    runInContext(source, context);
    const pending = runInContext('renderArtifactInto(host, "art_history", { followBottom })', context);
    resolve({ artifact: { id: "art_history" } }); await pending;
    assert.equal(scrollTop, nearBottom && followBottom ? 1300 : initialScrollTop);
  }
});

function titleHarness() {
  const state = { sessionId: null as string | null, hasConversation: false, title: null, session: null };
  const elements: Record<string, any> = {
    titleError: { hidden: true, querySelector(selector: string) { return selector === "span" ? elements.reason : elements.retry; } },
    reason: {}, retry: {},
    chatTitle: { dataset: {}, textContent: "", title: "" },
    btnTitle: { dataset: {}, disabled: true, textContent: "", title: "" },
  };
  const statuses: any[] = [];
  const context = createContext({
    state, $: (id: string) => elements[id],
    clearTimeout() {}, setTimeout: () => 1,
    setStatus: (...args: any[]) => statuses.push(args),
    applySession() {}, loadHistory() {},
  });
  runInContext(sourceBetween("function setChatTitle(", '$("btnRefresh").onclick'), context);
  return { state, elements, statuses, context };
}

test("chat title is the single heading and naming is disabled until there is a conversation", () => {
  const { state, elements, context } = titleHarness();
  runInContext('setChatTitle(null); setTitleButtonSource("idle")', context);
  assert.equal(elements.chatTitle.textContent, "分析对话");
  assert.equal(elements.btnTitle.disabled, true);
  state.sessionId = "sess_ui";
  runInContext('setTitleButtonSource("idle")', context);
  assert.equal(elements.btnTitle.disabled, true);
  assert.match(elements.btnTitle.title, /请先发送消息/);
  state.hasConversation = true;
  runInContext('setChatTitle("月度趋势分析"); setTitleButtonSource("idle")', context);
  assert.equal(elements.btnTitle.disabled, false);
  assert.equal(elements.chatTitle.textContent, "月度趋势分析");
  assert.equal(elements.chatTitle.title, "月度趋势分析");
  runInContext('setTitleButtonSource("naming")', context);
  assert.equal(elements.btnTitle.disabled, true);
  assert.equal(elements.btnTitle.textContent, "正在生成…");
});

test("a title failure is visible in the active conversation and offers retry", async () => {
  const { state, elements, context } = titleHarness();
  state.sessionId = "active";
  state.hasConversation = true;
  context.api = async () => { throw new Error("网络中断"); };
  await runInContext('$("btnTitle").onclick()', context);
  assert.equal(elements.titleError.hidden, false);
  assert.match(elements.reason.textContent, /网络中断/);
  assert.equal(typeof elements.retry.onclick, "function");
});

test("a failed title request for an old session does not change the new session's controls", async () => {
  const { state, elements, statuses, context } = titleHarness();
  state.sessionId = "sess_old";
  state.hasConversation = true;
  let reject!: (reason: Error) => void;
  context.api = () => new Promise((_, fail) => { reject = fail; });
  const pending = runInContext('$("btnTitle").onclick()', context);
  state.sessionId = "sess_new";
  state.hasConversation = false;
  runInContext('setChatTitle(null); setTitleButtonSource("idle")', context);
  reject(new Error("old request failed"));
  await pending;
  assert.equal(elements.btnTitle.dataset.state, "idle");
  assert.equal(elements.btnTitle.disabled, true);
  assert.equal(elements.chatTitle.textContent, "分析对话");
  assert.equal(statuses.length, 0);
});

test("narrow screens keep one header row and fold secondary actions into a menu", () => {
  assert.match(html, /id="btnHeaderMenu"/);
  assert.match(html, /<dialog class="header-menu" id="headerMenu"/);
  assert.match(html, /data-header-action="model"/);
  assert.match(html, /data-header-action="theme"/);
  assert.match(html, /data-header-action="logout"/);
  // The inline tabs remain the desktop control and are hidden, not removed, on narrow screens.
  assert.match(html, /#tabModel, #tabTools, #btnCommands, #btnTheme, #adminLink, #accountUser, #btnLogout \{ display: none !important; \}/);
  assert.match(html, /#btnHeaderMenu \{ display: inline-flex; \}/);
});

test("the composer folds model, scope and thinking into one analysis-settings entry on a phone", () => {
  assert.match(html, /id="btnAnalysisSettings"/);
  assert.match(html, /id="analysisSettings"/);
  // The chips stay in the DOM for wide screens; only the narrow layout hides them behind the entry.
  assert.match(html, /\.analysis-settings \{ display: contents; \}/);
  assert.match(html, /#btnAnalysisSettings \{ display: none; \}/);
  assert.match(html, /\.analysis-settings\[data-open="true"\] \{ display: flex; \}/);
  // A stuck session offers recovery where the question is typed.
  assert.match(html, /id="composerNotice"/);
  assert.match(script!, /function renderComposerNotice\(\)/);
  assert.match(script!, /state\.session\?\.unavailable_reason/);
});

test("a citation leads with its exact value and row, keeping the internal ref inside source details", () => {
  const dialog = script!.slice(script!.indexOf("async function openRef("), script!.indexOf("/** Minimal but practical markdown"));
  assert.ok(dialog.length > 0);
  assert.match(dialog, /value-hero/);
  assert.match(dialog, /value-number/);
  assert.match(dialog, /value-row-title[\s\S]*来源数据行/);
  // The raw reference and SQL are secondary, not the headline.
  assert.ok(dialog.indexOf("value-hero") < dialog.indexOf("value-source"));
  assert.match(dialog, /summary\.textContent = source\.sql \? "查看 SQL 与引用详情" : "来源详情"/);
  assert.match(dialog, /businessLabel \|\| metric/);
  assert.doesNotMatch(dialog, /pre\.textContent = ref \+ "\n\n精确值/);
  assert.match(css, /\.value-number \{ font: 650 26px/);
});

test("the connection form leads with engine, host, database and credentials, and pins its actions", async () => {
  const start = html.indexOf('id="connectionDialog"');
  const dialog = html.slice(start, html.indexOf("</dialog>", start));
  const at = (needle: string) => dialog.indexOf(needle);
  assert.ok(at('id="engine"') < at('id="host"'));
  assert.ok(at('id="host"') < at('id="database"'));
  assert.ok(at('id="database"') < at('id="user"'));
  assert.ok(at('id="user"') < at('id="password"'));
  assert.ok(at('id="password"') < at('id="profileName"'), "naming comes after the fields that connect");
  // Timeout, credential storage and workspace are secondary.
  const options = dialog.slice(dialog.indexOf('class="connection-options"'), dialog.indexOf('id="advancedConnection"'));
  assert.match(options, /id="queryTimeoutMode"/);
  assert.match(dialog, /id="storageOptions"[\s\S]*id="profileRememberPassword"/);
  const advanced = dialog.slice(dialog.indexOf('id="advancedConnection"'));
  assert.match(advanced, /id="workspace"/);
  // The primary action stays reachable while the dialog body scrolls.
  const editorCss = await readFile(new URL("../web/connection-ui.css", import.meta.url), "utf8");
  assert.match(editorCss, /\.cx \.cx-body \{[^}]*overflow-y: auto/);
  assert.match(editorCss, /#connectionDialog \.connection-actions \{[^}]*flex: none/);
  assert.ok(at('id="connectionRoot"') >= 0 && at('id="connectionRoot"') < at('id="connStatus"'));
  assert.ok(at('id="connStatus"') < at('class="connection-actions"'));
});

test("a citation reopens the evidence rail only where the rail starts folded", async () => {
  const workbench = await readFile(new URL("../web/workbench.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  assert.match(workbench, /function revealEvidence\(evidence = "results"\) \{\s*if \(window\.innerWidth >= 1002 && window\.innerWidth < 1280\) revealTab\("evidence", evidence\);/);
  assert.match(workbench, /revealEvidence,\s*\n\s*updateBudget/);
  assert.match(html, /workbench\.revealEvidence\?\.\(\)/);
});

test("the settings screen is modal and the compact evidence entry opens the evidence tab", () => {
  assert.match(html, /<dialog class="panel" id="system" aria-labelledby="systemTitle">/);
  assert.match(html, /id="btnSystemClose" autofocus/);
  assert.match(script!, /if \(!systemPanel\.open\) systemPanel\.showModal\(\)/);
  assert.match(script!, /if \(opening && panel === "context"\) workbench\.selectEvidence\(\)/);
});

test("the modal settings viewport has its own bounded vertical scroll area", () => {
  const rule = html.match(/#system\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(rule, /height: calc\(100dvh - var\(--header-h, 52px\)\)/);
  assert.match(rule, /overflow-y: auto/);
  assert.match(rule, /scrollbar-gutter: stable/);
});
