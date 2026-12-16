import { A2uiLitElement, A2uiSurface } from "@a2ui/lit";
import { Catalog, MessageProcessor, STRICT_VALIDATION } from "@a2ui/web_core";
import { ChildListSchema, CreateSurfaceMessageSchema, UpdateDataModelMessageSchema } from "@a2ui/web_core/v1_0";
import { html, nothing } from "lit";
import { z } from "zod3";
import { createPlot, invalidateFilters, cancelFilters } from "./plots.js";
import { project } from "./whatif.js";
import { applies, controls, controlValues, fieldOf, groupedView, measureText, numericColumn, predicate, savedView } from "./state.js";
import { selector } from "./selector.js";
import "./trend.js";
import styles from "./style.css" with { type: "text" };

const layouts = ["Row", "Column", "Grid", "Card", "Tabs"];
const leaves = ["Text", "Metric", "EvidenceLink", "DataTable", "Select", "Slider", "DateRange", "Artifact", "ECharts", "VegaLite", "Mermaid", "WhatIf", "Trend"];
const plots = ["ECharts", "VegaLite", "Mermaid"];
const switchable = ["bar", "line"];
const modes = [
  ["bar", "柱状", "M4 18V9h3v9zM10 18V4h3v14zM16 18v-6h3v6z"],
  ["line", "折线", "M3 17l6-7 5 3 7-9"],
  ["table", "表格", "M3 4h18v16H3zM3 10h18M3 15h18M10 10v10"],
];
const contexts = new WeakMap();
const value = cell => cell === null ? "空值" : String(cell);
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");

function displayKind(state, node) {
  const matches = item => item?.action === "restyle" && item.component_id === node.id;
  const pending = state.queue.findLast(matches) ?? (matches(state.pending) ? state.pending : null);
  return pending?.kind ?? node.kind ?? node.mark;
}

/**
 * Send queued interactions one at a time, each on the revision the previous reply confirmed. A
 * rejected interaction stops the queue; a conflict reloads the re-authorized snapshot.
 */
function flush(state) {
  if (state.saving) return state.saving;
  if (!state.actions.interact || !state.queue.length) return;
  clearTimeout(state.timer);
  return state.saving = drain(state).finally(() => { state.saving = undefined; });
}

async function drain(state) {
  const { interact, apply } = state.actions;
  try {
    while (state.queue.length) {
      const input = state.pending = state.queue.shift();
      try {
        await apply(await interact({ ...input, surface_id: state.id, revision: state.revision, idempotency_key: token() }));
      } catch (error) {
        const conflict = error?.status === 409;
        state.status.textContent = conflict ? "视图已更新，正在重新加载…" : "操作未保存，已恢复上次确认的选项。请重新选择。";
        state.status.hidden = false;
        state.queue.length = 0;
        state.pending = undefined;
        Object.assign(state, savedView(state.confirmed, state.nodes));
        for (const panel of state.host.querySelectorAll("*")) panel.requestUpdate?.();
        if (conflict) await apply(null).catch(() => undefined);
        break;
      }
    }
  } finally {
    state.pending = undefined;
  }
}

function panelHeading(node, nodes) {
  const titled = n => n.label && !["Text", "Metric", "EvidenceLink", "WhatIf", ...controls].includes(n.component);
  if (!titled(node)) return nothing;
  const label = node.label;
  let level = 3;
  for (let depth = 0; depth < nodes.length && level < 6; depth++) {
    const parent = nodes.find(n => n.children?.includes(node.id));
    if (!parent) break;
    if (titled(parent)) level++;
    node = parent;
  }
  if (level === 3) return html`<h3>${label}</h3>`;
  if (level === 4) return html`<h4>${label}</h4>`;
  if (level === 5) return html`<h5>${label}</h5>`;
  return html`<h6>${label}</h6>`;
}

class Panel extends A2uiLitElement {
  active = 0;
  page = 0;
  get state() { return contexts.get(this.closest("a2ui-surface")); }
  get definition() { return this.state.nodes[this.controller.props.slot]; }

  /**
   * Queue one deterministic interaction. The queue is shared by every panel and flushed in order,
   * so a second control can never race the first one onto a stale revision.
   */
  send(input, now = false) {
    const state = this.state;
    // A staged preview is read-only: its controls stay local and nothing is queued for the server.
    if (!state.actions.interact) return;
    const previous = state.queue.at(-1);
    // Holding an arrow key should save only the last pending value for this control.
    if (input.action === "filter" && previous?.action === "filter" && previous.component_id === input.component_id) {
      state.queue.pop();
    }
    state.queue.push(input);
    clearTimeout(state.timer);
    if (now) void flush(state);
    else state.timer = setTimeout(() => void flush(state), 600);
  }

