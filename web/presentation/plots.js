import { applies, calendarLabels, measureText } from "./state.js";

const themes = {
  default: ["#2563eb", "#0c887a", "#c57524", "#855fc0", "#be526e"],
  ocean: ["#087ea4", "#0d9488", "#6366f1", "#0284c7"],
  forest: ["#15803d", "#65a30d", "#ca8a04", "#047857"],
  sunset: ["#ea580c", "#b45309", "#db2777", "#9333ea"],
};
export function option(c, rows, ink, style = {}, focus, accent) {
  const palette = (!style.theme || style.theme === "default") && accent
    ? [accent, ...themes.default.slice(1)] : themes[style.theme] ?? themes.default;
  const base = { animation: false, color: palette, textStyle: { color: ink },
    tooltip: { trigger: "axis", renderMode: "richText", confine: true } };
  if (c.kind === "sankey") {
    // Keys are local IDs, never database values used as object keys.
    const names = [...new Set(rows.flatMap(([a, b]) => [a, b]))];
    return { ...base, tooltip: { show: false }, series: [{ type: "sankey", right: "25%",
      label: { color: ink, formatter: p => names[Number(p.name)] },
      data: names.map((_, i) => ({ name: String(i) })),
      links: rows.map(([a, b, w]) => ({ source: String(names.indexOf(a)), target: String(names.indexOf(b)), value: Number(w) })) }] };
  }
  const axis = { type: "value", axisLabel: { color: ink, hideOverlap: true },
    splitLine: { lineStyle: { color: ink, opacity: .16, type: "dashed" } } };
  const combo = c.kind === "combo", scatter = c.kind === "scatter";
  const chart = { ...base, grid: { left: 10, top: 42, bottom: 10, right: 15, containLabel: true },
    legend: { type: "scroll", textStyle: { color: ink } },
    xAxis: scatter ? axis : { type: "category", data: rows.map(r => String(r[0])),
      axisTick: { show: false }, axisLine: { lineStyle: { color: ink, opacity: .3 } },
      axisLabel: { color: ink, hideOverlap: true, margin: 12 } },
    yAxis: combo ? [axis, { ...axis, splitLine: { show: false } }] : axis };
  if (c.fields.length === 2 && !scatter) {
    chart.legend.show = false;
    chart.grid.top = 24;
  }
  if (c.kind === "boxplot" || scatter) {
    chart.series = [{ type: c.kind, data: rows.map(r => r.slice(scatter ? 0 : 1).map(Number)) }];
  } else if (c.kind === "waterfall") {
    chart.series = [{ type: "custom", dimensions: c.fields, encode: { x: 0, y: [1, 2] },
      data: rows.map(([, a, b], i) => [i, Number(a), Number(b)]),
      renderItem: (_, api) => {
        const [x, y] = api.coord([api.value(0), api.value(1)]);
        const end = api.coord([api.value(0), api.value(2)])[1];
        const width = api.size([1, 0])[0] * .6;
        return { type: "rect", shape: { x: x - width / 2, y: Math.min(y, end), width, height: Math.max(1, Math.abs(y - end)) },
          style: { fill: end <= y ? palette[0] : palette[1] } };
      } }];
  } else {
    chart.series = c.fields.slice(1).map((name, i) => ({
      id: "measure-" + i, name, type: c.kind === "line" || (combo && i) ? "line" : "bar", yAxisIndex: combo ? i : 0,
      tooltip: { valueFormatter: (_, index) => measureText(rows[index][i + 1]) },
      ...(c.kind === "bar" && { barMaxWidth: 64, itemStyle: { borderRadius: 4 } }),
      data: rows.map(r => Number(r[i + 1])), ...(c.kind === "distribution" && { barCategoryGap: 0 }),
    }));
  }
  if (style.legend === false) chart.legend.show = false;
  if (style.labels && ["bar","line","combo","distribution"].includes(c.kind)) for (const s of chart.series) s.label = { show:true, position:"top", color:ink };
  if (style.zoom) {
    chart.dataZoom = [{type:"inside", filterMode:"none"},{type:"slider", height:17, bottom:5,filterMode:"none"}];
    chart.grid.bottom=38;
  }
  if (focus) {
    const dates = calendarLabels(rows.map(r => r[0]));
    const series = chart.series[0];
    const selected = focus.chosen !== undefined;
    chart.color = [focus.color];
    chart.grid = { left: 4, right: 8, bottom: 6, top: 22, containLabel: true };
    chart.xAxis.axisTick = { show: false };
    chart.xAxis.axisLine = { show: false };
    chart.xAxis.axisLabel.margin = 14;
    if (dates) chart.xAxis.axisLabel.formatter = (_, i) => dates[i].short;
    chart.yAxis.splitLine.lineStyle = { color: focus.border, type: "dashed" };
    chart.yAxis.splitNumber = 4;
    chart.yAxis.scale = c.kind === "line";
    series.name = c.label || c.fields[1];
    series.barMaxWidth = 46;
    series.symbol = "circle";
    series.symbolSize = 7;
    series.lineStyle = { width: 3, opacity: selected ? .55 : 1 };
    series.data = rows.map(([key, v]) => ({
      value: Number(v),
      itemStyle: { opacity: !selected || key === focus.chosen ? 1 : .25 },
      ...(selected && key === focus.chosen && { symbolSize: 12 }),
    }));
  }
  return chart;
}

