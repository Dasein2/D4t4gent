import { decimal, isoCalendar, trendModel } from "../../src/presentation/trend-model.ts";
import "./trend.js";

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

// Offer only unambiguous fields. No sorting, imputation or inference of additivity.
function candidates({ columns, rows }) {
  const dates = [], amounts = [];
  const names = new Map();
  for (const { name } of columns) names.set(name, (names.get(name) ?? 0) + 1);
  columns.forEach(({ name }, i) => {
    if (typeof name !== "string" || !name.trim() || name.length > 100 || /[\p{C}<>]/u.test(name) || names.get(name) !== 1) return;
    let first;
    if (rows.every((row, index) => {
      const day = isoCalendar(row[i]);
      if (!day) return false;
      first ??= Date.parse(day);
      return Date.parse(day) === first + index * 86400000;
    })) {
      dates.push(i);
      return;
    }
    try {
      for (const row of rows) decimal(row[i]);
      amounts.push(i);
    } catch { /* A single missing or imprecise amount excludes the entire field. */ }
  });
  return { dates, amounts };
}

function projection(page, date, total, parts) {
  const columns = [date, total, ...parts];
  const fields = columns.map(i => page.columns[i].name);
  const groups = parts.length ? [{ label: "分项", fields: fields.slice(2) }] : [];
  const rows = page.rows.map(row => columns.map(i => row[i]));
  trendModel({ fields, groups, rows });
  return {
    node: { component: "Trend", label: "", measure_label: fields[1], fields, groups },
    // References use the saved row and column positions, independent of the table's display order.
    data: { id: page.id, columns, fields, rows },
  };
}

export function mountExploreTrend(host, page, openRef, preset = {}) {
  const { dates, amounts } = candidates(page);
  if (!dates.length || !amounts.length) {
    const reason = !dates.length
      ? "需要连续的日期列（YYYY-MM-DD），每天一行，按日期升序保存。请先在查询中汇总并排序。"
      : "需要一列每天都有数值的总量。请检查空值、数值格式和重复列名。";
    const note = el("p", "muted", reason);
    note.setAttribute("role", "status");
    host.replaceChildren(note);
    return;
  }

  const styles = el("style", "", `
    .trend-fields { max-width:720px; margin:clamp(16px,5vh,54px) auto; line-height:1.65; overflow-wrap:anywhere }
    .trend-fields h3 { margin:0; font-size:18px; font-weight:620 }
    .trend-fields label { font-size:13px }
    .trend-fields select { margin-top:5px; min-height:38px }
    .trend-fields .measures { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr)); gap:0 16px }
    .trend-fields .column-choices { display:grid; grid-template-columns:repeat(auto-fill,minmax(128px,1fr)); gap:6px; max-height:200px; overflow:auto }
    .trend-fields .column-choices label { padding:8px 10px; margin:0; background:var(--surface-subtle); border-radius:var(--radius-sm); cursor:pointer }
    .trend-fields .column-choices label:has(:checked) { color:var(--accent); background:var(--accent-soft) }
    .trend-fields .column-choices label:has(:disabled) { color:var(--muted); cursor:default }
    .trend-fields > .checkbox-label { margin-top:22px; padding-top:16px; border-top:1px solid var(--border) }
    .trend-fields [role=status] { color:var(--warn) }
    .trend-fields .primary { min-height:36px; padding-inline:20px }
  `);
  const settings = el("details", "source-sql");
  const summary = el("summary");
  const form = el("form", "trend-fields");
  const guide = el("p", "muted", `使用完整的 ${page.rowCount} 行。当前页的筛选、排序和隐藏列不影响分析。`);
  const fields = el("div", "measures");
  const choose = (label, indexes) => {
    const wrap = el("label", "", label);
    const select = el("select");
    select.required = true;
    select.setAttribute("aria-label", label);
    select.append(new Option("请选择", ""));
    for (const i of indexes) select.append(new Option(page.columns[i].name, String(i)));
    wrap.append(select);
    fields.append(wrap);
    return select;
  };
  const date = choose("日期", dates);
  const total = choose("每日总量", amounts);
  const presetDate = dates.find(i => page.columns[i].name === preset.date);
  const presetTotal = amounts.find(i => page.columns[i].name === preset.total);
  if (presetDate !== undefined) date.value = String(presetDate);
  if (presetTotal !== undefined) total.value = String(presetTotal);
  form.append(el("h3", "", "选择趋势字段"), guide, fields);
  const choices = el("div", "column-choices");
  choices.setAttribute("role", "group");
  choices.setAttribute("aria-label", "分项");
  const parts = amounts.length < 3 ? [] : amounts.map(i => {
    const wrap = el("label", "checkbox-label");
    const box = el("input");
    box.type = "checkbox";
    box.value = String(i);
    wrap.append(box, document.createTextNode(page.columns[i].name));
    choices.append(wrap);
    return box;
  });
  if (parts.length) form.append(el("p", "muted", "分项可选，选择同一维度的 2 至 10 列，每天的分项之和须等于总量。"), choices);
  const confirmation = el("label", "checkbox-label");
  const confirmed = el("input");
  confirmed.type = "checkbox";
  confirmed.required = true;
  confirmation.append(confirmed, document.createTextNode("我确认所选指标是可逐日相加的金额、次数等，不含比率、库存或去重人数。"));
  const status = el("p");
  status.setAttribute("role", "status");
  const submit = el("button", "primary", "生成趋势");
  submit.type = "submit";
  form.append(confirmation, status, submit);
  const preview = el("div");
  host.replaceChildren(styles, form, preview);

  function update() {
    for (const box of parts) {
      box.disabled = box.value === total.value;
      if (box.disabled) box.checked = false;
    }
    const count = parts.filter(box => box.checked).length;
    const invalid = count === 1 || count > 10;
    status.textContent = invalid ? "请选 2 至 10 个分项，或取消全部分项。" : "";
    confirmed.disabled = !date.value || !total.value || invalid;
    submit.disabled = confirmed.disabled || !confirmed.checked;
  }
  form.onchange = event => {
    if (event.target !== confirmed) confirmed.checked = false;
    update();
  };
  update();
  form.onsubmit = event => {
    event.preventDefault();
    update();
    if (submit.disabled) return;
    const selected = parts.filter(box => box.checked).map(box => Number(box.value));
    let binding;
    try {
      binding = projection(page, Number(date.value), Number(total.value), selected);
    } catch {
      status.textContent = "每天的分项之和必须与总量完全一致，请补齐缺少的分项或取消分项。";
      return;
    }
    const view = el("d4-trend-view");
    Object.assign(view, binding, { openRef });
    if (!settings.isConnected) {
      settings.append(summary, form);
      host.replaceChildren(styles, settings, preview);
    }
    preview.replaceChildren(view);
    summary.textContent = "调整字段 · " + binding.node.measure_label + " 按 " + binding.node.fields[0] + " 汇总";
    settings.open = false;
    summary.focus({ preventScroll: true });
  };
}
