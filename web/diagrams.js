const titles = {
  erd: "库表关系图", lineage: "计算链路", metric: "指标口径图", timing: "分析耗时", brief: "分析简报",
};
const taskTitles = { lineage: "调用链路", metric: "指标口径", timing: "耗时分析", brief: "分析简报" };

export function taskReportRequests(task) {
  const target = { type: "task", id: task.id };
  const requests = [{ kind: "lineage", target }];
  if (task.analysis_plan || task.glossary_hits?.length || task.business_results?.length ||
      task.clarifications?.length || task.results?.length || task.reused_results?.length || task.recovery_results?.length ||
      task.analysis_review?.limitations?.length || task.artifacts?.length)
    requests.push({ kind: "metric", target });
  if (task.finished_at && (task.started_at || task.execution_ms != null)) requests.push({ kind: "timing", task_id: task.id });
  if (task.status === "succeeded" && task.answer?.trim()) requests.push({ kind: "brief", task_id: task.id });
  return requests;
}

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const button = (text, className = "ghost") => {
  const node = make("button", className, text);
  node.type = "button";
  return node;
};
const endpoint = session => "/v1/sessions/" + encodeURIComponent(session) + "/diagrams";
export const diagramTitle = kind => titles[kind] || "分析图";

function setupBriefFollowUp(parentOrigin) {
  const dialog = document.querySelector(".ask-dialog");
  if (!dialog) return;
  const form = dialog.querySelector("form");
  const area = form.querySelector("textarea");
  const submit = form.querySelector('[type="submit"]');
  const note = form.querySelector(".ask-note");
  const hint = "带上当前段落回到原会话，可编辑后发送。";
  let panel;
  // The preview sandbox disallows form submission. Keep the action in the reader bridge.
  submit.type = "button";
  submit.firstChild.textContent = "带回会话";
  area.maxLength = 4000;

  document.addEventListener("click", event => {
    if (event.target.closest(".ask-button")) panel = event.target.closest(".panel");
    else if (event.target.closest(".ask-floating")) panel = getSelection()?.anchorNode?.parentElement?.closest(".panel");
    else return;
    setTimeout(() => { if (dialog.open) { note.textContent = hint; submit.disabled = false; } }, 0);
  }, true);

  function returnToChat() {
    if (submit.disabled) return;
    const question = area.value.trim();
    if (!question) {
      note.textContent = "请输入问题，或选择上方的一个问题。";
      area.focus();
      return;
    }
    const section = form.querySelector(".ask-where").textContent.trim().slice(0, 160);
    const quote = form.querySelector("blockquote");
    const excerpt = (quote.hidden ? panel?.querySelector(".verdict, .panel-body")?.innerText : quote.textContent) || "";
    submit.disabled = true;
    parent.postMessage({ type: "d4t4gent-brief-follow-up", question, section, excerpt: excerpt.trim().slice(0, 1000) }, parentOrigin);
  }
  submit.addEventListener("click", returnToChat);
  area.addEventListener("keydown", event => {
    if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey) || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    returnToChat();
  }, true);

  window.addEventListener("message", event => {
    if (event.source !== parent || event.origin !== parentOrigin || event.data?.type !== "d4t4gent-brief-follow-up-error") return;
    submit.disabled = false;
    note.textContent = event.data.message;
    area.focus();
  });
}

