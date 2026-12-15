// Chat-only controls. Operator configuration remains in model-manager.js.
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** Tokens are current context occupancy, never cumulative session/task usage. */
export function contextSwitchWarning(agent = {}, target = {}) {
  const usage = agent.context_usage;
  const tokens = typeof usage?.tokens === "number" && Number.isFinite(usage.tokens) ? usage.tokens : null;
  const current = Number(agent.context_window || usage?.contextWindow) || null;
  const limit = Number(target.context_window) || null;
  const smaller = current && limit && limit < current;
  const percent = tokens !== null && limit ? tokens / limit * 100 : null;
  if (!smaller && !(percent !== null && percent >= 80)) return null;
  const format = (n) => n === null ? "未知" : n.toLocaleString();
  return `当前模型上下文容量：${format(current)} tokens\n目标模型上下文容量：${format(limit)} tokens\n当前上下文用量：${format(tokens)} tokens${percent === null ? "（暂不可准确估算）" : `（目标容量的 ${percent.toFixed(1)}%）`}\n\n` +
    (percent !== null && percent >= 100 ? "当前上下文已达到或超过目标容量，下一次请求可能自动压缩历史或失败。" :
      percent !== null && percent >= 80 ? "切换后上下文接近上限，加上新问题及输出预留，可能触发历史压缩。" :
        "目标模型的上下文容量较小，后续可能更早触发历史压缩。") +
    "\n用量为最近的上下文估算，不是累计 Tokens；切换不会删除原始对话。";
}

const compactTokens = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** Thinking levels in pi's order, with the wording the console already uses for reasoning. */
const THINKING_CHOICES = [
  { id: "off", label: "关闭推理" },
  { id: "minimal", label: "最低限度推理" },
  { id: "low", label: "低强度推理" },
  { id: "medium", label: "中等强度推理" },
  { id: "high", label: "高强度推理" },
  { id: "xhigh", label: "极高强度推理" },
  { id: "max", label: "最大强度推理" },
];

export function renderContextMeter(root, agent) {
  root.hidden = !agent;
  if (!agent) return;
  const bar = root.querySelector("progress");
  const label = root.querySelector(".context-meter-value");
  const status = root.querySelector(".context-meter-status");
  const usage = agent.context_usage;
  const tokens = Number.isFinite(usage?.tokens) && usage.tokens >= 0 ? usage.tokens : null;
  const limit = [usage?.contextWindow, agent.context_window].find((n) => Number.isFinite(n) && n > 0);
  const ratio = tokens !== null && limit ? tokens / limit : null;
  root.dataset.nearLimit = String(ratio !== null && ratio >= 0.8);
  bar.hidden = ratio === null;
  if (ratio !== null) {
    bar.max = limit;
    bar.value = Math.min(tokens, limit);
    bar.setAttribute("aria-valuetext", `${tokens.toLocaleString()} / ${limit.toLocaleString()} tokens`);
  }
  label.textContent = limit ? `${tokens === null ? "—" : compactTokens.format(tokens)} / ${compactTokens.format(limit)}` : "用量待更新";
  root.title = (ratio === null ? "上下文用量待更新" : `${tokens.toLocaleString()} / ${limit.toLocaleString()} tokens（${(ratio * 100).toFixed(1)}%）`) +
    "。Pi 估算的当前模型上下文，不是累计用量；旧对话会自动摘要，原始记录不变。";
  status.textContent = agent.context_compacting ? "压缩中…" : "";
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return; } catch { /* HTTP / denied clipboard */ }
  const previous = document.activeElement;
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange()) : [];
  const input = el("textarea", "clipboard-fallback");
  input.value = text;
  document.body.append(input);
  try {
    input.focus(); input.select();
    if (!document.execCommand("copy")) throw new Error("复制失败，请手动选择文字复制");
  } finally {
    input.remove(); previous?.focus({ preventScroll: true });
    if (selection) { selection.removeAllRanges(); for (const range of ranges) selection.addRange(range); }
  }
}