/** Combine linked inputs into one paint, leaving unrelated tables on the reader's current page. */
export function invalidateFilters(state, control) {
  state.dirtyFilters ??= new Set();
  state.dirtyFilters.add(control);
  if (state.filterFrame !== undefined) return;
  state.filterFrame = requestAnimationFrame(() => {
    state.filterFrame = undefined;
    const controls = [...state.dirtyFilters];
    state.dirtyFilters.clear();
    for (const panel of state.host.querySelectorAll("[data-filterable]")) {
      const node = panel.definition;
      const id = node.result_id ?? (node.component === "Grid" && state.group?.table.result_id);
      if (!id || !controls.some(c => applies(c, { id }))) continue;
      panel.page = 0;
      panel.requestUpdate();
    }
  });
}

export function cancelFilters(state) {
  if (state.filterFrame !== undefined) cancelAnimationFrame(state.filterFrame);
  state.filterFrame = undefined;
  state.dirtyFilters?.clear();
}

/** Resolve evidence against exactly the displayed row, including when a filter removed earlier rows. */
function inspectPoint(state, rendered, event) {
  if (!rendered || event.componentType !== "series") return;
  const { c, points, data } = rendered;
  if (c.kind === "sankey" && event.dataType !== "edge") return;
  const col = c.kind === "boxplot" ? 3 : ["sankey", "waterfall"].includes(c.kind) ? 2 : 1 + event.seriesIndex;
  const point = points[event.dataIndex];
  const source = data.columns[data.fields.indexOf(c.fields[col])];
  if (!point || source === undefined) return;
  const metric = state.group?.measure.label || c.label || c.fields[col];
  state.actions.openRef(data.id + "#row=" + point.i + "&col=" + source,
    "", [point.cells[0], metric].filter(v => v != null).join(" · "));
}

/**
 * One renderer per plot node. Preserve ECharts state across filtering, resizing and theme changes.
 * A hidden tab keeps its last drawing until the observer sees a nonzero width again.
 */