// Runs inside the opaque-origin sandbox. Only ordinal links are accepted by the parent.
function setupTaskReport(parentOrigin, canAsk) {
  document.documentElement.classList.add("embedded");
  const create = (tag, text) => {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    return el;
  };
  if (!canAsk) document.querySelectorAll("[data-ask]").forEach(node => node.remove());
  const dialog = create("dialog"), title = create("h2"), excerpt = create("p"), area = create("textarea");
  const note = create("p"), buttons = create("div"), back = create("button", "取消"), send = create("button", "带回会话");
  note.className = excerpt.className = "hint";
  note.setAttribute("role", "status");
  buttons.className = "line";
  area.maxLength = 4000;
  area.rows = 4;
  area.placeholder = "输入你的追问…";
  area.setAttribute("aria-label", "追问内容");
  dialog.setAttribute("aria-label", "追问简报");
  buttons.append(back, send);
  dialog.append(title, excerpt, area, note, buttons);
  if (canAsk) document.body.append(dialog);
  back.onclick = () => dialog.close();
  let section;
  send.onclick = () => {
    if (!area.value.trim()) { note.textContent = "请输入追问内容。"; area.focus(); return; }
    send.disabled = true;
    parent.postMessage({ type: "d4t4gent-brief-follow-up", question: area.value.trim(), section, excerpt: excerpt.textContent }, parentOrigin);
  };
  area.onkeydown = event => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) { event.preventDefault(); send.click(); }
  };
  window.addEventListener("message", event => {
    if (event.source !== parent || event.origin !== parentOrigin || event.data?.type !== "d4t4gent-brief-follow-up-error") return;
    send.disabled = false;
    note.textContent = event.data.message;
    area.focus();
  });
  document.addEventListener("click", event => {
    const link = event.target.closest("[data-link]");
    if (link) {
      event.preventDefault();
      parent.postMessage({ type: "d4t4gent-report-link", index: Number(link.dataset.link) }, parentOrigin);
      return;
    }
    const panel = event.target.closest("[data-ask]")?.closest("[data-section]");
    if (!canAsk || !panel) return;
    section = panel.dataset.section.slice(0, 160);
    title.textContent = "追问 · " + section;
    const selection = getSelection();
    const selected = selection?.rangeCount && panel.contains(selection.getRangeAt(0).commonAncestorContainer) && selection.toString().trim();
    excerpt.textContent = (selected || panel.querySelector("p,ul")?.innerText || "").slice(0, 1000);
    note.textContent = "带回原会话后可继续编辑，不会自动发送。";
    send.disabled = false;
    area.value = "";
    dialog.showModal();
    area.focus();
  });
}

function previewDocument(html, theme, enableFollowUp) {
  const sync = `<script>document.addEventListener("DOMContentLoaded",function(){
    const theme="${theme}", root=document.documentElement;
    if (root.dataset.report) {
      root.dataset.theme=theme;
      (${setupTaskReport.toString()})(${JSON.stringify(location.origin)}, ${Boolean(enableFollowUp)});
      return;
    }
    const choice=document.querySelector('[data-theme-choice="'+theme+'"]');
    if (choice) choice.click();
    else if (root.dataset.theme!==theme) document.querySelector("#btn-theme")?.click();
    ${enableFollowUp ? `(${setupBriefFollowUp.toString()})(${JSON.stringify(location.origin)});` : ""}
  });</script>`;
  return html.replace(/<\/body>/i, () => sync + "</body>");
}

