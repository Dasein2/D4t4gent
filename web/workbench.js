import { initBusinessContext } from "/business-context.js";
import { initCatalog } from "/catalog.js";
import { initGlossary } from "/glossary.js";
import { initSqlLibrary } from "/sql-library.js";
import { diagramTitle } from "/diagrams.js";
import { sessionTitle } from "/assets.js";
import { resultCatalog, labelEvidence } from "/answer-evidence.js";

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

export function initWorkbench({ api, state, openResult, buildChartCard, openSession, renderBusinessReport, openSource, diagrams, onCompose, onCatalogReveal, onVisualize }) {
  let results = [],
    artifacts = [];
  const context = el("aside", "context-panel");
  context.id = "analysisContext";
  context.setAttribute("aria-label", "分析上下文");
  const tabs = el("div", "context-tabs");
  const sections = {};
  const tabButtons = {};
  let activeTab = "catalog";
  // Evidence groups results, figures and the execution record; each pane keeps its own scroll.
  const evidencePanes = {};
  const evidenceButtons = {};
  let activeEvidence = "results";
  function activateEvidence(key) {
    activeEvidence = key;
    for (const [name, pane] of Object.entries(evidencePanes)) pane.hidden = name !== key;
    for (const [name, button] of Object.entries(evidenceButtons)) button.setAttribute("aria-pressed", String(name === key));
    if (key === "charts") void refreshDiagrams();
  }
  function activateTab(key) {
    activeTab = key;
    for (const [name, section] of Object.entries(sections)) section.hidden = name !== key;
    for (const [name, button] of Object.entries(tabButtons)) button.setAttribute("aria-pressed", String(name === key));
    if (key !== "catalog") catalog.close();
    if (key === "evidence" && activeEvidence === "charts") void refreshDiagrams();
  }
  for (const [key, title] of [
    ["catalog", "目录"],
    ["evidence", "证据"],
    ["business", "知识"],
  ]) {
    const button = el("button", "ghost", title);
    button.setAttribute("aria-controls", "context-" + key);
    button.setAttribute("aria-pressed", String(key === "catalog"));
    const section = el("section", "context-content");
    section.id = "context-" + key;
    section.hidden = key !== "catalog";
    sections[key] = section;
    button.onclick = () => activateTab(key);
    tabButtons[key] = button;
    tabs.append(button);
  }
  context.append(tabs, ...Object.values(sections));
  document.querySelector("main").append(context);
  // The context rail can be folded away so the conversation and charts get the full width.
  const layout = document.querySelector("main");
  const contextCollapseKey = "data-agent-context-collapsed";
  const collapseButton = el("button", "ghost context-collapse");
  collapseButton.type = "button";
  // Narrow desktops (1002–1279px) start folded so the report keeps its reading width; the
  // stored preference wins once someone has chosen, and 1280px+ starts open as before.
  const narrowDesktop = matchMedia("(width < 1280px)");
  function setContextCollapsed(collapsed) {
    layout.classList.toggle("context-collapsed", collapsed);
    const label = collapsed ? "展开分析上下文" : "收起分析上下文";
    collapseButton.setAttribute("aria-expanded", String(!collapsed));
    collapseButton.setAttribute("aria-label", label);
    collapseButton.title = label;
    collapseButton.innerHTML =
      '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="' +
      (collapsed ? "m14 6-6 6 6 6" : "m10 6 6 6-6 6") +
      '" /></svg>';
  }
  const storedCollapsed = localStorage.getItem(contextCollapseKey);
  setContextCollapsed(storedCollapsed === null ? narrowDesktop.matches : storedCollapsed === "true");
  narrowDesktop.addEventListener("change", (event) => {
    if (localStorage.getItem(contextCollapseKey) === null) setContextCollapsed(event.matches);
  });
  collapseButton.onclick = () => {
    const collapsed = !layout.classList.contains("context-collapsed");
    setContextCollapsed(collapsed);
    localStorage.setItem(contextCollapseKey, String(collapsed));
  };
  tabs.append(collapseButton);
  /** Opening evidence from a citation or a figure control must never land on a folded rail. */
  function revealTab(key, evidence) {
    if (evidence) activateEvidence(evidence);
    setContextCollapsed(false);
    activateTab(key);
    onCatalogReveal?.();
  }
  /** Below 1280px the rail starts folded; a citation opens it in place instead of hiding the value.
      The phone shell is excluded: there the citation's dialog is the whole evidence view. */
  function revealEvidence(evidence = "results") {
    if (window.innerWidth >= 1002 && window.innerWidth < 1280) revealTab("evidence", evidence);
  }
  const knowledgeTabs = el("div", "knowledge-tabs"), knowledge = [];
  sections.business.append(knowledgeTabs);
  for (const [key, title] of [["documents", "业务资料"], ["glossary", "术语库"], ["sql-library", "SQL 库"]]) {
    const panel = el("div"), button = el("button", "ghost", title);
    panel.id = "knowledge-" + key;
    panel.hidden = knowledge.length > 0;
    button.type = "button";
    button.setAttribute("aria-controls", panel.id);
    button.setAttribute("aria-pressed", String(!panel.hidden));
    button.onclick = () => {
      for (const entry of knowledge) {
        entry.panel.hidden = entry.panel !== panel;
        entry.button.setAttribute("aria-pressed", String(entry.panel === panel));
      }
    };
    knowledge.push({ button, panel });
    knowledgeTabs.append(button);
    sections.business.append(panel);
  }
  const businessContext = initBusinessContext({ api, state, panel: knowledge[0].panel, trigger: document.querySelector("#btnBusinessContext") });
  const glossary = initGlossary({ api, state, panel: knowledge[1].panel });
  const sqlLibrary = initSqlLibrary({ api, state, panel: knowledge[2].panel, openResult, openSource,
    onRun: result => { updateBudget(result); void refreshContext(); } });
  const budget = el("div", "budget-strip");
  budget.setAttribute("role", "status");
  document.querySelector("#taskbar").after(budget);
  const revealCatalog = () => { activateTab("catalog"); onCatalogReveal?.(); };
  const catalog = initCatalog({ api, state, panel: sections.catalog, reveal: revealCatalog, onDraft: onCompose,
    openErd: diagrams && ((objects, neighbors) => diagrams.generate({ kind: "erd", objects, neighbors })) });
  catalog.sessionChanged();
  // Evidence: one entry, three panes (results, figures, execution context). The sub-tabs stay
  // visible while each pane scrolls on its own, so a long result list never buries the figures.
  const evidenceTabs = el("div", "evidence-tabs");
  evidenceTabs.setAttribute("role", "group");
  evidenceTabs.setAttribute("aria-label", "证据类型");
  sections.evidence.append(evidenceTabs);
  for (const [key, title] of [["results", "结果"], ["charts", "图表"], ["session", "执行"]] ) {
    const pane = el("div", "evidence-pane");
    pane.id = "evidence-" + key;
    pane.hidden = key !== "results";
    const button = el("button", "ghost");
    button.type = "button";
    button.textContent = title;
    button.setAttribute("aria-controls", pane.id);
    button.setAttribute("aria-pressed", String(key === "results"));
    button.onclick = () => activateEvidence(key);
    evidencePanes[key] = pane;
    evidenceButtons[key] = button;
    evidenceTabs.append(button);
    sections.evidence.append(pane);
  }
  const sessionDetails = el("div", "session-context"),
    datasets = el("div", "result-list"),
    snapshots = el("div", "result-list"),
    timeline = el("div", "evidence-timeline");
  const usageNote = el("p", "muted", "Token / 上下文使用量将在模型响应后更新。");
  const taskDetails = el("div", "execution-details");
  const taskId = el("span"), turn = el("span"), limits = el("span");
  taskId.id = "taskId";
  turn.id = "turnInfo";
  taskDetails.append(taskId, turn, limits);
  evidencePanes.session.append(
    sessionDetails,
    taskDetails,
    usageNote,
    el("h3", "", "工作区数据集"),
    datasets,
    el("h3", "", "本地快照"),
    snapshots,
    el("h3", "", "本次执行记录"),
    timeline,
  );
  const resultList = el("div", "result-list");
  evidencePanes.results.append(resultList);
  const dashboard = el("button", "ghost", "打开图表工作台");
  const chartList = el("div", "result-list");
  evidencePanes.charts.append(dashboard, chartList);
  const diagramList = el("div", "result-list");
  if (diagrams) evidencePanes.charts.append(el("h3", "", "分析图"), diagramList);
  let diagramLookup;
  async function refreshDiagrams(requested = state.sessionId) {
    if (!diagrams || activeTab !== "evidence" || activeEvidence !== "charts" || requested !== state.sessionId) return;
    diagramLookup?.abort();
    if (!requested) { diagramList.replaceChildren(); return; }
    if (diagramList.dataset.session !== requested) {
      diagramList.dataset.session = requested;
      diagramList.replaceChildren(el("p", "muted", "加载分析图…"));
    }
    const controller = new AbortController();
    diagramLookup = controller;
    try {
      const payload = await api(`/v1/sessions/${encodeURIComponent(requested)}/diagrams`, { signal: controller.signal });
      if (controller.signal.aborted || requested !== state.sessionId) return;
      const rows = payload.diagrams.map(artifact => {
        const item = el("button", "result-item");
        item.type = "button";
        item.append(el("strong", "", artifact.title), el("small", "muted", diagramTitle(artifact.kind) + " · " +
          new Date(artifact.created_at).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })));
        item.onclick = () => diagrams.open(artifact.id, requested, artifact.kind);
        return item;
      });
      diagramList.replaceChildren(...(rows.length ? rows : [el("p", "muted", "本会话尚未生成分析图。")]));
    } catch (error) {
      if (!controller.signal.aborted && requested === state.sessionId) diagramList.textContent = error.message;
    }
  }
  let names = new Map(), contextRequest = 0;
  const viewLabels = new Map();
  function setViewLabels(taskId, labels) {
    viewLabels.set(taskId, labels);
    if (results.length) renderResults();
  }
  function visualAction(result, caption = "可视化此结果") {
    const entry = names.get(result.id);
    const action = el("button", "evidence-action visual-result", caption);
    action.type = "button";
    action.setAttribute("aria-label", "可视化此结果 · " + entry.name);
    action.onclick = () => onVisualize(result, entry.name);
    return action;
  }
  function eligibleResults() {
    const completed = new Set(state.turns.filter(t => t.status === "succeeded").map(t => t.id));
    return results.filter(m => onVisualize && m.visualizable && m.sessionId === state.sessionId && completed.has(m.taskId));
  }
  function visualActions(eligible = eligibleResults()) {
    const byId = new Map(eligible.map(m => [m.id, m]));
    for (const row of document.querySelectorAll("#messages .evidence-result[data-result-id], #messages [data-visual-task]")) {
      const choices = row.dataset.visualTask ? eligible.filter(m => m.taskId === row.dataset.visualTask)
        : [byId.get(row.dataset.resultId)].filter(Boolean);
      const key = choices.map(m => m.id).join(",");
      if (key === (row.dataset.visualActions || "")) continue;
      row.dataset.visualActions = key;
      row.querySelector(".visual-result")?.remove();
      if (choices.length === 1) row.append(visualAction(choices[0]));
      if (choices.length > 1) {
        const choose = el("button", "evidence-action visual-result", "选择结果进行可视化");
        choose.type = "button";
        choose.onclick = () => revealEvidence("results");
        row.append(choose);
      }
    }
  }
  function renderResults() {
    const catalog = resultCatalog(results, state.turns, viewLabels);
    names = catalog.names;
    labelEvidence(document.querySelector("#messages"), names);
    const eligible = eligibleResults();
    visualActions(eligible);
    resultList.replaceChildren();
    for (const [group, items] of [...catalog.groups].reverse()) {
      const section = el("section", "result-group");
      section.append(el("h3", "", group));
      for (const m of items) {
        const b = el("button", "result-item");
        b.title = names.get(m.id).name;
        b.append(
          el("strong", "", names.get(m.id).name),
          el(
            "small",
            m.truncated !== "none" ? "warning-text" : "muted",
            `${m.rowCount.toLocaleString()} 行 · ${m.upload ? "上传表格" : m.durationMs + " ms"}${m.truncated !== "none" ? " · 不完整" : ""}${m.lineage || m.lineage_v2 ? " · 本地派生" : ""}`,
          ),
        );
        b.onclick = () => m.business && renderBusinessReport ? showReport(m.id) : openResult(m.id);
        if (eligible.includes(m)) {
          const row = el("div", "visual-result-row");
          row.append(b, visualAction(m, "可视化"));
          section.append(row);
        } else section.append(b);
      }
      resultList.append(section);
    }
    if (!results.length) resultList.append(el("p", "muted", "查询结果将在这里出现"));
  }
  async function refreshContext() {
    const request = ++contextRequest;
    const id = state.sessionId;
    if (!id) {
      results = [];
      artifacts = [];
      resultList.replaceChildren(el("p", "muted", "建立会话或读取历史后查看结果"));
      chartList.replaceChildren();
      return;
    }
    try {
      const [r, a] = await Promise.all([api(`/v1/sessions/${id}/results`), api(`/v1/sessions/${id}/artifacts`)]);
      if (state.sessionId !== id || request !== contextRequest) return;
      results = r.results;
      artifacts = a.artifacts;
      renderResults();
      chartList.replaceChildren();
      for (const a of artifacts) {
        const b = el("button", "result-item", a.title || a.type);
        b.onclick = () => showDashboard(a.id);
        chartList.append(b);
      }
      if (!artifacts.length) chartList.append(el("p", "muted", "图表会保存为可追溯的证据"));
      const snapshotResponse = await api(`/v1/sessions/${id}/snapshots`);
      if (state.sessionId !== id || request !== contextRequest) return;
      snapshots.replaceChildren();
      for (const s of snapshotResponse.snapshots) {
        const line = el("div", "snapshot-item");
        const b = el("button", "result-item", s.name);
        b.title = s.created_at;
        b.onclick = () => openResult(s.result_id);
        const unpin = el("button", "ghost", "取消固定");
        unpin.onclick = async () => {
          try {
            await api(`/v1/sessions/${id}/snapshots/${s.id}`, {
              method: "DELETE",
            });
            void refreshContext();
          } catch (e) {
            unpin.textContent = e.message;
          }
        };
        line.append(b, unpin);
        snapshots.append(line);
      }
      if (!snapshotResponse.snapshots.length) snapshots.append(el("p", "muted", "结果工作台中可固定完整本地结果"));
      datasets.replaceChildren(
        el("p", "muted", state.sessionReady ? "读取工作区…" : "工作区状态需恢复数据库连接后确认"),
      );
      if (state.sessionReady) {
        const d = await api(`/v1/sessions/${id}/datasets`);
        if (state.sessionId !== id || request !== contextRequest) return;
        datasets.replaceChildren();
        for (const item of d.datasets)
          datasets.append(
            el("p", "mono", `${item.name} · ${item.kind} · ${item.status}${item.exists ? "" : " · 不存在"}`),
          );
        if (!d.datasets.length) datasets.append(el("p", "muted", "无工作区数据集（图表与本地分析不需要工作区）"));
      }
    } catch (e) {
      if (state.sessionId !== id || request !== contextRequest) return;
      resultList.textContent = e.message;
    }
  }
  function showReport(id) {
    const dialog = el("dialog", "dashboard-dialog");
    const head = el("header"); const close = el("button", "ghost", "关闭 Esc"); close.onclick = () => dialog.close();
    head.append(el("h2", "", "分析结果"), close);
    if (diagrams) {
      const actions = el("div", "diagram-actions");
      for (const [kind, title] of [["metric", "指标口径图"], ["lineage", "计算链路"]]) {
        const button = el("button", "ghost", title);
        button.type = "button";
        button.onclick = () => diagrams.generate({ kind, target: { type: "result", id } });
        actions.append(button);
      }
      head.insertBefore(actions, close);
    }
    const body = el("div", "business-report-body"); dialog.append(head, body); document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true }); dialog.showModal();
    void renderBusinessReport(body, id);
  }
  async function showDashboard(highlight) {
    const dialog = el("dialog", "dashboard-dialog chart-dashboard");
    dialog.setAttribute("aria-label", "图表工作台");
    const head = el("header", "dashboard-header");
    head.append(el("h2", "", "图表工作台"));
    const close = el("button", "ghost", "关闭 Esc");
    close.type = "button";
    close.onclick = () => dialog.close();
    head.append(close);
    const viewport = el("div", "dashboard-body");
    viewport.setAttribute("role", "region");
    viewport.setAttribute("aria-label", "图表列表");
    viewport.tabIndex = 0;
    const grid = el("div", "dashboard-grid");
    viewport.append(grid);
    dialog.append(head, viewport);
    document.body.append(dialog);

    // Reserve every position before fetching, then fetch the selected chart first without
    // changing the list order. Slow charts above it must not move it back off screen.
    const entries = artifacts.map((artifact) => {
      const holder = el("div", "chart-card dashboard-placeholder");
      holder.setAttribute("aria-busy", "true");
      holder.append(el("div", "cc-title", artifact.title || artifact.type || "图表"), el("p", "cc-note", "正在加载图表…"));
      if (artifact.id === highlight) holder.classList.add("highlight");
      grid.append(holder);
      return { artifact, holder };
    });
    let target = entries.find(({ artifact }) => artifact.id === highlight)?.holder;
    let locating = Boolean(target), frame = null;
    const loading = new AbortController();
    function locateTarget() {
      if (!locating || frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (!locating || !dialog.open || !target?.isConnected) return;
        const inset = parseFloat(getComputedStyle(viewport).paddingTop) || 0;
        viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - inset;
      });
    }
    const layout = new ResizeObserver(locateTarget);
    layout.observe(grid);
    layout.observe(viewport);
    for (const { holder } of entries) layout.observe(holder);
    function stopLocating() {
      locating = false;
      layout.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    }
    // Programmatic scroll events do not count as user intent. Wheel, touch, dragging the
    // scrollbar or keyboard input do, so late network/layout work never fights reading.
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      viewport.addEventListener(type, stopLocating, { passive: true, signal: loading.signal });
    }
    dialog.addEventListener(
      "close",
      () => {
        loading.abort();
        stopLocating();
        dialog.remove();
        document.dispatchEvent(new Event("charts-dispose-check"));
      },
      { once: true },
    );
    dialog.showModal();
    locateTarget();
    const ordered = entries.filter(({ artifact }) => artifact.id === highlight)
      .concat(entries.filter(({ artifact }) => artifact.id !== highlight));
    for (const { artifact, holder } of ordered) {
      try {
        const r = await api(`/v1/artifacts/${artifact.id}`, { signal: loading.signal });
        if (!dialog.open || loading.signal.aborted) return;
        const card = buildChartCard(r.artifact, { showLineage: true });
        if (artifact.id === highlight) {
          card.classList.add("highlight");
          card.tabIndex = -1;
          target = card;
        }
        layout.unobserve(holder);
        holder.replaceWith(card);
        if (locating) layout.observe(card);
        if (target === card && locating) card.focus({ preventScroll: true });
      } catch (e) {
        if (!dialog.open || loading.signal.aborted) return;
        holder.removeAttribute("aria-busy");
        holder.replaceChildren(el("p", "warning-text", "图表加载失败：" + e.message));
      }
      locateTarget();
    }
  }
  dashboard.onclick = () => void showDashboard();
  let budgetState = {};
  function updateUsage(value = {}) {
    const tokens = ["input", "output", "cacheRead", "cacheWrite"].reduce((n, key) => n + (Number(value[key]) || 0), 0);
    usageNote.textContent = `累计 Tokens ${tokens.toLocaleString()}${value.cost != null ? " · 成本 " + value.cost : ""} · 上下文 ${value.context_usage == null ? "暂不可用" : JSON.stringify(value.context_usage).slice(0, 500)}`;
    updateBudget({});
  }
  function updateBudget(value) {
    budgetState = { ...budgetState, ...value };
    const q = budgetState.queries_remaining,
      t = budgetState.turns_remaining;
    const remaining = [q != null && "剩余查询 " + q, t != null && "剩余轮次 " + t];
    limits.textContent = remaining.filter(Boolean).join(" · ");
    const alerts = remaining.filter((line, i) => line && [q, t][i] <= 5);
    budget.textContent = ["源数据只读", ...alerts].join(" · ");
    budget.classList.toggle("low", alerts.length > 0);
  }
  let displayedSession = null;
  function sessionChanged() {
    void refreshDiagrams();
    businessContext.sessionChanged();
    glossary.sessionChanged();
    sqlLibrary.sessionChanged();
    catalog.sessionChanged();
    if (displayedSession !== state.sessionId) {
      timeline.replaceChildren();
      displayedSession = state.sessionId;
      budgetState = {};
      results = []; artifacts = []; names.clear(); viewLabels.clear();
      resultList.replaceChildren(); chartList.replaceChildren();
      usageNote.textContent = "Token / 上下文使用量将在模型响应后更新。";
      updateBudget({});
    }
    const s = state.session,
      c = s?.capabilities ?? {};
    sessionDetails.replaceChildren();
    if (s) {
      for (const [key, value] of [
        ["连接", `${s.engine} / ${s.database}`],
        ["状态", s.status],
        ["源数据权限", `${c.sourceAccess ?? "只读"} · ${c.readOnlyProof ?? "未知"}`],
        ["时区", c.timezone ?? "未指定；请在 SQL 中明确转换"],
        ["工作区", c.workspaceName ?? "未配置"],
        ["查询预算", s.queries ? `${s.queries.used} / ${s.queries.limit}` : "—"],
      ]) {
        const row = el("div", "context-kv");
        row.append(el("span", "muted", key), el("span", "", String(value)));
        sessionDetails.append(row);
      }
      for (const note of [...(c.notes ?? []), ...(c.workspaceNote ? [c.workspaceNote] : [])])
        sessionDetails.append(el("p", "muted", note));
    }
    void refreshContext();
    if (state.session?.queries)
      updateBudget({
        queries_remaining: state.session.queries.limit - state.session.queries.used,
      });
  }
  function toolEvent(type, data) {
    if (type !== "tool_started" && type !== "tool_finished") return;
    let row = [...timeline.children].find((n) => n.dataset.call === data.call_id);
    if (!row) {
      row = el("button", "timeline-item");
      row.dataset.call = data.call_id;
      row.onclick = () => {
        const card = [...document.querySelectorAll(".tool[data-call]")].find((n) => n.dataset.call === data.call_id);
        card?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "center" });
      };
      timeline.prepend(row);
    }
    row.textContent =
      (data.tool ?? row.dataset.name ?? "工具") +
      (type === "tool_started" ? " · 执行中" : ` · ${data.is_error ? "失败" : "完成"} · ${data.duration_ms ?? "—"} ms`);
    if (data.tool) row.dataset.name = data.tool;
    while (timeline.children.length > 60) timeline.lastChild.remove();
  }
  const command = el("dialog", "command-dialog");
  command.setAttribute("aria-label", "命令面板");
  const header = el("header");
  const title = el("h2", "", "命令面板");
  const closeBtn = el("button", "ghost", "关闭");
  closeBtn.type = "button";
  closeBtn.onclick = () => command.close();
  header.append(title, closeBtn);
  const input = el("input");
  input.placeholder = "搜索会话、结果，或输入命令 (ESC 关闭)";
  input.setAttribute("aria-label", "搜索命令");
  const choices = el("div", "command-list");
  command.append(header, input, choices);
  document.body.append(command);
  let commands = [];
  function showChoices() {
    choices.replaceChildren();
    for (const c of commands.filter(c => [c.name, c.search].some(s => s?.toLowerCase().includes(input.value.toLowerCase()))).slice(0, 20)) {
      const b = el("button", "command-item", c.name);
      if (c.needsSession && !state.sessionReady) {
        b.disabled = true;
        b.title = "请先连接数据库";
      }
      b.onclick = () => {
        command.close();
        c.run();
      };
      choices.append(b);
    }
    if (!choices.children.length) {
      const clear = el("button", "command-item", "没有匹配的命令、会话或结果，清除搜索");
      clear.onclick = () => { input.value = ""; showChoices(); input.focus(); };
      choices.append(clear);
    } else if (!state.sessionReady && choices.querySelector?.("button:disabled")) {
      choices.append(el("p", "muted", "连接数据库后可刷新数据目录。"));
    }
  }
  function openCommands() {
    commands = [
      { name: "聚焦提问", run: () => { onCompose?.(); document.querySelector("#goal").focus(); } },
      { name: "打开图表工作台", run: () => void showDashboard() },
      { name: "刷新数据目录", needsSession: true, run: () => { revealCatalog(); catalog.refresh(); } },
      ...(!state.account || state.account.role === "admin" ? [{
        name: "模型配置",
        run: () => document.querySelector("#tabModel").click(),
      }] : []),
      ...state.sessions.map((s) => ({
        name: "会话 · " + sessionTitle(s),
        search: [s.database, s.tasks?.[0]?.goal].filter(Boolean).join(" "),
        run: () => void openSession(s.session_id),
      })),
      ...results.map((r) => ({
        name: "结果 · " + names.get(r.id).group + " · " + names.get(r.id).name,
        search: r.id,
        run: () => openResult(r.id),
      })),
    ];
    input.value = "";
    showChoices();
    command.showModal();
    input.focus();
  }
  input.oninput = showChoices;
  input.onkeydown = (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      choices.querySelector("button:not(:disabled)")?.focus();
    }
    if (e.key === "Enter") {
      e.preventDefault();
      choices.querySelector("button:not(:disabled)")?.click();
    }
  };
  choices.onkeydown = (e) => {
    const items = [...choices.querySelectorAll("button:not(:disabled)")],
      i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }
  };
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (!command.open) openCommands();
    }
  });
  document.querySelector("#btnCommands")?.addEventListener("click", openCommands);
  document.querySelector("#btnTheme")?.addEventListener("click", () => {
    document.documentElement.classList.toggle("dark");
    localStorage.setItem("data-agent-theme", document.documentElement.classList.contains("dark") ? "dark" : "light");
  });
  if (localStorage.getItem("data-agent-theme") === "dark") document.documentElement.classList.add("dark");
  updateBudget({});
  return {
    sessionChanged,
    visualActions,
    setViewLabels,
    refreshContext,
    refreshDiagrams,
    selectEvidence: () => activateTab("evidence"),
    restoreCollapsedContext: () => setContextCollapsed(true),
    revealEvidence,
    updateBudget,
    updateUsage,
    toolEvent,
    saveSqlEvidence: sqlLibrary.saveEvidence,
  };
}