export function replySummary(source) {
  return String(source || "").replace(/(?:art_[a-z0-9]{8,32}#(?:cell\[[^\]\s]*\]|row=\d+)|res_[a-z0-9]{8,40}#row=\d+&col=\d+)/g, "")
    .replace(/\*\*([^*\n]+)\*\*|(?<!\d)\*([^*\n]+)\*|\x60([^\x60\n]+)\x60/g, (_, bold, emphasis, code) => bold || emphasis || code)
    .replace(/^#{1,6}\s+/gm, "").replace(/[（(]\s*(?:(?:数据)?(?:来源|依据)[：:]\s*)?[、,，;；\s]*[)）]/g, "")
    .replace(/\s+/g, " ").trim().slice(0, 180);
}

export function initChatComposer({ api, state, context, attachments, applySession, onError, onOfflineModelSaved, isOpening = () => false }) {
  const $ = (id) => document.getElementById(id);
  const goal = $("goal"), messages = $("messages"), chip = $("btnModelChip");
  const sources = new WeakMap();
  const drafts = new Map();
  // Requests can finish after a different session (or account) has opened.
  const failed = new Map();
  const restored = new Map();
  const recovery = $("submissionRecovery");
  const append = $("appendSubmission");
  function restoreSubmission(manual) {
    const id = state.sessionId;
    const queue = failed.get(id);
    if (!queue?.length || reply || state.pendingQuestion || isOpening() || editing) return;
    const item = queue[0];
    if (!manual) {
      if (item.offered) return;
      item.offered = true;
      if (goal.value || attachments?.files.length || context.request()?.reply_to) return;
    }
    const merged = [goal.value, item.text].filter(Boolean).join("\n\n");
    if (merged.length > goal.maxLength) {
      $("submissionMessage").textContent = "合并后超过字数限制，请先缩短当前草稿。";
      return;
    }
    const files = [...(attachments?.files || []), ...item.files];
    const issue = attachments?.check(files);
    if (issue) {
      $("submissionMessage").textContent = issue;
      return;
    }
    if (!context.restore(item.selections)) {
      $("submissionMessage").textContent = "引用内容冲突，请先处理当前草稿再恢复原问题。";
      return;
    }
    goal.value = merged;
    attachments?.replace(files);
    queue.shift();
    if (!queue.length) failed.delete(id);
    restored.set(id, item.rejected);
    resize();
    return true;
  }
  append.onclick = () => { if (restoreSubmission(true)) update(); goal.focus(); };
  let displayedSession;
  let draftOwner;
  let pendingDraft;
  const restore = $("restoreDraft");
  restore.onclick = () => {
    if (!pendingDraft || reply || state.pendingQuestion || isOpening()) return;
    const merged = [goal.value, pendingDraft.value].filter(Boolean).join("\n\n");
    if (merged.length > goal.maxLength) return onError("合并后超过字数限制，请先缩短当前草稿。");
    const files = [...(attachments?.files || []), ...pendingDraft.files];
    const issue = attachments?.check(files);
    if (issue) return onError(issue);
    attachments?.replace(files);
    goal.value = merged;
    pendingDraft = undefined;
    restore.hidden = true;
    goal.dispatchEvent(new Event("input", { bubbles: true }));
    goal.focus();
  };
  let reply;
  let previousFiles = [];
  let editing = false, previousDraft = "", switching = false, submitting = false, opening = 0, thinking = false;
  let catalog = [], scope = "enabled", stars = new Set();
  // Favourites live in browser storage, so they are keyed by account like the asset pins.
  const prefsKey = () => state.account ? "data-agent-model-prefs:" + encodeURIComponent(state.account.username) : "data-agent-model-prefs";
  const loadStars = () => { try { stars = new Set(JSON.parse(localStorage.getItem(prefsKey()) || "[]")); } catch { stars = new Set(); } };
  loadStars();
  const key = (provider, model) => JSON.stringify([provider, model]);
  const popover = $("modelPopover"), search = $("modelSearch"), list = $("modelChoices");
  const thinkChip = $("btnThinking"), thinkPopover = $("thinkingPopover"), thinkList = $("thinkingChoices"), thinkNote = $("thinkingNote");
  const dialog = $("modelConfirm");
  const confirmText = $("modelConfirmText");
  const confirmOk = $("btnModelConfirm");
  const closePicker = () => { opening++; popover.hidden = true; chip.setAttribute("aria-expanded", "false"); };
  const closeThinking = () => { thinkPopover.hidden = true; thinkChip.setAttribute("aria-expanded", "false"); };
  function resize() {
    goal.style.height = "auto";
    goal.style.height = Math.min(200, Math.max(32, goal.scrollHeight)) + "px";
  }
  function clearEditing(restore = false) {
    if (restore && editing) {
      goal.value = previousDraft;
      attachments?.replace(previousFiles);
    }
    previousFiles = [];
    editing = false; previousDraft = "";
    $("composerEditing").hidden = true;
    resize();
  }
  function syncReply() {
    const id = state.pendingQuestion === state.clarificationInput ? state.clarificationInput : null;
    if (reply && (reply.id !== id || reply.session !== state.sessionId)) {
      goal.value = reply.draft;
      reply = undefined;
      resize();
    }
    if (id && !reply) {
      reply = { id, session: state.sessionId, draft: goal.value };
      goal.value = "";
      resize();
    }
    goal.placeholder = reply ? "补充或纠正本次分析…" : state.sessionReady ? "提问，@ 引用表" : "先写问题，连接后发送";
    goal.maxLength = reply ? 2000 : 20000;
    goal.readOnly = Boolean(reply && state.clarificationSending === reply.id);
    $("composerEditing").hidden = Boolean(reply) || !editing;
    $("composerClarifying").hidden = !reply;
    return Boolean(reply);
  }
  const canChoose = () => Boolean(state.sessionId) && !state.taskId && !switching && !submitting && !isOpening();
  // Changing strength touches the session's next request only, so it follows the model chip's rules.
  const canThink = () => canChoose() && !thinking;
  /** The chip shows the session's effective level: what pi will actually send, not the console default. */
  function renderThinkingChip(agent) {
    const level = agent?.thinking_level;
    $("modelThinking").textContent = level ? "思考 · " + level : "思考";
    thinkChip.disabled = !canThink();
    thinkChip.title = !state.sessionId ? "先打开或新建会话，再调整思考强度"
      : state.taskId ? "分析运行中，结束后可调整思考强度"
      : "调整当前会话的思考强度，不影响其他会话或控制台默认";
  }
  function renderThinkingChoices() {
    const agent = state.session?.agent;
    const current = agent?.thinking_level;
    // Offer only what the model declares (the server clamps anyway); keep the active level visible.
    const supported = Array.isArray(agent?.thinking_levels) ? agent.thinking_levels : null;
    const choices = supported ? THINKING_CHOICES.filter((choice) => supported.includes(choice.id) || choice.id === current) : THINKING_CHOICES;
    thinkList.replaceChildren(...choices.map((choice) => {
      const selected = choice.id === current;
      const row = el("button", "thinking-option");
      row.type = "button";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(selected));
      row.append(el("span", "thinking-option-id", (selected ? "\u2713 " : "") + choice.id),
        el("span", "thinking-option-label", choice.label));
      row.onclick = () => void chooseThinking(choice.id);
      return row;
    }));
  }
  async function chooseThinking(level) {
    if (!canThink()) return;
    if (level === state.session?.agent?.thinking_level) { closeThinking(); return; }
    const id = state.sessionId;
    const stillViewing = () => state.sessionId === id && !isOpening();
    closeThinking(); thinking = true; update();
    try {
      const result = await api(`/v1/sessions/${encodeURIComponent(id)}/thinking`, { method: "POST", body: { level } });
      if (!stillViewing()) return;
      applySession(result.session);
      const effective = result.session?.agent?.thinking_level;
      // pi clamps to what the model declares; say so instead of silently showing a different level.
      if (effective && effective !== level) onError(`模型不支持 ${level}，当前会话已使用 ${effective}。`);
    } catch (error) { if (stillViewing()) onError("思考强度调整失败：" + error.message); }
    finally { thinking = false; update(); }
  }
  function update() {
    const replying = syncReply();
    restore.hidden = !pendingDraft || Boolean(state.pendingQuestion);
    context.update(!state.sessionId || !state.sessionReady || Boolean(state.taskId) || switching || submitting || isOpening());
    restoreSubmission(false);
    const blocked = attachments?.update({ opening: isOpening(), submitting });
    const queued = failed.has(state.sessionId);
    recovery.hidden = Boolean(state.failedSession || state.pendingQuestion) || (!queued && !restored.has(state.sessionId));
    append.hidden = !queued;
    append.disabled = editing || isOpening();
    if (!recovery.hidden) {
      const message = queued
        ? (failed.get(state.sessionId)[0].rejected ? "提交未通过检查，已保留原问题。" : "上次提交未确认，已在本页保留原问题。")
        : (restored.get(state.sessionId) ? "问题已恢复，请按上方提示调整后再发送。" : "上次提交未确认，问题已恢复。请核对会话后再发送。");
      if ($("submissionMessage").textContent !== message) $("submissionMessage").textContent = message;
    }
    chip.disabled = !canChoose();
    $("btnResumeModel").disabled = chip.disabled;
    $("btnReconnect").disabled = switching || Boolean(state.taskId) || isOpening();
    $("modelPickerNote").textContent = state.sessionReady ? "仅切换当前会话 · 凭证在模型管理中配置" : "为当前会话保存模型，恢复分析后生效";
    chip.title = state.taskId ? "分析运行中，结束后可切换模型" : !state.sessionReady ? "为这条历史会话选择恢复时使用的模型" : "切换当前会话模型，不影响其他会话或全局默认";
    const agent = state.session?.agent;
    $("modelChipName").textContent = switching ? "切换中…" : agent?.model || "选择模型";
    $("modelChipProvider").textContent = agent?.provider || "";
    renderThinkingChip(agent);
    renderContextMeter($("modelContext"), agent);
    messages.classList.toggle("task-running", Boolean(state.taskId));
    $("btnSend").hidden = Boolean(state.taskId) && !replying;
    $("btnSend").disabled = switching || submitting || isOpening() || (replying
      ? !state.taskId || goal.readOnly || !goal.value.trim()
      : blocked || !state.sessionReady || Boolean(state.taskId) || !goal.value.trim());
    $("btnCancel").hidden = !state.taskId;
    const steer = $("btnSteer");
    steer.hidden = !state.taskId || Boolean(state.pendingQuestion);
    steer.disabled = steer.hidden || switching || submitting || isOpening() || state.steeringTaskId === state.taskId;
    $("btnCancel").textContent = state.pendingQuestion ? "取消分析" : "■ 停止";
  }
  function sessionChanged() {
    const owner = state.account?.username ?? "";
    if (draftOwner !== undefined && draftOwner !== owner) {
      drafts.clear();
      failed.clear();
      restored.clear();
      displayedSession = undefined;
      pendingDraft = undefined;
      goal.value = previousDraft = "";
      previousFiles = [];
      attachments?.replace([]);
      reply = undefined;
      editing = false;
    }
    draftOwner = owner;
    if (displayedSession !== state.sessionId) {
      const wasBound = Boolean(displayedSession);
      const files = attachments?.files || [];
      if (displayedSession) drafts.set(displayedSession, { value: reply?.draft ?? goal.value, files, editing, previousDraft, previousFiles, pendingDraft });
      reply = undefined;
      displayedSession = state.sessionId;
      const draft = drafts.get(displayedSession);
      drafts.delete(displayedSession);
      // A draft written before connection has no session key yet. Never replace a saved draft.
      const incoming = displayedSession && !wasBound ? { value: goal.value, files } : undefined;
      const saved = draft?.value || draft?.files.length || draft?.editing;
      pendingDraft = draft?.pendingDraft;
      if (saved && (incoming?.files.length || (incoming?.value && incoming.value !== draft.value))) pendingDraft = incoming;
      const active = saved ? draft : incoming;
      goal.value = active?.value || "";
      attachments?.replace(active?.files || []);
      editing = draft?.editing || false;
      previousDraft = draft?.previousDraft || "";
      previousFiles = draft?.previousFiles || [];
      $("composerEditing").hidden = !editing;
      closePicker();
      closeThinking();
      if (dialog.open) dialog.close("cancel");
      resize();
    }
    update();
  }
  function showReplyLabel(body, source) {
    if (!source) return;
    const tag = el("div", "sent-reply", "↩ 回复 · " + replySummary(source));
    tag.title = tag.textContent;
    body.before(tag);
  }
  function attachMessage(body, who, options = {}) {
    if (options.replyExcerpt) showReplyLabel(body, options.replyExcerpt);
    if (options.text !== undefined) { sources.set(body, options.text); body.textContent = options.text; }
    const wrap = body.closest(".msg");
    if (options.taskId) wrap.dataset.taskId = options.taskId;
    const actions = el("div", "msg-actions");
    actions.setAttribute("aria-label", "消息操作");
    const copy = el("button", "ghost", "复制"); copy.type = "button"; copy.dataset.messageAction = "copy";
    actions.append(copy);
    if (who === "user") {
      attachments?.showSent(body, options.attachments);
      const edit = el("button", "ghost", "编辑重发"); edit.type = "button"; edit.dataset.messageAction = "edit";
      edit.title = "将原文放入输入框，发送时追加为新消息";
      actions.append(edit);
    } else if (who === "assistant") {
      const replyButton = el("button", "ghost message-reply", "↩");
      replyButton.type = "button"; replyButton.dataset.messageAction = "reply";
      replyButton.title = "回复这条回答"; replyButton.setAttribute("aria-label", replyButton.title);
      replyButton.hidden = !options.taskId || !options.text?.trim();
      actions.append(replyButton);
    }
    wrap.append(actions);
  }
  messages.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-message-action], .code-copy");
    if (!button) return;
    const body = button.closest(".msg")?.querySelector(":scope > .body");
    const text = button.matches(".code-copy") ? button.closest(".code-block").querySelector("pre code").textContent : sources.get(body) ?? body.textContent;
    if (button.dataset.messageAction === "reply") {
      if (state.pendingQuestion || submitting || isOpening()) return;
      if (editing) clearEditing();
      const prose = body.querySelector(".answer-prose")?.cloneNode(true);
      prose?.querySelectorAll(".citation,.code-copy").forEach(node => node.remove());
      const summary = prose && [...prose.children].map(node => node.textContent).join(" ").trim();
      context.setQuote(body.closest(".msg").dataset.taskId, summary || replySummary(text) || "原回答");
    } else if (button.dataset.messageAction === "edit") {
      if (reply) { goal.focus(); return; }
      // Running work is unaffected: only the draft changes, never steer/cancel/rewrite.
      if (((goal.value && goal.value !== text) || attachments?.files.length) && !window.confirm("输入框已有草稿，是否用这条消息替换？取消编辑时可以恢复原草稿。")) return;
      context.setQuote();
      if (!editing) {
        previousDraft = goal.value;
        previousFiles = attachments?.files || [];
      }
      attachments?.replace([]);
      editing = true; goal.value = text;
      $("composerEditing").hidden = false;
      resize(); update(); goal.focus(); goal.setSelectionRange(goal.value.length, goal.value.length);
    } else {
      const label = button.textContent;
      try { await copyText(text); button.textContent = "已复制"; }
      catch (error) { button.textContent = "复制失败"; onError(error.message); }
      setTimeout(() => { if (button.isConnected) button.textContent = label; }, 1600);
    }
  });
  $("btnEditCancel").onclick = () => { clearEditing(true); update(); goal.focus(); };
  goal.addEventListener("input", () => { restored.delete(state.sessionId); resize(); update(); });
  goal.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey && !event.altKey) { event.preventDefault(); $("btnSend").click(); }
    if (event.key === "Escape" && editing && !reply) { event.preventDefault(); clearEditing(true); update(); }
  });
  // Existing quick prompts/catalog insertion write .value directly.
  goal.addEventListener("focus", resize);
  function renderChoices() {
    list.replaceChildren();
    const query = search.value.trim().toLowerCase();
    const agent = state.session?.agent || {};
    for (const channel of catalog) {
      const models = channel.models.filter((model) => (scope === "all" || model.enabled || stars.has(key(channel.id, model.id))) &&
        `${channel.name} ${channel.id} ${model.name} ${model.id}`.toLowerCase().includes(query));
      if (!models.length) continue;
      list.append(el("div", "model-group", channel.name + (channel.ready ? "" : " · 待配置凭证")));
      models.sort((a, b) => Number(stars.has(key(channel.id, b.id))) - Number(stars.has(key(channel.id, a.id))));
      for (const model of models) {
        const row = el("div", "model-option-row");
        const selected = agent.provider === channel.id && agent.model === model.id;
        row.classList.toggle("selected", selected);
        const option = el("button", "model-option", (selected ? "✓ " : "") + (model.name || model.id));
        option.type = "button";
        option.setAttribute("role", "option"); option.setAttribute("aria-selected", String(selected));
        option.disabled = !channel.ready;
        option.title = `${channel.id} / ${model.id} · 上下文 ${model.context_window?.toLocaleString() || "未知"}${channel.ready ? "" : " · 请先在模型管理配置凭证"}`;
        option.onclick = () => void choose(channel.id, model);
        const star = el("button", "model-star", stars.has(key(channel.id, model.id)) ? "★" : "☆");
        star.type = "button"; star.title = "收藏模型";
        star.setAttribute("aria-label", "收藏 " + model.id); star.setAttribute("aria-pressed", String(stars.has(key(channel.id, model.id))));
        star.onclick = () => {
          const id = key(channel.id, model.id);
          if (stars.has(id)) stars.delete(id); else stars.add(id);
          try { localStorage.setItem(prefsKey(), JSON.stringify([...stars])); } catch { /* optional */ }
          renderChoices();
        };
        row.append(option, star); list.append(row);
      }
    }
    if (!list.children.length) list.append(el("p", "muted", "没有匹配的模型"));
  }
  function confirmSwitch(message) {
    confirmText.textContent = message;
    dialog.returnValue = "cancel";
    dialog.showModal();
    return new Promise((resolve) => { dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true }); });
  }
  confirmOk.onclick = () => dialog.close("confirm");
  $("btnModelConfirmCancel").onclick = () => dialog.close("cancel");
  async function choose(provider, model) {
    const id = state.sessionId;
    if (!canChoose()) return;
    if (state.sessionReady && state.session?.agent?.provider === provider && state.session?.agent?.model === model.id) { closePicker(); return; }
    const stillViewing = () => state.sessionId === id && !isOpening();
    closePicker(); switching = true; update();
    try {
      // Refresh occupancy before comparison (another task/tab may have changed it).
      const { session } = await api(`/v1/sessions/${encodeURIComponent(id)}`);
      if (!stillViewing()) return;
      const warning = contextSwitchWarning(session.agent, model);
      if (warning && !(await confirmSwitch(warning))) return;
      if (!stillViewing()) return;
      const result = await api(`/v1/sessions/${encodeURIComponent(id)}/model`, { method: "POST", body: { provider, modelId: model.id } });
      if (stillViewing()) {
        applySession(result.session);
        if (result.session.status !== "ready") onOfflineModelSaved?.();
      }
    } catch (error) { if (stillViewing()) onError("模型切换失败：" + error.message); }
    finally {
      switching = false;
      update();
      if (stillViewing() && chip.getClientRects().length) chip.focus({ preventScroll: true });
    }
  }
  let modelOrigin;
  async function openModelPicker(origin = chip) {
    if (!canChoose()) return;
    modelOrigin = origin;
    if (!popover.hidden) { search.focus(); return; }
    const version = ++opening;
    loadStars();
    catalog = [];
    popover.hidden = false; chip.setAttribute("aria-expanded", "true");
    search.value = ""; list.replaceChildren(el("p", "muted", "读取模型…")); search.focus();
    try {
      const data = await api(`/v1/sessions/${encodeURIComponent(state.sessionId)}/models`);
      if (version !== opening) return;
      catalog = data.channels; renderChoices();
    } catch (error) { if (version === opening) list.replaceChildren(el("p", "warning-text", error.message)); }
  }
  chip.onclick = () => popover.hidden ? openModelPicker() : closePicker();
  search.oninput = renderChoices;
  for (const button of popover.querySelectorAll("[data-model-scope]")) button.onclick = () => {
    scope = button.dataset.modelScope;
    for (const tab of popover.querySelectorAll("[data-model-scope]")) tab.setAttribute("aria-pressed", String(tab === button));
    renderChoices(); search.focus();
  };
  popover.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closePicker();
      const nested = $("analysisSettings").dataset.open === "true";
      (nested || !modelOrigin?.isConnected ? chip : modelOrigin).focus({ preventScroll: true });
      return;
    }
    const items = [...list.querySelectorAll('[role="option"]:not(:disabled)')];
    if (!items.length) return;
    const current = items.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault(); items[(current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
    } else if (event.key === "Enter" && document.activeElement === search) { event.preventDefault(); items[0].click(); }
  });
  document.addEventListener("click", (event) => { if (!event.target.closest(".model-picker, #btnResumeModel")) closePicker(); });
  thinkChip.onclick = () => {
    if (!thinkPopover.hidden) { closeThinking(); return; }
    if (!canThink()) return;
    closePicker();
    renderThinkingChoices();
    const agent = state.session?.agent;
    const model = agent?.model ? (agent.provider ? agent.provider + "/" : "") + agent.model : "当前模型";
    thinkNote.textContent = model + " · 只影响当前会话；不支持的档位会被收敛，新建会话沿用控制台默认。";
    thinkPopover.hidden = false; thinkChip.setAttribute("aria-expanded", "true");
    thinkList.querySelector('[role="option"][aria-selected="true"]')?.focus({ preventScroll: true });
  };
  thinkPopover.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); closeThinking(); thinkChip.focus({ preventScroll: true }); return; }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...thinkList.querySelectorAll('[role="option"]')];
    if (!items.length) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement);
    items[(current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
  });
  document.addEventListener("click", (event) => { if (!event.target.closest(".thinking-picker")) closeThinking(); });
  update(); resize();
  return {
    update, busy: () => switching || submitting || isOpening(), sessionChanged, resize, attachMessage, openModelPicker,
    discardDraft(id) {
      drafts.delete(id);
      failed.delete(id);
      restored.delete(id);
    },
    draftFollowUp({ session, section, excerpt, question }) {
      if (session !== state.sessionId || isOpening()) return "请先打开这份简报所属的会话。";
      if (state.pendingQuestion) return "当前分析正在等待你的确认。完成确认后可继续追问简报。";
      if (submitting) return "正在发送上一条消息，请稍后再试。";
      const followUp = [`关于分析简报${section ? `的「${section}」` : ""}：`, excerpt ? `简报摘录：${excerpt}` : "", `我的问题：${question.trim()}`].filter(Boolean).join("\n");
      const draft = [goal.value.trimEnd(), followUp].filter(Boolean).join("\n\n");
      if (draft.length > goal.maxLength) return "输入框草稿太长，请缩短后再带回追问。";
      goal.value = draft;
      resize(); update();
      return () => { goal.focus(); goal.setSelectionRange(draft.length, draft.length); };
    },
    setSubmitting(value) { submitting = value; update(); },
    /** Put a follow-up draft into the composer; returns a focus function, or why it cannot be drafted now. */
    draft(text) {
      if (isOpening()) return "请先打开会话。";
      if (state.pendingQuestion) return "当前分析正在等待你的确认。完成确认后可继续追问。";
      if (submitting) return "正在发送上一条消息，请稍后再试。";
      const draft = [goal.value.trimEnd(), text.trim()].filter(Boolean).join("\n\n");
      if (draft.length > goal.maxLength) return "输入框草稿太长，请缩短后再带回追问。";
      goal.value = draft;
      resize(); update();
      return () => { goal.focus(); goal.setSelectionRange(draft.length, draft.length); };
    },
    setSource(body, source) {
      sources.set(body, source);
      const wrap = body.closest(".msg");
      const button = wrap.querySelector('[data-message-action="reply"]');
      if (button) button.hidden = !wrap.dataset.taskId || !source?.trim();
    },
    showReplyLabel,
    appendSource(body, text) { sources.set(body, (sources.get(body) || "") + text); },
    sent(selections) {
      const id = state.sessionId, owner = state.account?.username, text = goal.value;
      const files = attachments?.files || [];
      attachments?.replace([]);
      restored.delete(id);
      clearEditing(); goal.value = ""; resize();
      return (rejected = false) => {
        if (state.account?.username !== owner) return;
        const queue = failed.get(id) || [];
        queue.push({ text, files, selections, rejected });
        failed.set(id, queue);
        update();
      };
    },
  };
}
