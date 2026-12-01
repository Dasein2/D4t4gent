import { el, button, field, status, dialog, date, libraryScope, showError } from "/library-ui.js";

const normalize = text => text.normalize("NFKC").toLowerCase();
export function initGlossary({ api, state, panel }) {
  const view = libraryScope(state, "glossary");
  const heading = el("h3", "术语库"), notice = status(), list = el("div", undefined, "glossary-list");
  const search = el("input"), filters = el("form", undefined, "library-toolbar");
  search.placeholder = "搜索术语或同义词";
  search.setAttribute("aria-label", search.placeholder);
  const create = button("添加术语", () => editor()), preview = button("试匹配", () => tryMatch());
  filters.append(search, create, preview);
  filters.onsubmit = event => { event.preventDefault(); void load(); };
  panel.classList.add("library-panel");
  panel.append(heading, el("p", "仅在当前账号和连接下生效。", "muted"), filters, notice, list);
  let loadId = 0, modal, terms = [];
  // An explicit session switch may close old dialogs; a background refresh never does.
  function sessionChanged() {
    const changed = view.changed();
    filters.hidden = !view.ready();
    if (changed || !view.ready()) {
      modal?.close();
      terms = [];
      list.replaceChildren();
      heading.textContent = "术语库";
      search.value = "";
    }
    if (!view.ready()) notice.textContent = "连接数据库后可管理术语。";
    else if (!modal?.open) void load();
  }
  async function load() {
    if (!view.ready()) return;
    const { path, isCurrent } = view.capture(), id = ++loadId;
    notice.textContent = "读取术语…";
    try {
      const data = await api(path + "?q=" + encodeURIComponent(search.value.trim()));
      if (!isCurrent() || id !== loadId) return;
      terms = data.terms;
      heading.textContent = "术语库 · " + terms.length;
      notice.textContent = terms.length ? "" : "没有匹配的术语。";
      render();
    } catch (error) { if (isCurrent() && id === loadId) showError(notice, error); }
  }
  function render() {
    list.replaceChildren();
    if (!terms.length) return;
    const header = el("div", undefined, "glossary-row glossary-columns");
    for (const text of ["术语名称", "同义词", "释义", "口径提示", "启用", "更新时间", "操作"]) header.append(el("span", text));
    list.append(header);
    for (const term of terms) {
      const row = el("div", undefined, "glossary-row"), tags = el("div", undefined, "library-tags");
      for (const alias of term.synonyms) tags.append(el("span", alias));
      const toggle = el("input");
      toggle.type = "checkbox";
      toggle.checked = term.enabled;
      toggle.setAttribute("aria-label", "启用 " + term.term);
      toggle.onchange = () => void toggleTerm(term, toggle);
      const actions = el("div", undefined, "library-actions");
      actions.append(button("编辑", () => editor(term)), button("删除", () => void remove(term), "ghost danger"));
      row.append(el("strong", term.term), tags, el("span", term.definition), el("code", term.expression || ""),
        toggle, el("time", date(term.updatedAt), "muted"), actions);
      list.append(row);
    }
  }
  async function remove(term) {
    if (!view.ready() || !window.confirm("删除「" + term.term + "」？历史任务不会改变。")) return;
    const { path, isCurrent } = view.capture();
    try {
      await api(path + "/" + term.id, { method: "DELETE", body: { baseRevision: term.revision } });
      if (isCurrent()) await load();
    } catch (error) { if (isCurrent()) showError(notice, error, load); }
  }
  async function toggleTerm(term, toggle) {
    const { path, isCurrent } = view.capture();
    if (!isCurrent()) return;
    toggle.disabled = true;
    try {
      await api(path + "/" + term.id, { method: "PUT", body: { ...term, enabled: toggle.checked, baseRevision: term.revision } });
      if (isCurrent()) await load();
    } catch (error) {
      if (!isCurrent()) return;
      toggle.checked = term.enabled;
      toggle.disabled = false;
      showError(notice, error, load);
    }
  }
  function editor(previous) {
    if (!view.ready()) return;
    const { path, isCurrent } = view.capture();
    const box = modal = dialog(previous ? "编辑术语" : "添加术语");
    const form = el("form"), note = status();
    const term = el("input"), aliases = el("textarea"), definition = el("textarea"), expression = el("textarea"), enabled = el("input");
    term.required = definition.required = true;
    term.minLength = 2; term.maxLength = 60; definition.maxLength = 500; expression.maxLength = 300;
    aliases.rows = 2; definition.rows = 3; expression.rows = 2;
    enabled.type = "checkbox";
    function fill(value = {}) {
      term.value = value.term ?? ""; aliases.value = (value.synonyms ?? []).join("，");
      definition.value = value.definition ?? ""; expression.value = value.expression ?? "";
      enabled.checked = value.enabled ?? true;
    }
    fill(previous);
    const check = el("label", undefined, "checkbox-label");
    check.append(enabled, "启用");
    const save = el("button", "保存", "primary"); save.type = "submit";
    form.append(field("术语名称", term), field("同义词（换行或逗号分隔）", aliases), field("释义", definition),
      field("口径提示（可选）", expression), check, note, save);
    box.append(form);
    const route = () => previous ? path + "/" + previous.id : path;
    const reload = async () => {
      if (!window.confirm("放弃草稿并重新加载？")) return;
      try {
        const result = await api(route());
        if (box.open && isCurrent()) { previous = result.term; fill(previous); note.textContent = ""; }
      } catch (error) { if (box.open && isCurrent()) showError(note, error); }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (!isCurrent() || save.disabled) return;
      const synonyms = aliases.value.split(/[,，\n]/).map(s => s.trim()).filter(Boolean);
      const name = term.value.trim(), words = [name, ...synonyms].map(normalize);
      if (synonyms.length > 10 || [name, ...synonyms].some(word => word.length > 60) || words.some(word => [...word].length < 2)) {
        note.textContent = "每个词需要 2–60 字符，同义词最多 10 个。"; return;
      }
      if (new Set(words).size !== words.length) { note.textContent = "术语名或同义词重复。"; return; }
      save.disabled = true;
      try {
        await api(route(), { method: previous ? "PUT" : "POST", body: { term: name, synonyms, definition: definition.value,
          expression: expression.value, enabled: enabled.checked, baseRevision: previous?.revision } });
        if (isCurrent()) { box.close(); await load(); }
      } catch (error) { if (box.open && isCurrent()) showError(note, error, reload); }
      finally { save.disabled = false; }
    };
    box.showModal();
  }
  function tryMatch() {
    const { path, isCurrent } = view.capture();
    if (!isCurrent()) return;
    const box = modal = dialog("试匹配"), form = el("form"), input = el("textarea"), output = status();
    input.maxLength = 2_000; input.required = true; input.rows = 4;
    const submit = el("button", "匹配", "primary"); submit.type = "submit";
    form.append(field("用户问题", input), submit, output);
    box.append(form);
    form.onsubmit = async event => {
      event.preventDefault();
      if (!isCurrent() || submit.disabled) return;
      submit.disabled = true;
      try {
        const { matches } = await api(path + "/match", { method: "POST", body: { text: input.value } });
        if (!box.open || !isCurrent()) return;
        output.replaceChildren(el("strong", matches.length ? "命中 " + matches.length + " 条" : "没有命中。"));
        for (const hit of matches) output.append(el("span", hit.term + "（" + hit.matched + "）→ " + hit.definition));
      } catch (error) { if (box.open && isCurrent()) showError(output, error); }
      finally { submit.disabled = false; }
    };
    box.showModal();
  }
  sessionChanged();
  return { sessionChanged };
}
