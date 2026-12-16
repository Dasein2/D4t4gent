// DOM-free view state helpers, shared by the renderer and its tests.
export const controls = ["Select", "Slider", "DateRange", "Trend"];

// Bindings carry exact decimal strings. Align the full column consistently across filters
// and pages, without casting its cells or treating zero-padded identifiers as amounts.
export function numericColumn(rows, column) {
  let found = false;
  for (const row of rows) {
    const cell = row[column];
    if (cell === null) continue;
    if (typeof cell !== "number" && !(typeof cell === "string" && /^-?(0|[1-9]\d*)(\.\d+)?(e[+-]?\d+)?$/i.test(cell))) return false;
    found = true;
  }
  return found;
}

/** The distinct values a control offers, in display order. */
export function controlValues(c, data) {
  const index = data.fields.indexOf(c.field);
  const values = [...new Set(data.rows.map(row => row[index]))];
  if (c.component === "Slider") values.sort((a, b) => Number(a) - Number(b));
  return values;
}

/** Shorten only unambiguous calendar dates. Never parse a local time or change the saved value. */
export function calendarLabels(values) {
  const days = values.map(v => typeof v === "string" && /^\d{4}-\d\d-\d\d(?:T00:00:00(?:\.000)?Z)?$/.test(v) ? v.slice(0, 10) : "");
  if (!days.length || new Set(days).size !== days.length || !days.every(day =>
    day.slice(0, 4) === days[0].slice(0, 4) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day))) return;
  return days.map(day => ({
    full: day, short: day.slice(5).replace("-", "/"), week: "周" + "日一二三四五六"[new Date(day).getUTCDay()],
  }));
}

/** Detect a grouped result by its bindings. Independent or linked panels keep their own layouts. */
export function groupedView(nodes) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const children = n => (n?.children ?? []).map(id => byId.get(id));
  const root = byId.get("root");
  if (nodes.length !== 9 || root?.component !== "Column" || root.label) return;
  const [summary, filter, grid] = children(root);
  if (summary?.component !== "Card" || !summary.label || filter?.component !== "Select" || filter.link?.length
    || grid?.component !== "Grid" || grid.label) return;
  const [pair] = children(summary);
  const [category, measure] = children(pair);
  const [plot, table] = children(grid);
  if (pair?.component !== "Row" || pair.label || category?.component !== "Metric" || measure?.component !== "Metric"
    || category.row !== measure.row || filter.field !== category.field || plot?.component !== "ECharts"
    || !["bar", "line"].includes(plot.kind) || table?.component !== "DataTable" || table.label) return;
  if (![category, measure, plot, table].every(n => n.result_id === filter.result_id)
    || ![plot, table].every(n => n.fields.length === 2 && n.fields[0] === category.field && n.fields[1] === measure.field)) return;
  return { summary, filter, plot, table, measure };
}

/** Group digits without coercing decimal strings to floating point. */
export function measureText(cell) {
  return String(cell).replace(/^(-?\d+)(?=\.|$)/, digits => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ","));
}

/** Does a control filter this dataset, directly or through one of its declared links? */
export function applies(c, data) {
  return c.result_id === data.id || Boolean(c.link?.some(link => link.result_id === data.id));
}

/** The field a control filters on inside one dataset: its own, or the linked one. */
export function fieldOf(c, data) {
  return c.result_id === data.id ? c.field : c.link?.find(link => link.result_id === data.id)?.field;
}

/** A row predicate for one control value; undefined means "no filter". */
export function predicate(c, field, data, value) {
  if (value === undefined) return undefined;
  const index = data.fields.indexOf(field);
  if (c.component === "Select") return row => row[index] === value;
  if (c.component === "Slider") return row => Number(row[index]) >= Number(value);
  const { start, end } = value;
  // Dates compare on the calendar day; a stored UTC midnight instant carries the same day in its prefix.
  return row => (!start || String(row[index]).slice(0, 10) >= start) && (!end || String(row[index]).slice(0, 10) <= end);
}

/** The saved view state that still belongs to a control of the mounted tree. */
export function savedView(view, nodes) {
  const filters = new Map(), scenarios = new Map();
  for (const c of nodes) {
    if (controls.includes(c.component) && Object.hasOwn(view?.filters ?? {}, c.id)) filters.set(c.id, view.filters[c.id]);
    if (c.component === "WhatIf" && Number.isFinite(view?.scenarios?.[c.id])) scenarios.set(c.id, view.scenarios[c.id]);
  }
  return { filters, scenarios };
}
