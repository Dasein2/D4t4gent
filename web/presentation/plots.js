const themes = {
  default: ["#14867d", "#cc7930", "#5879c5", "#ac568b", "#729637"],
  ocean: ["#087ea4", "#0d9488", "#6366f1", "#0284c7"],
  forest: ["#15803d", "#65a30d", "#ca8a04", "#047857"],
  sunset: ["#ea580c", "#b45309", "#db2777", "#9333ea"],
};
export function option(c, rows, ink, style = {}) {
  const palette = themes[style.theme] ?? themes.default;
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
  const axis = { type: "value", axisLabel: { color: ink }, splitLine: { lineStyle: { opacity: .25 } } };
  const combo = c.kind === "combo", scatter = c.kind === "scatter";
  const chart = { ...base, grid: { left: 10, top: 42, bottom: 10, right: 15, containLabel: true },
    legend: { type: "scroll", textStyle: { color: ink } },
    xAxis: scatter ? axis : { type: "category", data: rows.map(r => String(r[0])), axisLabel: { color: ink, hideOverlap: true } },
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
      name, type: c.kind === "line" || (combo && i) ? "line" : "bar", yAxisIndex: combo ? i : 0,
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
  return chart;
}

export function draw(plot, c, points, state) {
  let revision = 0, dispose;
  let width = 0;
  const rows = points.map(p => p.cells);
  async function refresh() {
    if (!plot.clientWidth || plot.clientWidth === width) return;
    width = plot.clientWidth;
    const token = ++revision;
    dispose?.();
    const stage = document.createElement("div");
    plot.replaceChildren(stage);
    try {
      const ink = getComputedStyle(plot).color;
      if (c.component === "ECharts") {
        const lib = await state.actions.ensureEcharts();
        if (revision !== token) return;
        stage.style.height = width < 400 && rows.length <= 8 && ["bar", "line"].includes(c.kind) ? "208px" : "280px";
        const chart = lib.init(stage, null, { renderer: "canvas" });
        dispose = () => chart.dispose();
        chart.setOption(option(c, rows, ink, state.actions.canvasStyle));
        chart.on("click", event => {
          if (event.componentType !== "series" || (c.kind === "sankey" && event.dataType !== "edge")) return;
          const data = state.tables.find(t => t.id === c.result_id);
          const col = c.kind === "boxplot" ? 3 : ["sankey", "waterfall"].includes(c.kind) ? 2 : 1 + event.seriesIndex;
          const index = points[event.dataIndex]?.i;
          if (index !== undefined) state.actions.openRef(data.id + "#row=" + index + "&col=" + data.columns[data.fields.indexOf(c.fields[col])]);
        });
      } else {
        const module = c.component === "Mermaid" ? await import("./flow.js") : await import("./vega.js");
        if (revision !== token) return;
        const cleanup = await module.paint(stage, c, rows, width, ink);
        if (revision !== token) cleanup();
        else dispose = cleanup;
      }
    } catch {
      if (revision === token) stage.textContent = "无法绘图，请查看原始结果。";
    }
  }
  const observer = new ResizeObserver(refresh);
  observer.observe(plot);
  void refresh();
  return () => { ++revision; observer.disconnect(); dispose?.(); };
}