export function createPlot(element, state) {
  let current, rendered, chart, disposeOther, stage;
  let width = 0, revision = 0, disposed = false;
  const peek = key => {
    if (!chart || !rendered || !current?.points.length) return;
    const { points } = rendered;
    const index = points.findIndex(p => p.cells[0] === key);
    const unique = index >= 0 && !points.some((p, i) => i !== index && p.cells[0] === key);
    chart.dispatchAction(unique ? { type: "showTip", seriesIndex: 0, dataIndex: index } : { type: "hideTip" });
  };
  function release() {
    if (state.peek === peek) state.peek = undefined;
    chart?.dispose();
    disposeOther?.();
    chart = disposeOther = rendered = undefined;
  }
  async function refresh() {
    if (disposed || !current?.points.length || !element.clientWidth) return;
    const { c, points, data, chosen, spec } = current;
    const nextWidth = element.clientWidth;
    const css = getComputedStyle(element);
    const accent = css.getPropertyValue("--accent").trim() || "#2563eb";
    const focus = state.group && {
      chosen, color: accent,
      border: css.getPropertyValue("--border").trim() || "#e2e8f0",
    };
    const ink = css.getPropertyValue("--muted").trim() || css.color;
    const paintKey = JSON.stringify([spec, ink, focus, accent]);
    // Tables are immutable within a snapshot. A filter changes only the projected row indexes.
    const unchanged = rendered && rendered.paintKey === paintKey && data === rendered.data
      && points.length === rendered.points.length && points.every((p, i) => rendered.points[i].i === p.i);
    const resized = width !== nextWidth;
    if (unchanged && !resized) return;
    width = nextWidth;
    const token = ++revision;
    const rows = points.map(p => p.cells);
    try {
      if (c.component === "ECharts") {
        const height = width < 400 && rows.length <= 8 && ["bar", "line"].includes(c.kind) ? "208px" : "280px";
        if (focus) element.closest("d4-grid")?.style.setProperty("--plot-height", height);
        if (!chart) {
          stage = document.createElement("div");
          stage.style.height = height;
          element.replaceChildren(stage);
          const lib = await state.actions.ensureEcharts();
          if (revision !== token || !element.clientWidth) return;
          chart = lib.init(stage, null, { renderer: "canvas" });
          chart.on("click", event => inspectPoint(state, current?.points.length && rendered, event));
        } else if (resized || stage.style.height !== height) {
          stage.style.height = height;
          chart.resize({ silent: true });
        }
        if (!unchanged) {
          const shape = JSON.stringify([c.kind, c.fields, c.result_id, Boolean(focus), state.actions.canvasStyle]);
          // Reset incompatible axes and series only. Ordinary updates retain zoom and legend selection.
          const reset = !rendered || shape !== rendered.shape;
          const config = option(c, rows, ink, state.actions.canvasStyle, focus, accent);
          if (reset && rendered && ["bar", "line"].includes(c.kind) && ["bar", "line"].includes(rendered.c.kind)
            && data === rendered.data && JSON.stringify(c.fields) === JSON.stringify(rendered.c.fields)) {
            const previous = chart.getOption();
            const zoomState = previous.dataZoom?.[0];
            if (zoomState) for (const zoom of config.dataZoom ?? []) Object.assign(zoom, { start: zoomState.start, end: zoomState.end });
            if (previous.legend?.[0]?.selected) config.legend.selected = previous.legend[0].selected;
          }
          chart.setOption(config, { notMerge: reset, silent: true });
          rendered = { c, points, data, paintKey, shape };
          if (focus) state.peek = peek;
          else if (state.peek === peek) state.peek = undefined;
        }
      } else {
        // Both optional renderers own asynchronous resources. Discard superseded completions.
        const module = c.component === "Mermaid" ? await import("./flow.js") : await import("./vega.js");
        if (revision !== token) return;
        const next = document.createElement("div");
        const cleanup = await module.paint(next, c, rows, nextWidth, ink, accent);
        if (revision !== token) { cleanup(); return; }
        disposeOther?.();
        disposeOther = cleanup;
        element.replaceChildren(next);
        rendered = { c, points, data, paintKey };
      }
    } catch {
      if (revision !== token) return;
      release();
      element.textContent = "无法绘图，请查看原始结果。";
    }
  }
  const observer = new ResizeObserver(() => {
    if (element.clientWidth === 0) {
      // A tab can be hidden while a module is loading, then revealed at exactly the old width.
      width = 0;
      ++revision;
    } else if (element.clientWidth !== width) void refresh();
  });
  observer.observe(element);
  const theme = new MutationObserver(() => void refresh());
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return {
    element,
    update(c, points) {
      if (disposed) return;
      const data = state.tables.find(t => t.id === c.result_id);
      const chosen = state.group ? state.filters.get(state.group.filter.id) : undefined;
      current = { c, points, data, chosen, spec: JSON.stringify([c, state.actions.canvasStyle]) };
      ++revision;
      if (!element.clientWidth || !points.length) width = 0;
      return refresh();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      ++revision;
      observer.disconnect();
      theme.disconnect();
      release();
    },
  };
}
