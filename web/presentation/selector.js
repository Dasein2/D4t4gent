import { html, nothing } from "lit";
import { calendarLabels } from "./state.js";

const label = v => v === null ? "空值" : v === "" ? "空字符串" : String(v);
let groupId = 0;

/** Short lists use native radio navigation. Longer ones expand in flow, away from the chart. */
export function selector(panel, title, values, current, choose) {
  const dates = calendarLabels(values);
  const selected = values.indexOf(current);
  const raw = values.map(label);
  const reserved = new Set(["全部", "空值", "空字符串"]);
  const names = raw.map((name, i) => typeof values[i] === "string" && values[i] !== ""
    && (reserved.has(name) || raw.indexOf(name) !== raw.lastIndexOf(name)) ? "「" + name + "」" : name);
  const options = ["全部", ...names];
  const group = panel.choiceGroup ??= "d4-choice-" + ++groupId;
  if (values.length <= 8 && (dates || names.every(name => name.length <= 8))) {
    return html`<div class="picker" role="radiogroup" aria-label=${title}>
      <span class="picker-title">${title}${dates ? " · " + dates[0].full.slice(0, 4) : ""}</span>
      <div class=${dates ? "options calendar" : "options"}>
        ${options.map((name, i) => {
          const day = dates?.[i - 1];
          return html`<label class="choice"
            @pointerenter=${event => {
              if (i && event.pointerType === "mouse") panel.state?.peek?.(values[i - 1]);
            }}
            @pointerleave=${() => panel.state?.peek?.()}>
            <input type="radio" name=${group} .checked=${i === selected + 1} aria-label=${name}
              @change=${() => choose(values[i - 1])}>
            ${day ? html`<span>${day.short}</span><small>${day.week}</small>` : name}
          </label>`;
        })}
      </div>
    </div>`;
  }
  const toggle = open => {
    panel.expanded = open;
    panel.search = "";
    panel.requestUpdate();
    panel.updateComplete.then(() => panel.querySelector(open ? ".finder input" : ".picker-trigger")?.focus());
  };
  const query = panel.search?.trim().toLowerCase() ?? "";
  const matches = names.flatMap((name, i) => name.toLowerCase().includes(query) ? [i] : []);
  const handleKey = event => {
    if (event.isComposing || !panel.expanded) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      toggle(false);
      return;
    }
    const buttons = [...panel.querySelectorAll(".matches button")];
    const index = buttons.indexOf(event.target);
    if (event.key === "Enter" && index < 0 && event.target.type === "search") {
      event.preventDefault();
      buttons[0]?.click();
    } else if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const next = index + (event.key === "ArrowDown" ? 1 : -1);
      (next < 0 ? panel.querySelector(".finder input") : buttons[next])?.focus();
    }
  };
  return html`<div class="finder" @keydown=${handleKey}>
    <div class="finder-head">
      <button type="button" class="picker-trigger" aria-expanded=${Boolean(panel.expanded)}
        @click=${() => toggle(!panel.expanded)}>${title} <b>${options[selected + 1]}</b>
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 6 5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>
      </button>
      ${selected >= 0 ? html`<button type="button" @click=${() => { choose(undefined); toggle(false); }}>清除筛选</button>` : nothing}
    </div>
    ${panel.expanded ? html`<div class="search-panel">
      <input type="search" aria-label=${"搜索" + title} placeholder=${"搜索" + title + "（" + values.length + " 项）"}
        @input=${event => { panel.search = event.target.value; panel.requestUpdate(); }}>
      <div class="matches" role="group" aria-label=${title}>
        ${matches.map((i, k) => html`<button type="button" tabindex=${k ? -1 : 0} aria-pressed=${i === selected}
          @click=${() => { choose(values[i]); toggle(false); }}>${names[i]}</button>`)}
        ${matches.length ? nothing : html`<span role="status">没有匹配项，请换个关键词</span>`}
      </div>
    </div>` : nothing}
  </div>`;
}