export function createDiagramViewer({ api, state, authHeaders, openResult, openRef, renderChart, onCreated, onFollowUp }) {
  let current;
  function launch(session, kind, load, choices) {
    if (!session) return;
    current?.close();
    const origin = document.activeElement;
    const dialog = make("dialog", "diagram-viewer");
    current = dialog;
    const head = make("header", "diagram-header");
    const heading = make("h2", "", diagramTitle(kind));
    heading.id = "diagram-title";
    dialog.setAttribute("aria-labelledby", heading.id);
    const topActions = make("div", "diagram-actions");
    const exportButton = button("下载 HTML"), close = button("关闭");
    exportButton.hidden = true;
    topActions.append(exportButton, close);
    head.append(heading, topActions);
    if (choices?.length > 1) {
      const nav = make("div", "report-nav");
      nav.setAttribute("role", "group");
      nav.setAttribute("aria-label", "本轮分析详情");
      heading.className = "report-heading";
      heading.textContent = "本轮分析详情";
      for (const request of choices) {
        const item = button(taskTitles[request.kind]);
        item.setAttribute("aria-pressed", String(request.kind === kind));
        item.autofocus = request.kind === kind;
        item.onclick = () => {
          if (kind === request.kind) return;
          kind = request.kind;
          for (const other of nav.children) other.setAttribute("aria-pressed", String(other === item));
          load = signal => create(request, session, signal);
          void show();
        };
        nav.append(item);
      }
      head.insertBefore(nav, topActions);
    }
    const main = make("div", "diagram-workspace");
    const stage = make("div", "diagram-stage");
    const evidence = make("details", "diagram-evidence");
    evidence.hidden = true;
    const status = make("div", "diagram-state");
    status.setAttribute("role", "status");
    const retry = button("重试");
    main.append(stage, evidence);
    dialog.append(head, main);
    document.body.append(dialog);
    close.onclick = () => dialog.close();
    let run, afterClose;
    dialog.addEventListener("close", () => {
      run?.abort();
      dialog.remove();
      if (current === dialog) current = undefined;
      if (afterClose) afterClose();
      else if (origin?.isConnected) origin.focus({ preventScroll: true });
    }, { once: true });
    dialog.showModal();

    function openChart(chartId) {
      const figure = make("dialog", "diagram-figure");
      figure.setAttribute("aria-label", "来源图表");
      const header = make("header", "diagram-header"), dismiss = button("关闭");
      header.append(make("h2", "", "来源图表"), dismiss);
      const content = make("div", "diagram-figure-content");
      figure.append(header, content);
      document.body.append(figure);
      dismiss.onclick = () => figure.close();
      figure.addEventListener("close", () => figure.remove(), { once: true });
      figure.showModal();
      void renderChart(content, chartId);
    }

    function evidencePanel(artifact) {
      evidence.replaceChildren(make("summary", "", "来源与说明"));
      const content = make("div", "diagram-evidence-content");
      if (artifact.notes?.length) {
        const list = make("ul", "diagram-notes");
        for (const note of artifact.notes) list.append(make("li", "", note));
        content.append(list);
      }
      const actions = make("div", "diagram-links");
      for (const link of artifact.links ?? []) {
        const item = button(link.label);
        item.onclick = () => {
          if (link.type === "result") return void openResult(link.id);
          if (link.type === "ref") return void openRef(link.id);
          if (link.type === "chart") openChart(link.id);
        };
        actions.append(item);
      }
      const source = button("下载生成数据");
      source.onclick = () => void download("source", source, artifact);
      actions.append(source);
      content.append(actions);
      evidence.append(content);
      evidence.hidden = false;
    }

    async function file(kind, artifact, signal) {
      const response = await fetch(endpoint(session) + "/" + encodeURIComponent(artifact.id) + "/" + kind,
        { headers: authHeaders(), signal });
      if (!response.ok) throw new Error(response.status === 401 ? "登录已失效，请重新登录。" : "文件不可用，请重试。");
      return response;
    }

    async function download(kind, control, artifact) {
      const signal = run?.signal;
      const label = control.textContent;
      control.disabled = true;
      try {
        const response = await file(kind, artifact, signal);
        const url = URL.createObjectURL(await response.blob());
        const link = make("a");
        link.href = url;
        link.download = `${artifact.title}-${artifact.id.slice(4, 12)}.${kind === "html" ? "html" : "json"}`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      } catch (error) {
        if (!signal?.aborted) control.textContent = error.message;
        return;
      } finally {
        control.disabled = false;
      }
      control.textContent = label;
    }

    async function show() {
      run?.abort();
      exportButton.hidden = evidence.hidden = true;
      evidence.open = false;
      exportButton.disabled = false;
      exportButton.textContent = "下载 HTML";
      const sessionRun = new AbortController(), signal = sessionRun.signal;
      run = sessionRun;
      status.replaceChildren(make("span", "diagram-spinner"), make("p", "", "正在整理记录…"));
      stage.replaceChildren(status);
      stage.setAttribute("aria-busy", "true");
      try {
        const artifact = await load(signal);
        if (signal.aborted) return;
        const title = artifact.title || diagramTitle(artifact.kind);
        if (!(choices?.length > 1)) heading.textContent = title;
        evidencePanel(artifact);
        const response = await file("html", artifact, signal);
        const html = await response.text();
        if (signal.aborted) return;
        const frame = make("iframe", "diagram-frame");
        frame.title = title;
        frame.setAttribute("sandbox", "allow-scripts allow-downloads");
        frame.referrerPolicy = "no-referrer";
        const theme = document.documentElement.classList.contains("dark") ? "dark" : "light";
        frame.style.colorScheme = theme;
        frame.addEventListener("load", () => {
          if (signal.aborted) return;
          stage.removeAttribute("aria-busy");
          status.remove();
          frame.classList.add("ready");
        }, { once: true });
        const enableFollowUp = artifact.kind === "brief" && Boolean(onFollowUp);
        window.addEventListener("message", event => {
          if (!dialog.open || current !== dialog || event.source !== frame.contentWindow || event.origin !== "null") return;
          if (event.data?.type === "d4t4gent-report-link") {
            const index = event.data.index;
            if (!Number.isInteger(index) || index < 0 || index >= (artifact.links?.length ?? 0)) return;
            const link = artifact.links[index];
            if (link.type === "result") return void openResult(link.id);
            if (link.type === "ref") return void openRef(link.id);
            if (link.type === "chart") openChart(link.id);
            return;
          }
          if (!enableFollowUp) return;
          const { type, question, section, excerpt } = event.data || {};
          if (type !== "d4t4gent-brief-follow-up" || typeof question !== "string" || !question.trim() || question.length > 4000 ||
            typeof section !== "string" || section.length > 160 || typeof excerpt !== "string" || excerpt.length > 1000) return;
          const result = onFollowUp({ session, question, section, excerpt });
          if (typeof result === "function") {
            afterClose = result;
            dialog.close();
          } else frame.contentWindow.postMessage({ type: "d4t4gent-brief-follow-up-error", message: result }, "*");
        }, { signal });
        frame.srcdoc = previewDocument(html, theme, enableFollowUp);
        stage.append(frame);
        exportButton.hidden = false;
        exportButton.onclick = () => void download("html", exportButton, artifact);
      } catch (error) {
        if (signal.aborted) return;
        stage.removeAttribute("aria-busy");
        status.replaceChildren(make("p", "", error.message), retry);
      }
    }
    retry.onclick = () => void show();
    void show();
  }

  async function create(request, session, signal) {
    const { artifact } = await api(endpoint(session), { method: "POST", body: request, signal });
    if (!signal.aborted) onCreated?.(session);
    return artifact;
  }
  function generate(request, session = state.sessionId, choices) {
    launch(session, request.kind, signal => create(request, session, signal), choices);
  }
  function open(id, session = state.sessionId, kind) {
    launch(session, kind, async signal => (await api(endpoint(session) + "/" + encodeURIComponent(id), { signal })).artifact);
  }
  function attachTask(host, task, session = state.sessionId) {
    if (!task?.id || !session || host.querySelector(".task-diagram-actions")) return;
    const actions = make("div", "task-diagram-actions");
    const choices = taskReportRequests(task);
    for (const request of choices) {
      const item = button(taskTitles[request.kind]);
      item.dataset.report = request.kind;
      item.onclick = () => generate(request, session, choices);
      actions.append(item);
    }
    for (const [index, id] of (task.diagrams || []).entries()) {
      const item = button(task.diagrams.length === 1 ? "查看生成的分析图" : "查看分析图 " + (index + 1));
      item.onclick = () => open(id, session);
      actions.append(item);
    }
    if (actions.children.length) host.append(actions);
  }
  return { generate, open, attachTask };
}
