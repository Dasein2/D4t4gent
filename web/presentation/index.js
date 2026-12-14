import { A2uiLitElement, A2uiSurface } from "@a2ui/lit";
import { Catalog, MessageProcessor, STRICT_VALIDATION } from "@a2ui/web_core";
import { ChildListSchema, CreateSurfaceMessageSchema, UpdateDataModelMessageSchema } from "@a2ui/web_core/v1_0";
import { html, nothing } from "lit";
import { z } from "zod3";
import { draw } from "./plots.js";
import { project } from "./whatif.js";
import { applies, controlValues, fieldOf, predicate, savedView } from "./state.js";
import styles from "./style.css" with { type: "text" };

const layouts = ["Row", "Column", "Grid", "Card", "Tabs"];
const leaves = ["Text", "Metric", "EvidenceLink", "DataTable", "Select", "Slider", "DateRange", "Artifact", "ECharts", "VegaLite", "Mermaid", "WhatIf"];
const plots = ["ECharts", "VegaLite", "Mermaid"];
const controls = ["Select", "Slider", "DateRange"];
const switchable = ["bar", "line"];
const contexts = new WeakMap();
const value = cell => cell === null ? "空值" : String(cell);
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");

/**
 * Send queued interactions one at a time, each on the revision the previous reply confirmed. A
 * rejected interaction stops the queue; a conflict reloads the re-authorized snapshot.
 */
async function flush(state) {
  const { interact, apply } = state.actions;
  if (!interact || state.saving) return;
  state.saving = true;
  try {
    while (state.queue.length) {
      const input = state.queue.shift();
      try {
        await apply(await interact({ ...input, surface_id: state.id, revision: state.revision, idempotency_key: token() }));
      } catch (error) {
        const conflict = error?.status === 409;
        state.status.textContent = conflict ? "视图已更新，正在重新加载…" : "操作未保存：" + (error?.message || "未知错误");
        state.status.hidden = false;
        state.queue.length = 0;
        if (conflict) await apply(null).catch(() => undefined);
        break;
      }
    }
  } finally {
    state.saving = false;
  }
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
    state.queue.push(input);
    clearTimeout(state.timer);
    if (now) void flush(state);
    else state.timer = setTimeout(() => void flush(state), 600);
  }

  layout(c) {
    const children = this.controller.props.children;
    if (c.component !== "Tabs") return html`<div class=${c.component}>${children.map(child => this.renderNode(child))}</div>`;
    return html`<div class="choices" role="group" aria-label=${c.label || "切换视图"}>
      ${c.children.map((id, i) => html`<button type="button" aria-pressed=${this.active === i}
        @click=${() => { this.active = i; this.requestUpdate(); }}>${this.state.nodes.find(n => n.id === id).label || id}</button>`)}
    </div>${children.map((child, i) => html`<div ?hidden=${i !== this.active}>${this.renderNode(child)}</div>`)}`;
  }

  filter(c, data) {
    const values = controlValues(c, data);
    const current = this.state.filters.get(c.id);
    const choose = chosen => {
      if (chosen === undefined) this.state.filters.delete(c.id); else this.state.filters.set(c.id, chosen);
      for (const panel of this.state.host.querySelectorAll("[data-filterable]")) {
        panel.page = 0;
        panel.requestUpdate();
      }
      this.send(chosen === undefined ? { action: "clear", component_id: c.id } : { action: "filter", component_id: c.id, value: chosen });
    };
    const title = c.label || c.field;
    if (c.component === "Select") {
      const selected = values.findIndex(candidate => candidate === current);
      return html`<label>${title}
        <select @change=${event => {
          const picked = event.target.value;
          choose(picked === "" ? undefined : values[Number(picked)]);
        }}><option value="" ?selected=${selected < 0}>全部</option>${values.map((candidate, i) => html`<option value=${i} ?selected=${i === selected}>${value(candidate)}</option>`)}</select></label>`;
    }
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
      <button class="Metric" @click=${() => this.state.actions.openRef(ref(c.row, col))}>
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
    if (controls.includes(c.component)) return this.filter(c, data);
    const ref = (i, j) => data.id + "#row=" + i + "&col=" + data.columns[j];
    if (c.component === "WhatIf") return this.whatif(c, data, ref);
    if ("row" in c) {
      const col = data.fields.indexOf(c.field);
      return html`<button class=${c.component} @click=${() => openRef(ref(c.row, col))}>
        ${c.label || c.field}<b>${value(data.rows[c.row][col])}</b><small>查看证据 ↗</small></button>`;
    }
    this.dataset.filterable = "";
    // A control filters its own result and every result it links, by the field declared for that link.
    const filters = [...this.state.filters].flatMap(([id, chosen]) => {
      const control = this.state.nodes.find(node => node.id === id);
      const field = control && applies(control, data) ? fieldOf(control, data) : undefined;
      return field ? [predicate(control, field, data, chosen)] : [];
    });
    const indexes = c.fields.map(f => data.fields.indexOf(f));
    const rows = data.rows.flatMap((row, i) => this.state.actions.matchesRow?.(data.id, row) !== false && filters.every(filter => filter(row))
      ? [{ cells: indexes.map(j => row[j]), i }] : []);
    this.points = rows;
    if (!rows.length) return html`<p role="status">当前筛选没有匹配数据</p>`;
    const start = this.page * 10;
    const kind = c.kind ?? c.mark;
    const figure = plots.includes(c.component);
    return html`${figure ? html`<div class="plot" role="img" aria-label=${c.label || c.fields.join(" · ")}></div>`
      : html`<div class="scroll"><table><thead><tr>${c.fields.map((f, i) => html`<th scope="col">${c.column_labels?.[i] || f}</th>`)}</tr></thead>
        <tbody>${rows.slice(start, start + 10).map(({ cells, i }) => html`<tr>${cells.map((v, k) =>
          html`<td><button @click=${() => openRef(ref(i, indexes[k]))}>${value(v)}</button></td>`)}</tr>`)}</tbody></table></div>`}
      <div class="foot"><button @click=${() => openResult(data.id)}>原始结果 ↗</button>
      <span aria-live="polite">${rows.length} / ${data.rows.length} 行</span>
      ${figure && switchable.includes(kind) && this.state.actions.interact ? html`
        <button @click=${() => this.send({ action: "restyle", component_id: c.id, kind: kind === "bar" ? "line" : "bar" }, true)}>切换为${kind === "bar" ? "折线" : "柱状"}</button>` : nothing}
      ${c.component === "DataTable" && rows.length > 10 ? html`
        <button ?disabled=${!start} @click=${() => { this.page--; this.requestUpdate(); }}>上一页</button>
        ${this.page + 1} / ${Math.ceil(rows.length / 10)}
        <button ?disabled=${start + 10 >= rows.length} @click=${() => { this.page++; this.requestUpdate(); }}>下一页</button>` : nothing}</div>`;
  }

  render() {
    if (!this.controller?.props || !this.state) return nothing;
    const c = this.definition;
    this.hidden = Boolean(this.state.actions.canvasStyle?.hidden.includes(c.id));
    if (this.hidden) return nothing;
    const title = c.label && !["Text", "Metric", "EvidenceLink", "WhatIf", ...controls].includes(c.component);
    return html`${title ? html`<h4>${c.label}</h4>` : nothing}${this.body(c, this.state.tables.find(t => t.id === c.result_id))}`;
  }

  updated(changes) {
    super.updated(changes);
    if (!this.controller?.props || !this.state) return;
    const c = this.definition;
    if (c.component === "Artifact") {
      const artifact = this.state.artifacts.find(item => item.id === c.artifact_id);
      const holder = this.querySelector(".artifact");
      if (!holder.firstChild && artifact) holder.append(this.state.actions.buildChartCard(artifact, { animate: false }));
    }
    if (!plots.includes(c.component)) return;
    this.cleanup?.();
    const plot = this.querySelector(".plot");
    if (plot) this.cleanup = draw(plot, c, this.points, this.state);
  }

  disconnectedCallback() {
    this.cleanup?.();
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
  disconnectedCallback() { clearTimeout(contexts.get(this.surfaceState?.root)?.timer); this.processor?.dispose(); }
});

