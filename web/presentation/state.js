// DOM-free view state helpers, shared by the renderer and its tests.
export const controls = ["Select", "Slider", "DateRange"];

/** The distinct values a control offers, in display order. */
export function controlValues(c, data) {
  const index = data.fields.indexOf(c.field);
  const values = [...new Set(data.rows.map(row => row[index]))];
  if (c.component === "Slider") values.sort((a, b) => Number(a) - Number(b));
  return values;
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
