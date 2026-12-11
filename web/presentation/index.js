import { A2uiLitElement, A2uiSurface } from "@a2ui/lit";
import { Catalog, MessageProcessor, STRICT_VALIDATION } from "@a2ui/web_core";
import { ChildListSchema, CreateSurfaceMessageSchema } from "@a2ui/web_core/v1_0";
import { html, nothing } from "lit";
import { z } from "zod3";
import { draw } from "./plots.js";
import styles from "./style.css" with { type: "text" };

const layouts = ["Row", "Column", "Grid", "Card", "Tabs"];
const leaves = ["Text", "Metric", "EvidenceLink", "DataTable", "Select", "Slider", "DateRange", "Artifact", "ECharts", "VegaLite", "Mermaid"];
const plots = ["ECharts", "VegaLite", "Mermaid"];
const contexts = new WeakMap();
const value = cell => cell === null ? "空值" : String(cell);

class Panel extends A2uiLitElement {
  active = 0;
  page = 0;
  get state() { return contexts.get(this.closest("a2ui-surface")); }
  get definition() { return this.state.nodes[this.controller.props.slot]; }

  layout(c) {
    const children = this.controller.props.children;
    if (c.component !== "Tabs") return html`<div class=${c.component}>${children.map(child => this.renderNode(child))}</div>`;
    return html`<div class="choices" role="group" aria-label=${c.label || "切换视图"}>
      ${c.children.map((id, i) => html`<button type="button" aria-pressed=${this.active === i}
        @click=${() => { this.active = i; this.requestUpdate(); }}>${this.state.nodes.find(n => n.id === id).label || id}</button>`)}
    </div>${children.map((child, i) => html`<div ?hidden=${i !== this.active}>${this.renderNode(child)}</div>`)}`;
  }

  filter(c, data) {
    const index = data.fields.indexOf(c.field);
    const values = [...new Set(data.rows.map(row => row[index]))];
    const update = predicate => {
      this.state.filters.set(c.id, { result: data.id, predicate });
      for (const panel of this.state.host.querySelectorAll("[data-filterable]")) {
        panel.page = 0;
        panel.requestUpdate();
      }
    };
    const title = c.label || c.field;
    if (c.component === "Select") return html`<label>${title}
      <select @change=${e => {
        const selected = e.target.value;
        update(row => selected === "" || row[index] === values[Number(selected)]);
      }}><option value="">全部</option>${values.map((v, i) => html`<option value=${i}>${value(v)}</option>`)}</select></label>`;
    if (c.component === "Slider") {
      values.sort((a, b) => Number(a) - Number(b));
      return html`<label>${title} ≥ <output>${values[0]}</output>
        <input type="range" min="0" max=${values.length - 1} value="0" @input=${e => {
          const v = values[e.target.valueAsNumber];
          this.querySelector("output").textContent = value(v);
          e.target.setAttribute("aria-valuetext", value(v));
          update(row => Number(row[index]) >= Number(v));
        }}></label>`;
    }
    const change = () => {
      const [start, end] = [...this.querySelectorAll("input")].map(el => el.value);
      update(row => (!start || row[index] >= start) && (!end || row[index] <= end));
    };
    return html`<div class="dates"><label>${title} 起<input type="date" @change=${change}></label>
      <label>止<input type="date" @change=${change}></label></div>`;
  }

  body(c, data) {
    const { openRef, openResult } = this.state.actions;
    if (layouts.includes(c.component)) return this.layout(c);
    if (c.component === "Text") return html`<strong>${c.label}</strong>`;
    if (c.component === "Artifact") return html`<div class="artifact"></div>`;
    if (["Select", "Slider", "DateRange"].includes(c.component)) return this.filter(c, data);
    const ref = (i, j) => data.id + "#row=" + i + "&col=" + data.columns[j];
    if ("row" in c) {
      const col = data.fields.indexOf(c.field);
      return html`<button class=${c.component} @click=${() => openRef(ref(c.row, col))}>
        ${c.label || c.field}<b>${value(data.rows[c.row][col])}</b><small>查看证据 ↗</small></button>`;
    }
    this.dataset.filterable = "";
    const filters = [...this.state.filters.values()].filter(f => f.result === data.id);
    const indexes = c.fields.map(f => data.fields.indexOf(f));
    const rows = data.rows.flatMap((row, i) => filters.every(f => f.predicate(row))
      ? [{ cells: indexes.map(j => row[j]), i }] : []);
    this.points = rows;
    if (!rows.length) return html`<p role="status">当前筛选没有匹配数据</p>`;
    const start = this.page * 10;
    return html`${plots.includes(c.component) ? html`<div class="plot" role="img" aria-label=${c.label || c.fields.join(" · ")}></div>`
      : html`<div class="scroll"><table><thead><tr>${c.fields.map(f => html`<th>${f}</th>`)}</tr></thead>
        <tbody>${rows.slice(start, start + 10).map(({ cells, i }) => html`<tr>${cells.map((v, k) =>
          html`<td><button @click=${() => openRef(ref(i, indexes[k]))}>${value(v)}</button></td>`)}</tr>`)}</tbody></table></div>`}
      <div class="foot"><button @click=${() => openResult(data.id)}>原始结果 ↗</button>
      <span aria-live="polite">${rows.length} / ${data.rows.length} 行</span>
      ${c.component === "DataTable" && rows.length > 10 ? html`
        <button ?disabled=${!start} @click=${() => { this.page--; this.requestUpdate(); }}>上一页</button>
        ${this.page + 1} / ${Math.ceil(rows.length / 10)}
        <button ?disabled=${start + 10 >= rows.length} @click=${() => { this.page++; this.requestUpdate(); }}>下一页</button>` : nothing}</div>`;
  }

  render() {
    if (!this.controller?.props || !this.state) return nothing;
    const c = this.definition;
    const title = c.label && !["Text", "Metric", "EvidenceLink", "Select", "Slider", "DateRange"].includes(c.component);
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
  disconnectedCallback() { this.processor?.dispose(); }
});

export async function mount(host, id, payload, actions) {
  const input = payload.messages?.[0]?.createSurface;
  if (payload.messages?.length !== 1 || input?.surfaceId !== id || input.catalogId !== catalog.id || input.sendDataModel
    || !Array.isArray(input.components) || !input.components.length || input.components.length > 32
    || JSON.stringify(payload).length > 620 * 1024) throw Error("Unknown surface");
  const message = CreateSurfaceMessageSchema.parse(payload.messages[0]);
  const processor = host.processor = new MessageProcessor([catalog], undefined, { validationConfig: STRICT_VALIDATION });
  let surface;
  processor.onSurfaceCreated(model => { surface = model; });
  processor.processMessages([message]);
  if (!surface) throw Error("Invalid surface");
  const root = new A2uiSurface();
  contexts.set(root, { host, actions, filters: new Map(), nodes: surface.dataModel.get("/nodes"), tables: surface.dataModel.get("/tables"), artifacts: surface.dataModel.get("/artifacts") });
  root.surface = surface;
  const style = document.createElement("style");
  style.textContent = styles;
  const note = document.createElement("div");
  note.className = "scope";
  note.textContent = payload.review.status === "limited" ? "适用范围有限 · " + payload.review.limitations.join(" · ")
    : "交互视图 · 筛选仅影响同一结果的图表和表格，指标保留复核原值";
  host.replaceChildren(style, note, root);
  await root.updateComplete;
  if (!root.firstElementChild) throw Error("Empty surface");
}
