import { LitElement, html, svg, nothing, unsafeCSS } from "lit";
import { amount, percent, trendModel } from "../../src/presentation/trend-model.ts";
import styles from "./trend.css" with { type: "text" };
import tableStyles from "../table-dialog.css" with { type: "text" };

const clamp = (n, min, max) => Math.min(Math.max(n, min), max);
const short = date => date.slice(5).replace("-", "/");
const same = (p, q) => p.a === q.a && p.b === q.b && p.split === q.split && p.focus === q.focus;
const sign = n => n > 0n ? "+" : "";
const tint = n => n < 0n ? "loss" : n > 0n ? "gain" : "";
const abs = n => n < 0n ? -n : n;
const perPage = 7;
const left = 52, right = 15, bottom = 188;

class TrendView extends LitElement {
  static properties = Object.fromEntries(["node", "data", "selection", "onSelect", "openRef"].map(k => [k, { attribute: false }]));
  static styles = [unsafeCSS(styles), unsafeCSS(tableStyles)];

  width = 480;
  page = 0;
  previous = false;
  history = [];

  connectedCallback() {
    super.connectedCallback();
    if (this.plot) this.observer.observe(this.plot);
  }
  firstUpdated() {
    this.plot = this.renderRoot.querySelector(".plot");
    this.observer = new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width);
      if (w > left + right && w !== this.width) {
        this.width = w;
        this.requestUpdate();
      }
    });
    this.observer.observe(this.plot);
  }
  disconnectedCallback() {
    this.observer?.disconnect();
    this.cancel();
    if (this.reserved) this.reserved.style.removeProperty("min-height");
    super.disconnectedCallback();
  }
  // Shorter tables can clamp scrollTop to a new maximum, or re-center an open dialog.
  // Reserve only the space needed to keep the reader's position, outside the data table.
  anchor() {
    const holder = this.closest("d4-analysis") || this;
    const dialog = this.closest("dialog");
    const viewport = dialog || this.closest("#messages");
    if (!viewport) return;
    const spare = dialog ? 0 : Math.max(0, viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop);
    const height = Math.max(0, holder.getBoundingClientRect().height - spare);
    this.reserved = holder;
    holder.style.minHeight = height ? height + "px" : "";
  }
  willUpdate(changed) {
    const reset = changed.has("data") || changed.has("node");
    if (reset) {
      this.model = trendModel({ ...this.data, groups: this.node.groups });
      this.series = null;
    }
    if (reset || changed.has("selection")) {
      const next = this.model.selection(this.selection ?? this.model.initial);
      if (reset || !same(this.pick, next)) {
        this.cancel();
        this.pick = next;
        this.history = [];
        this.page = 0;
        this.previous = false;
      }
    }
  }
  commit(next, before = this.pick, remember = true) {
    if (before.b - before.a !== next.b - next.a || before.split !== next.split) this.anchor();
    this.pick = next;
    this.requestUpdate();
    if (same(before, next)) return;
    if (remember) {
      this.history.push(before);
      if (this.history.length > 40) this.history.shift();
    }
    this.page = Math.min(this.page, Math.floor((next.b - next.a) / perPage));
    if (next.a <= next.b - next.a) this.previous = false;
    const { a, b, split, focus } = next;
    this.onSelect?.({ start: this.model.dates[a], end: this.model.dates[b], split, focus });
  }
  get col() {
    const { split, focus } = this.pick;
    return focus ? this.model.splits[split].cols[focus - 1] : 0;
  }
  get size() { return this.model.dates.length; }
  get measure() { return this.node.measure_label || this.node.fields[1]; }
  get step() { return (this.width - left - right) / this.size; }
  x(i) { return left + (i + 0.5) * this.step; }
  money(v) { return amount(v, this.model.scale); }
  range(a, b) {
    const dates = this.model.dates;
    const format = dates[a].slice(0, 4) === dates[b].slice(0, 4) ? short : d => d;
    return format(dates[a]) + (a === b ? "" : " – " + format(dates[b]));
  }
  source(i, col) {
    this.openRef?.(this.data.id + "#row=" + i + "&col=" + this.data.columns[col + 1], "",
      this.model.dates[i] + " · " + this.node.fields[col + 1]);
  }

  // Each pointer sample replaces the last one. No pointer movement queues a server operation.
  index(clientX, rect) {
    const px = (clientX - rect.left) * this.width / rect.width;
    return clamp(Math.floor((px - left) / this.step), 0, this.size - 1);
  }
  start(e) {
    if (e.button !== 0 || this.drag || !e.isPrimary) return;
    this.anchor();
    const rect = this.plot.getBoundingClientRect();
    const at = this.index(e.clientX, rect);
    const mode = e.target.closest("[data-edge]")?.dataset.edge ||
      (at >= this.pick.a && at <= this.pick.b && !e.shiftKey ? "move" : "draw");
    this.drag = { before: this.pick, rect, at, mode, id: e.pointerId, x: e.clientX };
    this.plot.setPointerCapture(e.pointerId);
    this.ownerDocument.addEventListener("keydown", this.escape, true);
    this.plot.toggleAttribute("dragging", true);
    this.hideTip();
  }
  move(e) {
    if (this.drag && this.drag.id !== e.pointerId) return;
    this.latest = e.clientX;
    this.frame ??= requestAnimationFrame(() => {
      this.frame = undefined;
      if (this.drag) this.dragTo(this.latest);
      else this.showTip(this.index(this.latest, this.plot.getBoundingClientRect()));
    });
  }
  shifted(p, by) {
    const offset = clamp(by, -p.a, this.size - 1 - p.b);
    return { ...p, a: p.a + offset, b: p.b + offset };
  }
  dragTo(x) {
    const { mode, at, before, rect } = this.drag;
    const i = this.index(x, rect);
    let next;
    if (mode === "move") next = this.shifted(before, i - at);
    else if (mode === "draw") next = { ...before, a: Math.min(at, i), b: Math.max(at, i) };
    else {
      const by = Math.round((x - this.drag.x) * this.width / rect.width / this.step);
      next = mode === "a" ? { ...before, a: clamp(before.a + by, 0, before.b) }
        : { ...before, b: clamp(before.b + by, before.a, this.size - 1) };
    }
    if (!same(next, this.pick)) { this.pick = next; this.requestUpdate(); }
  }
  finish(e) {
    if (this.drag?.id !== e.pointerId) return;
    const { before } = this.drag;
    this.dragTo(e.clientX);
    this.drag = null;
    this.ownerDocument.removeEventListener("keydown", this.escape, true);
    this.hideTip();
    this.plot.removeAttribute("dragging");
    this.commit(this.pick, before);
  }
  escape = e => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    this.cancel();
  };
  cancel() {
    this.hideTip();
    if (!this.drag) return;
    const { before, id } = this.drag;
    this.ownerDocument.removeEventListener("keydown", this.escape, true);
    this.drag = null;
    if (this.plot.hasPointerCapture(id)) this.plot.releasePointerCapture(id);
    this.plot.removeAttribute("dragging");
    this.pick = before;
    this.requestUpdate();
  }
  key(e, edge) {
    const p = this.pick;
    if (e.key === "Enter") return this.source(p[edge], this.col);
    const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: 1, ArrowDown: -1, PageUp: 7, PageDown: -7,
      Home: -this.size, End: this.size }[e.key];
    if (delta === undefined || this.drag) return;
    e.preventDefault();
    this.commit(e.shiftKey ? this.shifted(p, delta) : { ...p, [edge]: edge === "a"
      ? clamp(p.a + delta, 0, p.b) : clamp(p.b + delta, p.a, this.size - 1) });
    this.showTip(this.pick[edge]);
  }
  hideTip() {
    cancelAnimationFrame(this.frame);
    this.frame = undefined;
    if (this.plot) this.plot.querySelector(".hair").hidden = true;
  }
  showTip(i) {
    const hair = this.plot.querySelector(".hair");
    hair.hidden = false;
    hair.style.left = this.x(i) + "px";
    hair.style.setProperty("--y", this.series.y[i] + "px");
    hair.style.setProperty("--offset", clamp(this.x(i) - 75, 0, Math.max(0, this.width - 150)) - this.x(i) + "px");
    hair.firstElementChild.textContent = this.model.dates[i] + " · " + this.money(this.model.values[i][this.col]);
  }

  // Coordinates alone use floating point. Subtract in fixed-point first to preserve small changes.
  geometry() {
    const col = this.col;
    if (this.series?.col === col && this.series.width === this.width) return this.series;
    this.hideTip();
    const v = this.model.values.map(row => row[col]);
    let lo = v[0], hi = lo;
    for (const n of v) { if (n < lo) lo = n; if (n > hi) hi = n; }
    const span = hi - lo;
    const pad = span / 10n || 1n;
    lo = lo >= 0n && lo < pad && hi > 0n ? 0n : lo - pad;
    hi += pad;
    const y = v.map(n => bottom - Number(n - lo) / Number(hi - lo) * (bottom - 14));
    const path = y.map((py, i) => (i ? "L" : "M") + this.x(i).toFixed(2) + "," + py.toFixed(2)).join("");
    const magnitude = 10n ** BigInt(Math.max(0, ((hi - lo) / 4n).toString().length - 1));
    const tick = [1n, 2n, 5n, 10n].map(n => n * magnitude).find(n => n * 5n >= hi - lo);
    const first = lo - lo % tick + (lo % tick > 0n ? tick : 0n);
    const axes = Array.from({ length: Number((hi - first) / tick) + 1 }, (_, i) => {
      const n = first + tick * BigInt(i);
      const py = bottom - Number(n - lo) / Number(hi - lo) * (bottom - 14);
      const value = this.money(n);
      const trimmed = value.includes(".") ? value.replace(/\.?0+$/, "") : value;
      const label = trimmed.length > 7 ? new Intl.NumberFormat("zh-CN", { notation: "compact", maximumSignificantDigits: 4 })
        .format(Number(n) / 10 ** this.model.scale) : trimmed;
      return { n, py, value, label };
    }).filter((tick, i, all) => all.findIndex(t => t.label === tick.label) === i);
    return this.series = { col, width: this.width, y, path, axes };
  }

  handle(edge, x) {
    const { a, b } = this.pick;
    const start = edge === "a", i = this.pick[edge];
    const offset = this.step * (b - a + 1) < 36 ? (start ? -24 : 24) : 0;
    return html`<div tabindex="0" role="slider" aria-label=${start ? "开始日期" : "结束日期"}
      data-edge=${edge} style="left:${x}px;--offset:${offset}px"
      aria-valuemin=${start ? 0 : a} aria-valuemax=${start ? b : this.size - 1}
      aria-valuenow=${i} aria-valuetext=${this.model.dates[i]} aria-describedby="tips"
      @keydown=${e => this.key(e, edge)} @focus=${() => this.showTip(i)} @blur=${this.hideTip}></div>`;
  }
  chart(n, prior) {
    const { a, b } = this.pick;
    const { y, path, axes } = this.geometry();
    const x1 = this.x(a - 0.5), x2 = this.x(b + 0.5);
    const ticks = Math.min(this.size, Math.max(2, Math.floor((this.width - left) / 58)));
    return html`
      <div class="plot" @pointerdown=${this.start} @pointermove=${this.move} @pointerup=${this.finish}
        @pointercancel=${this.cancel} @lostpointercapture=${() => { if (this.drag) this.cancel(); }}
        @pointerleave=${() => { if (!this.drag) this.hideTip(); }}>
        <svg width="100%" height="218" aria-hidden="true" viewBox="0 0 ${this.width} 218" preserveAspectRatio="none">
          <defs>
            <linearGradient id="fade" x2="0" y2="1"><stop stop-color="var(--blue)" stop-opacity=".16"/>
              <stop offset="1" stop-color="var(--blue)" stop-opacity=".01"/></linearGradient>
            <clipPath id="active"><rect x=${x1} y="0" width=${x2 - x1} height="190"/></clipPath>
          </defs>
          ${axes.map(t => svg`<line x1=${left} x2=${this.width - right} y1=${t.py} y2=${t.py}
            stroke="var(--rule)" stroke-dasharray="3 4"/>
            <text x=${left - 6} y=${t.py + 4} text-anchor="end"><title>${t.value}</title>${t.label}</text>`)}
          ${prior ? svg`<rect x=${this.x(a - n - 0.5)} width=${x2 - x1} y="4" height="186" fill="var(--shade)"/>` : nothing}
          <rect x=${x1} width=${x2 - x1} y="4" height="186" fill="var(--wash)"/>
          <path d=${path + "V" + bottom + "H" + this.x(0) + "Z"} fill="url(#fade)"/>
          <path d=${path} stroke="var(--blue)" stroke-width="1.9" stroke-linejoin="round" fill="none"/>
          <path d=${path} stroke="var(--blue)" stroke-width="3" stroke-linejoin="round" fill="none" clip-path="url(#active)"/>
          ${(this.step > 10 ? Array.from({ length: n }, (_, i) => a + i) : [a, b]).map(i =>
            svg`<circle cx=${this.x(i)} cy=${y[i]} r="3.8" fill="var(--blue)" stroke="var(--paper)" stroke-width="1.6"/>`)}
          ${Array.from({ length: ticks }, (_, j) => {
            const i = Math.round(j * (this.size - 1) / (ticks - 1));
            return svg`<text x=${clamp(this.x(i), 19, this.width - 20)} y="210" text-anchor="middle">${short(this.model.dates[i])}</text>`;
          })}
        </svg>
        <div class="band" style="left:${x1}px;width:${x2 - x1}px"></div>
        ${this.handle("a", x1)}${this.handle("b", x2)}
        <div class="hair" hidden><span></span></div>
      </div>
      <div class="row hint"><span>拖动选区或边界 · 在空白处拖选</span><span>${n} 天</span></div>
      <span class="sr" id="tips">方向键调整日期，Shift 加方向键平移选区，回车查看原始值。</span>`;
  }

  breakdown(n, prior, totalChange) {
    const { a, b, split, focus } = this.pick;
    const { splits, sum } = this.model;
    const group = splits[split];
    if (!group) return nothing;
    const rows = group.cols.map((col, i) => {
      const now = sum(a, b, col);
      return { name: group.fields[i], id: i + 1, v: prior ? now - sum(a - n, a - 1, col) : now };
    });
    // Preserve row order and focus as the range changes. Scale all bars around one true zero.
    let min = 0n, max = 0n, gross = 0n;
    for (const { v } of rows) {
      if (v > max) max = v;
      if (v < min) min = v;
      gross += abs(v);
    }
    const width = k => Number(k) / Number(max - min || 1n) * 100;
    const lead = totalChange < 0n ? min : max;
    const driver = rows.filter(r => r.v === lead);
    const share = totalChange && abs(totalChange) * 10n >= gross ? percent(lead, totalChange) : undefined;
    return html`<section class="parts">
      <div class="row"><h4>${prior ? "增减来源" : "分项构成"}</h4>
      ${splits.length > 1 ? html`<div class="switch">${splits.map((g, i) => html`
        <button aria-pressed=${i === split} @click=${() => this.commit({ a, b, split: i, focus: 0 })}>${g.label}</button>`)}</div>`
        : html`<span>${group.label}</span>`}</div>
      <div class="net">整体${prior ? "净变化" : "合计"}
        <b class=${prior ? tint(totalChange) : ""}>${prior ? sign(totalChange) : ""}${this.money(totalChange)}</b></div>
      <div class="driver">${!prior ? "对比期不足，显示选中期金额或数量" :
        !gross ? "各分项均无变化" : !totalChange ? "分项增减相抵，整体持平" :
        driver.length !== 1 ? "多项" + (lead < 0n ? "减量" : "增量") + "并列第一" :
        html`<strong>${driver[0].name}</strong> ${lead < 0n ? "减量" : "增量"}最大${share ? "，占净" + (lead < 0n ? "减" : "增") + "量 " + share : ""}`}</div>
      <div class="bars" style="--zero:${width(-min)}%;--rows:${Math.max(...splits.map(g => g.cols.length))}">
        ${rows.map(({ name, id, v }) => html`
          <button class="part" aria-pressed=${focus === id} title=${name + " · " + (focus === id ? "返回整体" : "查看趋势")}
            @click=${() => this.commit({ ...this.pick, focus: focus === id ? 0 : id })}>
            <span>${name}</span>
            <i aria-hidden="true"><i class=${v < 0n ? "minus" : ""} style="width:${width(abs(v))}%"></i></i>
            <span>${prior ? sign(v) : ""}${this.money(v)}</span>
          </button>`)}
      </div>
      <div class="row hint"><span>点选分项查看趋势</span>
        <button class="link" ?disabled=${!focus} @click=${() => this.commit({ ...this.pick, focus: 0 })}>
          ${focus ? "返回整体" : "整体趋势"}</button></div></section>`;
  }

  table(n, prior) {
    const { a, split } = this.pick;
    const group = this.model.splits[split];
    const previous = this.previous && prior;
    const start = previous ? a - n : a;
    const page = Math.min(this.page, Math.floor((n - 1) / perPage));
    const offset = page * perPage;
    const columns = [...(group?.cols ?? []), 0];
    const indices = Array.from({ length: Math.min(perPage, n - offset) }, (_, i) => start + offset + i);
    const label = col => col ? this.node.fields[col + 1] : this.measure;
    return html`<section class="details" data-table-panel>
      <div class="row">
        <div class="line"><h4>每日明细</h4><span>${this.range(start, start + n - 1)}</span></div>
        <div class="switch">${["选中期", "对比期"].map((s, i) => html`<button aria-pressed=${previous === !!i}
          ?disabled=${i && !prior} @click=${() => { this.previous = !!i; this.requestUpdate(); }}>${s}</button>`)}</div>
      </div>
      <div class="scroll" tabindex="0" role="region" aria-label="选区原始数据">
        <table><thead><tr><th scope="col">日期</th>${columns.map(c =>
          html`<th scope="col" class=${this.col === c ? "active" : ""}>${label(c)}</th>`)}</tr></thead>
          <tbody>${indices.map(i => html`<tr>
            <th scope="row">${this.model.dates[i]}</th>
            ${columns.map(c => html`<td class=${this.col === c ? "active" : ""}>
              <button @click=${() => this.source(i, c)} title=${"查看原始值 · " + this.model.dates[i] + " · " + label(c)}>
                ${this.money(this.model.values[i][c])}</button></td>`)}</tr>`)}</tbody>
        </table>
      </div>
      <div class="row hint"><span>点选数值核对原始结果</span>
        <button type="button" class="link" data-table-zoom=${this.node.label || this.measure} aria-haspopup="dialog">放大表格</button>
        ${n > perPage ? html`<div class="line">
          <button ?disabled=${!page} @click=${() => { this.page = page - 1; this.requestUpdate(); }}>上一页</button>
          ${page + 1} / ${Math.ceil(n / perPage)}
          <button ?disabled=${offset + perPage >= n} @click=${() => { this.page = page + 1; this.requestUpdate(); }}>下一页</button>
        </div>` : nothing}
      </div>
    </section>`;
  }

  render() {
    const { a, b, focus } = this.pick;
    const { sum, initial, splits } = this.model;
    const n = b - a + 1;
    const prior = a >= n;
    const current = sum(a, b, this.col);
    const base = prior ? sum(a - n, a - 1, this.col) : 0n;
    const change = current - base;
    const totalChange = sum(a, b) - (prior ? sum(a - n, a - 1) : 0n);
    const label = [focus ? this.node.fields[this.col + 1] : "", this.measure].filter(Boolean).join(" · ");
    const presets = [3, 7, 14].filter(k => k <= this.size);
    const original = this.model.selection(initial);
    return html`<article aria-label=${this.node.label || label}>
      <div class="main" ?single=${!splits.length}>
        <section>
          <div class="row">
            <h3>${this.node.label || this.measure}</h3>
            <div class="line">
              <button aria-label="撤销选区或分项变化" title="撤销" ?disabled=${!this.history.length}
                @click=${() => this.commit(this.history.pop(), this.pick, false)}>
                <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path d="m7 4-5 5 5 5M3 9h9q5 0 5 6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              ${presets.length ? html`<div class="switch">${presets.map(k => html`<button aria-pressed=${n === k}
                @click=${() => { const end = Math.max(b, k - 1); this.commit({ ...this.pick, a: end - k + 1, b: end }); }}>
                ${k} 天</button>`)}</div>` : nothing}
            </div>
          </div>
          <div class="total" aria-live="polite" aria-atomic="true">
            <b>${this.money(current)}</b>
            ${prior ? html`<strong class=${tint(change)} title=${"变化 " + sign(change) + this.money(change)}>
              ${base > 0n ? sign(change) + percent(change, base) : "变化 " + sign(change) + this.money(change)}</strong>` : nothing}
            <span>${[label, this.node.unit].filter(Boolean).join(" · ")}</span>
          </div>
          <div class="legend"><span>选中 ${this.range(a, b)}</span>
            <span>${prior ? "对比 " + this.range(a - n, a - 1) : "前 " + n + " 天不足，暂不比较"}</span></div>
          ${this.chart(n, prior)}
        </section>
        ${this.breakdown(n, prior, totalChange)}
      </div>
      ${this.node.show_details === false ? nothing : this.table(n, prior)}
      <footer class="row"><span>区间合计 · 与紧邻的前等长时段比较</span>
        <button class="link" ?disabled=${same(this.pick, original) && !this.previous && !this.page}
          @click=${() => { this.page = 0; this.previous = false; this.commit(original); }}>恢复初始视图</button>
      </footer>
    </article>`;
  }
}
customElements.define("d4-trend-view", TrendView);