  layout(c) {
    const children = this.controller.props.children;
    const group = this.state.group;
    if (group && c.component === "Column") {
      // Keep the two reviewed Metric cells together, separate from the interactive chart readout.
      return html`<div class="grouped-view">
        <h3>${group.summary.label}</h3>
        ${this.renderNode(children[1])}
        ${this.renderNode(children[2])}
        <div class="original"><span>原回答引用（不随筛选变化）</span>${this.renderNode(children[0])}</div>
      </div>`;
    }
    if (group && c.component === "Grid") return this.explore(group, children);
    if (c.component !== "Tabs") return html`<div class=${c.component}>${children.map(child => this.renderNode(child))}</div>`;
    return html`<div class="choices" role="group" aria-label=${c.label || "切换视图"}>
      ${c.children.map((id, i) => html`<button type="button" aria-pressed=${this.active === i}
        @click=${() => { this.active = i; this.requestUpdate(); }}>${this.state.nodes.find(n => n.id === id).label || id}</button>`)}
    </div>${children.map((child, i) => html`<div ?hidden=${i !== this.active}>${this.renderNode(child)}</div>`)}`;
  }

  explore({ plot, table, filter, measure }, children) {
    this.dataset.filterable = "";
    const { filters, tables, actions } = this.state;
    const data = tables.find(t => t.id === table.result_id);
    const dimension = data.fields.indexOf(filter.field);
    const col = data.fields.indexOf(measure.field);
    const chosen = filters.get(filter.id);
    const matches = data.rows.flatMap((row, i) => chosen === undefined || row[dimension] === chosen ? [i] : []);
    const single = chosen !== undefined && matches.length === 1;
    const chartKind = displayKind(this.state, plot);
    const mode = this.showTable ? "table" : chartKind;
    const change = kind => {
      this.showTable = kind === "table";
      this.requestUpdate();
      if (!this.showTable && kind !== chartKind) {
        this.send({ action: "restyle", component_id: plot.id, kind }, true);
        this.querySelector("d4-echarts")?.requestUpdate();
      }
    };
    return html`<div class="view-head">
      <div class="readout" aria-live="polite">
        <span>${single ? "当前筛选 · " + value(chosen) + " · " : ""}${plot.label || measure.label || measure.field}</span>
        ${single ? html`<button type="button" title="查看所选行的原始值"
          @click=${() => actions.openRef(data.id + "#row=" + matches[0] + "&col=" + data.columns[col], "", value(chosen) + " · " + (measure.label || measure.field))}>
          ${measureText(data.rows[matches[0]][col])} ↗</button>` : nothing}
      </div>
      <div class="modes" role="group" aria-label="展示方式">
        ${modes.map(([kind, name, path]) => kind !== "table" && kind !== plot.kind && !actions.interact ? nothing
          : html`<button type="button" aria-pressed=${kind === mode} @click=${() => change(kind)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
              stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${path}/></svg>${name}</button>`)}
      </div>
    </div>
    <div class="view-body" ?hidden=${this.showTable}>${this.renderNode(children[0])}</div>
    <div class="view-body" ?hidden=${!this.showTable}>${this.renderNode(children[1])}</div>
    <div class="view-hint" role="status">
      ${chosen === undefined ? "共 " + data.rows.length + " 行" : "已选 " + value(chosen) + " · " + matches.length + " 行"}
      <span>${this.showTable ? "点击单元格查看证据" : "点击数据点查看证据"}</span>
    </div>`;
  }

  filter(c, data) {
    const values = controlValues(c, data);
    const current = this.state.filters.get(c.id);
    const choose = chosen => {
      if (current === chosen && c.component === "Select") return;
      if (chosen === undefined) this.state.filters.delete(c.id); else this.state.filters.set(c.id, chosen);
      if (c.component === "Select") this.requestUpdate();
      invalidateFilters(this.state, c);
      this.send(chosen === undefined ? { action: "clear", component_id: c.id } : { action: "filter", component_id: c.id, value: chosen });
    };
    const title = c.label || c.field;
    if (c.component === "Select") return selector(this, title, values, current, choose);
    if (c.component === "Slider") {
      const position = Math.max(0, values.findIndex(candidate => Number(candidate) === Number(current)));
      return html`<label>${title} ≥ <output>${value(current ?? values[0])}</output>
        <input type="range" min="0" max=${values.length - 1} .value=${String(position)} @input=${event => {
          const candidate = values[event.target.valueAsNumber];
          this.querySelector("output").textContent = value(candidate);
          event.target.setAttribute("aria-valuetext", value(candidate));
          choose(candidate);
        }}></label>`;
    }
    const start = current?.start ?? "", end = current?.end ?? "";
    const change = () => {
      const [from, to] = [...this.querySelectorAll("input")].map(input => input.value);
      choose(!from && !to ? undefined : { ...(from && { start: from }), ...(to && { end: to }) });
    };
    return html`<div class="dates"><label>${title} 起<input type="date" .value=${start} @change=${change}></label>
      <label>止<input type="date" .value=${end} @change=${change}></label></div>`;
  }

  /** One reviewed cell, a bounded percentage scenario and the linear estimate it produces. */
  whatif(c, data, ref) {
    const col = data.fields.indexOf(c.field);
    const base = data.rows[c.row][col];
    const percent = this.state.scenarios.get(c.id) ?? 0;
    const projected = project(base, percent);
    return html`<div class="whatif">
      <button class="Metric" @click=${() => this.state.actions.openRef(ref(c.row, col), "", c.label || c.field)}>
        ${c.label || c.field}<b>${value(base)}</b><small>查看证据 ↗</small></button>
      <label>情景 ${percent > 0 ? "+" : ""}${percent}%
        <input type="range" min=${c.min} max=${c.max} step=${c.step} .value=${String(percent)}
          aria-label=${(c.label || c.field) + " 情景变化"}
          @input=${event => { this.state.scenarios.set(c.id, event.target.valueAsNumber); this.requestUpdate(); }}
          @change=${event => this.send({ action: "simulate", component_id: c.id, percent: event.target.valueAsNumber }, true)}></label>
      <p role="status">模拟值 <b>${projected === null ? "—" : projected}</b><small>线性估算，非实际数据；基准值不变</small></p>
    </div>`;
  }

  body(c, data) {
    const { openRef, openResult } = this.state.actions;
    if (layouts.includes(c.component)) return this.layout(c);
    if (c.component === "Text") return html`<strong>${c.label}</strong>`;
    if (c.component === "Artifact") return html`<div class="artifact"></div>`;
    if (c.component === "Trend") return html`
      <d4-trend-view .node=${c} .data=${data} .selection=${this.state.filters.get(c.id)}
        .openRef=${openRef} .onSelect=${value => {
          this.state.filters.set(c.id, value);
          this.send({ action: "filter", component_id: c.id, value }, !!this.state.actions.canvasStyle);
          this.requestUpdate();
        }}></d4-trend-view>`;
    if (controls.includes(c.component)) {
      const panels = this.state.nodes.filter(n => plots.includes(n.component) || n.component === "DataTable");
      const targets = this.state.group || panels.length < 2 ? [] : panels.filter(n => applies(c, { id: n.result_id }))
        .map(n => n.label || (n.component === "DataTable" ? "明细表" : "图表"));
      return html`${this.filter(c, data)}${targets.length ? html`<small class="filter-note">更新${[...new Set(targets)].join("、")}</small>` : nothing}`;
    }
    const ref = (i, j) => data.id + "#row=" + i + "&col=" + data.columns[j];
    if (c.component === "WhatIf") return this.whatif(c, data, ref);
    if ("row" in c) {
      const col = data.fields.indexOf(c.field);
      if (this.state.group) {
        const cell = data.rows[c.row][col];
        return html`<button type="button" class="source-cell" title=${(c.label || c.field) + " · 查看证据"}
          @click=${() => openRef(ref(c.row, col), "", [value(data.rows[c.row][data.fields.indexOf(this.state.group.filter.field)]), c.label || c.field].join(" · "))}>${c === this.state.group.measure ? measureText(cell) : value(cell)} ↗</button>`;
      }
      const fixed = this.state.nodes.some(n => controls.includes(n.component) && applies(n, data));
      return html`<button class=${c.component} @click=${() => openRef(ref(c.row, col), "", c.label || c.field)}>
        <span>${c.label || c.field}</span><b>${value(data.rows[c.row][col])}</b><small>${fixed ? "原始值 · " : ""}查看证据 ↗</small></button>`;
    }
    this.dataset.filterable = "";
    // A control filters its own result and every result it links, by the field declared for that link.
    const filters = [...this.state.filters].flatMap(([id, chosen]) => {
      // The paired chart keeps its comparison context. Only its matching table narrows to the selection.
      if (this.state.group?.plot === c) return [];
      const control = this.state.nodes.find(node => node.id === id);
      const field = control && applies(control, data) ? fieldOf(control, data) : undefined;
      return field ? [predicate(control, field, data, chosen)] : [];
    });
    const indexes = c.fields.map(f => data.fields.indexOf(f));
    const rows = data.rows.flatMap((row, i) => this.state.actions.matchesRow?.(data.id, row) !== false && filters.every(filter => filter(row))
      ? [{ cells: indexes.map(j => row[j]), i }] : []);
    this.points = rows;
    const figure = plots.includes(c.component);
    if (!rows.length && !figure) return html`<p role="status">当前筛选没有匹配数据</p>`;
    const start = this.page * 10;
    const kind = displayKind(this.state, c);
    const grouped = this.state.group;
    const alignment = figure ? [] : indexes.map(j => numericColumn(data.rows, j) ? "numeric-cell" : "");
    const changePage = by => {
      this.page += by;
      this.querySelector(".table-pan").scrollTop = 0;
      this.requestUpdate();
    };
    const content = html`${figure ? html`<div class="plot" ?hidden=${!rows.length} role="img" aria-label=${c.label || c.fields.join(" · ")}></div>
        ${!rows.length ? html`<p class="empty-plot" role="status">当前筛选没有匹配数据</p>` : nothing}`
      : html`<div class="scroll table-pan" tabindex="0" role="region" aria-label=${c.label || "明细表"}><table><thead><tr>${c.fields.map((f, i) => html`<th scope="col" class=${alignment[i]}>${c.column_labels?.[i] || f}</th>`)}</tr></thead>
        <tbody>${rows.slice(start, start + 10).map(({ cells, i }) => html`<tr>${cells.map((v, k) =>
          html`<td class=${alignment[k]}><button title="查看证据" @click=${() => openRef(ref(i, indexes[k]), "", [grouped && k === 1 && value(cells[0]), c.column_labels?.[k] || c.fields[k]].filter(Boolean).join(" · "))}>${grouped && k === 1 ? measureText(v) : value(v)}</button></td>`)}</tr>`)}</tbody></table></div>`}
      <div class="foot" ?hidden=${grouped && figure}>
      ${grouped ? nothing : html`<button @click=${() => openResult(data.id)}>原始结果 ↗</button>
      <span aria-live="polite">${rows.length} / ${data.rows.length} 行</span>`}
      ${!grouped && figure && switchable.includes(kind) && this.state.actions.interact ? html`
        <button @click=${() => {
          this.send({ action: "restyle", component_id: c.id, kind: kind === "bar" ? "line" : "bar" }, true);
          this.requestUpdate();
        }}>切换为${kind === "bar" ? "折线" : "柱状"}</button>` : nothing}
      ${figure ? nothing : html`<button type="button" aria-haspopup="dialog" data-table-zoom=${c.label || "明细表"}>放大表格</button>`}
      ${c.component === "DataTable" && rows.length > 10 ? html`
        <button ?disabled=${!start} @click=${() => changePage(-1)}>上一页</button>
        ${this.page + 1} / ${Math.ceil(rows.length / 10)}
        <button ?disabled=${start + 10 >= rows.length} @click=${() => changePage(1)}>下一页</button>` : nothing}</div>`;
    return figure ? content : html`<div data-table-panel>${content}</div>`;
  }

  render() {
    if (!this.controller?.props || !this.state) return nothing;
    const c = this.definition;
    this.hidden = Boolean(this.state.actions.canvasStyle?.hidden.includes(c.id));
    if (this.hidden) return nothing;
    const heading = this.state.group ? nothing : panelHeading(c, this.state.nodes);
    return html`${heading}${this.body(c, this.state.tables.find(t => t.id === c.result_id))}`;
  }

  updated(changes) {
    super.updated(changes);
    if (!this.controller?.props || !this.state) return;
    const c = this.definition;
    if (c.component === "Artifact") {
      const artifact = this.state.artifacts.find(item => item.id === c.artifact_id);
      const holder = this.querySelector(".artifact");
      if (holder && !holder.firstChild && artifact) holder.append(this.state.actions.buildChartCard(artifact, { animate: false }));
    }
    if (!plots.includes(c.component)) return;
    const plot = this.querySelector(".plot");
    if (this.graph?.element !== plot) {
      this.graph?.dispose();
      this.graph = plot ? createPlot(plot, this.state) : undefined;
    }
    const kind = displayKind(this.state, c);
    const visual = kind && kind !== (c.kind ?? c.mark) ? { ...c, [c.kind ? "kind" : "mark"]: kind } : c;
    this.graph?.update(visual, this.points);
  }

  disconnectedCallback() {
    this.graph?.dispose();
    this.graph = undefined;
    super.disconnectedCallback();
  }
}

const catalog = new Catalog("d4t4gent:analysis-v1", "1.0", [...layouts, ...leaves].map(name => {
  const tagName = "d4-" + name.toLowerCase();
  const schema = z.object({ slot: z.number().int().min(0).max(31),
    ...(layouts.includes(name) && { children: ChildListSchema }) }).strict();
  const api = { name, schema };
  class Element extends Panel { api = api; }
  customElements.define(tagName, Element);
  return { ...api, tagName, element: Element };
}));

customElements.define("d4-analysis", class extends HTMLElement {
  disconnectedCallback() { dispose(this); }
});

export async function flushView(host) {
  const current = contexts.get(host.surfaceState?.root);
  if (!current) return false;
  await flush(current);
  if (!current.status.hidden) current.status.scrollIntoView({ block: "nearest" });
  return host.isConnected && current.status.hidden && contexts.get(host.surfaceState?.root) === current;
}

function dispose(host) {
  const state = contexts.get(host.surfaceState?.root);
  if (state) {
    clearTimeout(state.timer);
    cancelFilters(state);
  }
  host.processor?.dispose();
  host.processor = undefined;
  host.surfaceState = undefined;
}

function caption(payload, nodes, group) {
  const notes = [payload.status === "preview"
    ? "分析进行中 · 筛选不保存，最终结论以完成后的答复为准"
    : group || nodes.some(node => controls.includes(node.component)) ? "" : "交互视图"];
  if (payload.review?.status === "limited") notes.push("适用范围有限：" + (payload.review.limitations ?? []).join(" · "));
  return notes.filter(Boolean).join(" · ");
}

/**
 * Move a mounted surface to a newer revision: a view-state reply, or A2UI data-model updates that
 * must each read back exactly as sent. Anything unexpected throws, and the caller reloads instead.
 */
function adopt(mounted, payload) {
  const state = contexts.get(mounted.root);
  if (payload.mode !== "state") {
    if (!Array.isArray(payload.messages) || !payload.messages.length || payload.messages.length > 32
      || JSON.stringify(payload).length > 620 * 1024) throw Error("Oversized patch");
    for (const raw of payload.messages) {
      const message = UpdateDataModelMessageSchema.parse(raw);
      const { surfaceId, path, value: next } = message.updateDataModel;
      if (surfaceId !== mounted.id || !/^\/(?:nodes\/(?:[0-9]|[12][0-9]|3[01])|tables|artifacts)$/.test(path)) throw Error("Unexpected patch target");
      if (JSON.stringify(mounted.surface.dataModel.get(path)) === JSON.stringify(next)) continue;
      mounted.processor.processMessages([message]);
      if (JSON.stringify(mounted.surface.dataModel.get(path)) !== JSON.stringify(next)) throw Error("Patch did not apply");
    }
    state.nodes = mounted.surface.dataModel.get("/nodes");
    state.tables = mounted.surface.dataModel.get("/tables");
    state.artifacts = mounted.surface.dataModel.get("/artifacts");
    // A restyle reply may predate more recent local picks waiting in the same queue.
    if (!state.queue.length) {
      const { filters, scenarios } = savedView(payload.view, state.nodes);
      state.filters = filters;
      state.scenarios = scenarios;
    }
    state.group = !state.actions.canvasStyle && groupedView(state.nodes);
  }
  // Never attach a rejected local selection to a later confirmed revision.
  state.confirmed = payload.view;
  state.revision = mounted.revision = payload.revision;
  state.caption.textContent = caption(payload, state.nodes, state.group);
  state.status.textContent = "";
  state.status.hidden = true;
  if (payload.mode !== "state") for (const panel of state.host.querySelectorAll("*")) panel.requestUpdate?.();
}

/**
 * Mount the view of one task, or move an already mounted one forward. `payload` may be a full
 * snapshot, a patch or a state reply; `null` fetches the re-authorized snapshot.
 */
export async function mount(host, id, payload, actions) {
  let mounted = host.surfaceState;
  if (mounted && mounted.id !== id) {
    dispose(host);
    mounted = undefined;
  }
  if (mounted && payload) {
    if (payload.revision <= mounted.revision && payload.status === mounted.status) return;
    if (payload.mode === "state" || (payload.mode === "patch" && payload.base_revision === mounted.revision)) {
      try {
        adopt(mounted, payload);
        return;
      } catch {
        // Fall through: the snapshot endpoint re-authorizes and recompiles the whole view.
      }
    }
  }
  if (mounted) dispose(host);
  const snapshot = payload?.mode === "replace" ? payload : await actions.fetch();
  const input = snapshot.messages?.[0]?.createSurface;
  if (snapshot.messages?.length !== 1 || input?.surfaceId !== id || input.catalogId !== catalog.id || input.sendDataModel
    || !Array.isArray(input.components) || !input.components.length || input.components.length > 32
    || JSON.stringify(snapshot).length > 620 * 1024) throw Error("Unknown surface");
  const message = CreateSurfaceMessageSchema.parse(snapshot.messages[0]);
  const processor = host.processor = new MessageProcessor([catalog], undefined, { validationConfig: STRICT_VALIDATION });
  let surface;
  processor.onSurfaceCreated(model => { surface = model; });
  processor.processMessages([message]);
  if (!surface) throw Error("Invalid surface");
  const root = new A2uiSurface();
  const nodes = surface.dataModel.get("/nodes");
  const group = !actions.canvasStyle && groupedView(nodes);
  const { filters, scenarios } = savedView(snapshot.view, nodes);
  const style = document.createElement("style");
  style.textContent = styles;
  const bar = document.createElement("div");
  bar.className = "scope bar";
  const captionEl = document.createElement("span");
  captionEl.className = "scope note";
  captionEl.textContent = caption(snapshot, nodes, group);
  const trend = nodes.find(n => n.component === "Trend");
  if (group || trend) {
    const result = document.createElement("button");
    result.type = "button";
    result.className = "source-result";
    result.textContent = "原始结果 ↗";
    result.onclick = () => actions.openResult((trend || group.table).result_id);
    bar.append(result);
  }
  if (actions.followUp && snapshot.status === "published") {
    const ask = document.createElement("button");
    ask.type = "button";
    ask.textContent = "追问此视图";
    ask.onclick = async () => {
      const current = contexts.get(root);
      ask.disabled = true;
      try { await flush(current); } finally { ask.disabled = false; }
      if (!root.isConnected || host.surfaceState?.root !== root) return;
      if (!current.status.hidden) {
        current.status.scrollIntoView({ block: "nearest" });
        return;
      }
      actions.followUp({
        revision: current.revision,
        title: current.nodes.find(n => n.component === "Text" && n.label)?.label ||
          current.nodes.find(n => (n.children || n.component === "Trend") && n.label)?.label,
        filters: current.nodes.filter(n => current.filters.has(n.id)).map(n => {
          const value = current.filters.get(n.id);
          if (n.component !== "Trend") return { label: n.label || n.field, type: n.component, value };
          const split = n.groups[value.split];
          const field = value.focus ? split?.fields[value.focus - 1] : n.measure_label || n.fields[1];
          return { label: [split?.label, field].filter(Boolean).join(" · "), type: "Trend", value };
        }),
        scenarios: current.nodes.filter(n => current.scenarios.has(n.id)).map(n => ({
          label: n.label || n.field, percent: current.scenarios.get(n.id),
        })),
      });
    };
    bar.append(ask);
  }
  const status = document.createElement("p");
  status.className = "scope";
  status.setAttribute("role", "status");
  status.hidden = true;
  contexts.set(root, { host, id, group, revision: snapshot.revision, confirmed: snapshot.view, actions, filters, scenarios, queue: [], timer: 0,
    caption: captionEl, status, nodes, tables: surface.dataModel.get("/tables"), artifacts: surface.dataModel.get("/artifacts") });
  root.surface = surface;
  host.replaceChildren(style, captionEl, status, root, bar);
  host.surfaceState = { id, revision: snapshot.revision, status: snapshot.status, processor, surface, root };
  await root.updateComplete;
  if (!root.firstElementChild) throw Error("Empty surface");
  if (snapshot.status === "published" && actions.onResultLabels && host.surfaceState?.root === root) {
    const labels = new Map();
    for (const node of nodes) {
      if (!["DataTable", "Trend"].includes(node.component) || labels.has(node.result_id)) continue;
      const title = node.label?.trim() || group?.summary.label;
      if (title) labels.set(node.result_id, title);
    }
    if (labels.size) actions.onResultLabels(labels);
  }
}
