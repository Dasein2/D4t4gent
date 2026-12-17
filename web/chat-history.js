// One stop per question, never one per SSE delta or tool card.
export function previewText(text, limit = 130) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  const chars = Array.from(clean.slice(0, limit * 2 + 2));
  return chars.slice(0, limit).join("") + (chars.length > limit ? "…" : "");
}

export function visibleTurn(tops, cursor, atBottom) {
  if (atBottom) return tops.length - 1;
  let lo = 0, hi = tops.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tops[mid] <= cursor) lo = mid + 1;
    else hi = mid;
  }
  return tops.length ? Math.max(0, lo - 1) : -1;
}

/** Follow only a live turn. A user reading earlier messages can explicitly return at any time. */
export function followLatest(messages, jump) {
  let current, finished, detached, previousTop, activePrompt;
  const atEnd = () => messages.scrollHeight - messages.clientHeight - messages.scrollTop < 4;
  function show(onResize = false) {
    if (!current?.isConnected) return;
    const prompt = !finished && current.querySelector(".ask-card, .visual-plan");
    // Keep the question visible on short screens. Expanding fields must not move a focused control.
    if (onResize && prompt && prompt === activePrompt && prompt.contains?.(prompt.ownerDocument?.activeElement)) return;
    activePrompt = prompt;
    if (finished) {
      const target = current.querySelector(".task-error") || current.querySelector(".text.final") || current;
      messages.scrollTop += target.getBoundingClientRect().top - messages.getBoundingClientRect().top - 14;
    } else if (prompt?.offsetHeight > 0) {
      messages.scrollTop += prompt.getBoundingClientRect().top - messages.getBoundingClientRect().top - 8;
    } else messages.scrollTop = messages.scrollHeight;
    previousTop = messages.scrollTop;
    detached = false;
    jump.hidden = true;
  }
  const resize = new ResizeObserver(() => {
    if (current && !detached && !finished) show(true);
  });
  function reset() {
    resize.disconnect();
    current = null;
    activePrompt = null;
    jump.hidden = true;
  }
  messages.addEventListener("scroll", () => {
    if (!current || (finished && !detached)) return;
    if (atEnd()) detached = false;
    else if (messages.scrollTop < previousTop - 1) detached = true;
    previousTop = messages.scrollTop;
    jump.hidden = !detached;
  }, { passive: true });
  jump.onclick = () => {
    show();
    current?.closest(".msg")?.focus({ preventScroll: true });
  };
  return {
    reset,
    following: () => !current || !detached,
    start(body) {
      reset();
      current = body;
      finished = false;
      jump.textContent = "查看本轮进度";
      resize.observe(body);
      resize.observe(messages);
      show();
    },
    finish(label) {
      if (!current) return;
      resize.disconnect();
      finished = true;
      jump.textContent = label;
      if (!detached) show();
    },
  };
}