function dispose(host) {
  clearTimeout(contexts.get(host.surfaceState?.root)?.timer);
  host.processor?.dispose();
  host.processor = undefined;
  host.surfaceState = undefined;
}

function caption(payload, nodes) {
  const notes = [payload.status === "preview"
    ? "分析进行中 · 预览仅含已复核的原始数据，筛选不保存，最终结论以完成后的答复为准"
    : nodes.some(node => controls.includes(node.component))
      ? "筛选仅更新图表和表格，指标卡保留原值" : "交互视图"];
  if (payload.review?.status === "limited") notes.push("适用范围有限：" + (payload.review.limitations ?? []).join(" · "));
  if (nodes.some(node => node.link?.length)) notes.push("联动筛选按控件声明的字段作用于关联结果");
  return notes.join(" · ");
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
    const { filters, scenarios } = savedView(payload.view, state.nodes);
    state.filters = filters;
    state.scenarios = scenarios;
  }
  // A state reply confirmed what the controls already show, so only the revision moves.
  state.revision = mounted.revision = payload.revision;
  state.caption.textContent = caption(payload, state.nodes);
  state.status.textContent = "";
  state.status.hidden = true;
  for (const panel of state.host.querySelectorAll("*")) panel.requestUpdate?.();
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
  const { filters, scenarios } = savedView(snapshot.view, nodes);
  const style = document.createElement("style");
  style.textContent = styles;
  const bar = document.createElement("div");
  bar.className = "scope bar";
  const captionEl = document.createElement("span");
  captionEl.textContent = caption(snapshot, nodes);
  bar.append(captionEl);
  if (actions.followUp) {
    const ask = document.createElement("button");
    ask.type = "button";
    ask.textContent = "追问此视图";
    ask.onclick = () => actions.followUp({
      surface_id: id, revision: snapshot.revision,
      filters: [...filters].map(([component, chosen]) => ({ component, chosen })),
      scenarios: [...scenarios].map(([component, percent]) => ({ component, percent })),
    });
    bar.append(ask);
  }
  const status = document.createElement("p");
  status.className = "scope";
  status.setAttribute("role", "status");
  status.hidden = true;
  contexts.set(root, { host, id, revision: snapshot.revision, actions, filters, scenarios, queue: [], timer: 0, saving: false,
    caption: captionEl, status, nodes, tables: surface.dataModel.get("/tables"), artifacts: surface.dataModel.get("/artifacts") });
  root.surface = surface;
  host.replaceChildren(style, bar, status, root);
  host.surfaceState = { id, revision: snapshot.revision, status: snapshot.status, processor, surface, root };
  await root.updateComplete;
  if (!root.firstElementChild) throw Error("Empty surface");
}
