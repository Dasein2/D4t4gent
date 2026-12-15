import { el, button, field, status, dialog, date, libraryScope, showError } from "/library-ui.js";

const runLabel = run => !run ? "尚未运行" : `${run.status === "succeeded" ? "成功" : "失败"} · ${date(run.at)}${run.errorCode ? " · " + run.errorCode : ""}`;

export function initSqlLibrary({ api, state, panel, openResult, onRun, openSource }) {
  const view = libraryScope(state, "sql-library");
  const heading = el("h3", "SQL 库"), notice = status(), list = el("div");
  const toolbar = el("form", undefined, "library-toolbar"), search = el("input"), filter = el("select");
  search.placeholder = "搜索名称或说明";
  search.setAttribute("aria-label", search.placeholder);
  filter.setAttribute("aria-label", "筛选分组");
  toolbar.append(search, filter, button("新建 SQL", () => editor()));
  toolbar.onsubmit = event => { event.preventDefault(); void load(); };
  filter.onchange = () => void load();
  panel.classList.add("library-panel");
  panel.append(heading, toolbar, notice, list);
  let loadId = 0, detailId = 0, modal, groups = [], items = [], running;

  function sessionChanged() {
    const changed = view.changed();
    toolbar.hidden = !view.ready();
    if (changed || !view.ready()) {
      modal?.close();
      running = undefined;
      items = []; groups = [];
      list.replaceChildren(); filter.replaceChildren(); search.value = "";
      heading.textContent = "SQL 库";
    }
    if (!view.ready()) notice.textContent = "连接数据库后可管理 SQL。";
    else if (!modal?.open && !running) void load();
  }
  async function load() {
    if (!view.ready()) return;
    const { path, isCurrent } = view.capture(), id = ++loadId;
    const query = new URLSearchParams({ q: search.value.trim() });
    if (filter.value) query.set("group", filter.value.slice(1));
    notice.textContent = "读取 SQL 库…";
    try {
      const data = await api(path + "?" + query);
      if (!isCurrent() || id !== loadId) return;
      filter.replaceChildren(el("option", "全部分组"));
      filter.firstChild.value = "";
      groups = data.groups;
      for (const group of groups) {
        const option = el("option", group || "未分组"); option.value = ":" + group; filter.append(option);
      }
      filter.value = query.has("group") && groups.includes(query.get("group")) ? ":" + query.get("group") : "";
      // A deleted group resets the filter; reload once with the new selection.
      if (query.has("group") && !filter.value) return load();
      items = data.items;
      heading.textContent = "SQL 库 · " + items.length;
      notice.textContent = items.length ? "" : "没有匹配的 SQL。";
      render();
    } catch (error) { if (isCurrent() && id === loadId) showError(notice, error); }
  }
  function render() {
    list.replaceChildren();
    for (const item of items) {
      const row = el("div", undefined, "library-sql-row");
      const title = button(item.name, () => void detail(item.id), "result-item");
      title.append(el("small", `${item.group || "未分组"} · ${runLabel(item.lastRun)}`, "muted"));
      const run = button(running === item.id ? "运行中…" : "运行", () => void execute(item, notice));
      run.disabled = Boolean(running);
      run.setAttribute("aria-label", "运行 " + item.name);
      row.append(title, run); list.append(row);
    }
  }
  async function execute(item, note, box, refreshDetail) {
    const { path, isCurrent } = view.capture();
    if (!isCurrent() || running) return;
    running = item.id; render();
    note.textContent = "正在运行…";
    let failure;
    try {
      const result = await api(`${path}/${item.id}/run`, { method: "POST" });
      if (!isCurrent()) return;
      box?.close();
      onRun?.(result);
      await openResult(result.result_id);
    } catch (error) { failure = error; }
    finally {
      if (isCurrent()) {
        running = undefined;
        await load();
        if (isCurrent() && failure) {
          refreshDetail?.();
          showError(box?.open ? note : notice, failure.code === "SESSION_BUSY" ? { message: "当前会话正在执行，请稍后再试。" } : failure);
        }
      }
    }
  }
  async function detail(id) {
    const { path, isCurrent } = view.capture(), request = ++detailId;
    if (!isCurrent()) return;
    try {
      const { item } = await api(`${path}/${id}`);
      if (!isCurrent() || request !== detailId) return;
      modal?.close();
      const box = modal = dialog(item.name), note = status();
      box.append(el("p", item.group || "未分组", "muted"));
      if (item.description) box.append(el("p", item.description));
      box.append(el("pre", item.sql, "sql-code"), el("p", "最近运行：" + runLabel(item.lastRun), "muted"));
      const actions = el("div", undefined, "library-actions");
      const run = button("运行", () => { run.disabled = true; void execute(item, note, box, () => { run.disabled = false; }); }, "primary");
      run.disabled = Boolean(running);
      actions.append(run, button("编辑", () => { box.close(); editor(item); }), button("删除", async () => {
        if (!isCurrent() || !window.confirm("删除「" + item.name + "」？")) return;
        try {
          await api(`${path}/${id}`, { method: "DELETE", body: { baseRevision: item.revision } });
          if (isCurrent()) { box.close(); await load(); }
        } catch (error) { if (box.open && isCurrent()) showError(note, error, () => detail(id)); }
      }, "ghost danger"));
      if (item.lastRun?.resultId) actions.append(button("最近结果", () => openResult(item.lastRun.resultId, { expiredMessage: "结果已过期，请重新运行。" })));
      if (item.source && openSource) actions.append(button("查看来源任务", () => { box.close(); openSource(item.source); }));
      box.append(actions, note);
      box.showModal();
    } catch (error) { if (isCurrent() && request === detailId) showError(notice, error); }
  }
  function editor(previous, seed = {}) {
    const { path, isCurrent } = view.capture();
    if (!isCurrent() || modal?.open) return;
    detailId++; // A late detail response cannot replace a draft opened in the meantime.
    const box = modal = dialog(previous ? "编辑 SQL" : seed.sql ? "保存到 SQL 库" : "新建 SQL");
    const form = el("form"), note = status(), name = el("input"), description = el("textarea"), group = el("input"), sql = el("textarea");
    const choices = el("datalist"); choices.id = "sql-library-groups";
    for (const value of groups.filter(Boolean)) { const option = el("option"); option.value = value; choices.append(option); }
    group.setAttribute("list", choices.id);
    name.required = sql.required = true;
    name.maxLength = 100; description.maxLength = 500; group.maxLength = 50; sql.maxLength = 30_000;
    description.rows = 2; sql.rows = 10;
    function fill(value) {
      name.value = value.name ?? ""; description.value = value.description ?? "";
      group.value = value.group ?? ""; sql.value = value.sql ?? "";
    }
    fill(previous || seed);
    const save = el("button", "保存", "primary"); save.type = "submit";
    form.append(field("名称", name), field("分组（可选）", group), choices, field("说明（可选）", description), field("只读 SQL", sql),
      el("p", "SQL 以明文保存，请勿包含敏感字面量。", "muted"), note, save);
    box.append(form);
    const route = () => previous ? `${path}/${previous.id}` : path;
    const reload = async () => {
      if (!window.confirm("放弃草稿并重新加载？")) return;
      try {
        const { item } = await api(route());
        if (box.open && isCurrent()) { previous = item; fill(item); note.textContent = ""; }
      } catch (error) { if (box.open && isCurrent()) showError(note, error); }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (!isCurrent() || save.disabled) return;
      save.disabled = true;
      try {
        await api(route(), { method: previous ? "PUT" : "POST", body: { name: name.value, description: description.value,
          group: group.value, sql: sql.value, baseRevision: previous?.revision, source: seed.source } });
        if (isCurrent()) { box.close(); await load(); }
      } catch (error) {
        if (!box.open || !isCurrent()) return;
        showError(note, error, reload);
        const duplicate = error.details?.item;
        if (duplicate) note.append(" ", button("查看已有条目：" + duplicate.name, () => { box.close(); void detail(duplicate.id); }));
      } finally { save.disabled = false; }
    };
    box.showModal();
  }
  async function saveEvidence({ sql, resultId, taskId, sessionId, name }) {
    const { isCurrent } = view.capture();
    if (!isCurrent() || state.sessionId !== sessionId || !taskId) return;
    try {
      if (resultId) {
        const result = await api(`/v1/results/${encodeURIComponent(resultId)}?limit=1`);
        if (!isCurrent()) return;
        if (result.upload) throw new Error("这份结果来自上传的表格，没有可保存的 SQL。");
        if (result.lineage || result.lineage_v2) throw new Error("本地派生 SQL 不能保存为源库查询。");
        sql = result.sql; name = result.label || name;
      }
      if (!sql?.trim()) return;
      editor(undefined, { sql, name: String(name || "分析 SQL").slice(0, 100), source: { sessionId, taskId, resultId } });
    } catch (error) { if (isCurrent()) window.alert(error.message); }
  }
  sessionChanged();
  return { sessionChanged, saveEvidence };
}