export function initChatHistory(messages) {
  const create = (tag, cls, parent) => {
    const node = document.createElement(tag);
    node.className = cls;
    parent.append(node);
    return node;
  };
  const root = create("nav", "turn-nav", messages.parentElement);
  root.setAttribute("aria-label", "本次对话的问题导航");
  root.hidden = true;
  const rail = create("div", "turn-rail", root);
  const card = create("div", "turn-preview", root);
  card.hidden = true;
  const jump = create("button", "turn-jump", card);
  jump.type = "button";
  const question = create("strong", "turn-question", jump);
  const answer = create("span", "turn-summary", jump);
  const mark = create("button", "turn-mark", card);
  mark.type = "button";
  mark.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16l-6-4-6 4Z"/></svg>';
  let stops = [], tops = [], active = -1, shown = -1, frame, dirty = true, closeTimer;
  const bookmarks = new WeakSet();
  function hide() {
    clearTimeout(closeTimer);
    shown = -1;
    card.hidden = true;
    question.textContent = answer.textContent = "";
  }
  function pinState() {
    const pinned = bookmarks.has(stops[shown].turn);
    mark.title = pinned ? "取消标记" : "标记这个问题（仅本次浏览）";
    mark.setAttribute("aria-label", mark.title);
    mark.setAttribute("aria-pressed", String(pinned));
    stops[shown].button.classList.toggle("marked", pinned);
  }
  mark.onclick = () => {
    if (!stops[shown]) return;
    const turn = stops[shown].turn;
    if (bookmarks.has(turn)) bookmarks.delete(turn); else bookmarks.add(turn);
    pinState();
  };
  function show(i) {
    clearTimeout(closeTimer);
    const { turn, button } = stops[i];
    shown = i;
    const reply = turn.nextElementSibling;
    const body = reply?.matches(".msg.assistant") ? reply : null;
    question.textContent = previewText(turn.querySelector(".body")?.textContent, 72);
    const partial = body?.querySelector(".answer-partial");
    const prose = body?.querySelector(".answer-prose");
    const summary = prose?.innerText || body?.querySelector(".task-error-title")?.textContent;
    answer.textContent = (partial ? "未核实 · " : "") + (previewText(summary) || (body?.querySelector(".is-streaming") || messages.classList.contains("task-running") && !reply?.nextElementSibling ? "正在分析…" : "跳转到这条问题"));
    jump.setAttribute("aria-label", "跳转到第 " + (i + 1) + " 条问题");
    pinState();
    card.hidden = false;
    const center = button.getBoundingClientRect().top + button.offsetHeight / 2 - root.getBoundingClientRect().top;
    card.style.top = Math.max(0, Math.min(center - card.offsetHeight / 2, root.clientHeight - card.offsetHeight)) + "px";
  }
  function go(i) {
    if (!stops[i]) return;
    const turn = stops[i].turn;
    hide();
    messages.scrollTop += turn.getBoundingClientRect().top - messages.getBoundingClientRect().top - 12;
    turn.tabIndex = -1;
    turn.focus({ preventScroll: true });
    schedule();
  }
  jump.onclick = () => go(shown);
  function update() {
    frame = undefined;
    if (root.hidden) return;
    if (dirty) {
      dirty = false;
      root.style.top = messages.offsetTop + "px";
      root.style.height = messages.clientHeight + "px";
      const offset = messages.scrollTop - messages.getBoundingClientRect().top;
      tops = stops.map(({ turn }) => turn.getBoundingClientRect().top + offset);
    }
    const next = visibleTurn(tops, messages.scrollTop + Math.min(72, messages.clientHeight / 4),
      messages.scrollHeight > messages.clientHeight && messages.scrollTop + messages.clientHeight >= messages.scrollHeight - 2);
    if (next === active) return;
    stops[active]?.button.removeAttribute("aria-current");
    active = next;
    const { button } = stops[active];
    button.setAttribute("aria-current", "location");
    if (shown < 0) reveal(button);
    if (!rail.contains(document.activeElement)) {
      const previous = rail.querySelector('[tabindex="0"]');
      if (previous) previous.tabIndex = -1;
      button.tabIndex = 0;
    }
  }
  function reveal(button) {
    const y = button.offsetTop - rail.scrollTop;
    if (y < 0 || y + button.offsetHeight > rail.clientHeight) rail.scrollTop = button.offsetTop - rail.clientHeight / 2;
  }
  function schedule() { frame ??= requestAnimationFrame(update); }
  function measure() { dirty = true; schedule(); }
  const resize = new ResizeObserver(measure);
  function sync() {
    hide(); active = -1;
    resize.disconnect(); resize.observe(messages);
    rail.replaceChildren();
    stops = [...messages.querySelectorAll(":scope > .msg.user")].map((turn, i) => {
      const button = create("button", "turn-tick", rail);
      button.type = "button";
      button.tabIndex = i === 0 ? 0 : -1;
      button.classList.toggle("marked", bookmarks.has(turn));
      button.setAttribute("aria-label", `第 ${i + 1} 条问题：` + previewText(turn.querySelector(".body")?.textContent, 64));
      button.onpointerenter = e => { if (e.pointerType !== "touch" && !matchMedia("(hover: none)").matches) show(i); };
      button.onfocus = () => { reveal(button); show(i); };
      button.onclick = e => {
        if (e.detail && matchMedia("(hover: none)").matches) show(i);
        else go(i);
      };
      button.onkeydown = e => {
        const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: stops.length - 1 }[e.key];
        if (to === undefined) return;
        e.preventDefault();
        const target = stops[to]?.button;
        if (target) { button.tabIndex = -1; target.tabIndex = 0; target.focus({ preventScroll: true }); }
      };
      return { turn, button };
    });
    root.hidden = stops.length < 2;
    messages.classList.toggle("has-turn-nav", !root.hidden);
    for (const node of messages.children) resize.observe(node);
    measure();
  }
  const deferHide = () => { clearTimeout(closeTimer); closeTimer = setTimeout(hide, 135); };
  root.addEventListener("pointerleave", e => { if (e.pointerType !== "touch") deferHide(); });
  card.addEventListener("pointerenter", () => clearTimeout(closeTimer));
  root.addEventListener("focusout", e => { if (!root.contains(e.relatedTarget)) hide(); });
  root.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    if (card.contains(e.target)) stops[shown]?.button.focus({ preventScroll: true });
    hide();
  });
  document.addEventListener("pointerdown", e => { if (!root.contains(e.target)) hide(); });
  rail.addEventListener("scroll", () => { if (shown >= 0) show(shown); });
  messages.addEventListener("scroll", () => {
    if (shown >= 0 && matchMedia("(hover: none)").matches) hide();
    schedule();
  }, { passive: true });
  new MutationObserver(sync).observe(messages, { childList: true });
  sync();
}
