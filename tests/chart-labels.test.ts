import assert from "node:assert/strict";
import { test } from "node:test";
import * as echarts from "echarts";
import { chartPointValueLabels, chartViewport, heatmapDisplay } from "../web/charts.js";

const values = [136.7, 154.7, 162.3, 139.6, 157.8, 143.3, 160.9];
const days = values.map((_, index) => `2026-11-${23 + index}`);
const cartesian = (type = "line") => ({
  animation: false,
  grid: { left: 64, right: 32, top: 56, bottom: 32, containLabel: true },
  xAxis: { type: "category", data: days },
  yAxis: { type: "value" },
  series: [{ name: "每日人均时长", type, data: values, showSymbol: true }],
});

const render = (option: unknown) => {
  const chart = echarts.init(null, undefined, { renderer: "svg", ssr: true, width: 900, height: 320 });
  try {
    chart.setOption(option as echarts.EChartsOption, true);
    return chart.renderToSVGString();
  } finally { chart.dispose(); }
};

test("point-value labels render every line/bar value and toggle off without changing the saved evidence", () => {
  for (const type of ["line", "bar"]) {
    const saved = cartesian(type);
    const original = structuredClone(saved);
    const enabled = chartPointValueLabels(saved, true);
    // Viewport updates and PNG export both clone the option; a JS formatter would break them.
    const svg = render(structuredClone(enabled));
    for (const value of values) assert.ok(svg.includes(`>${value}</text>`), `${type}: ${value}`);
    assert.doesNotMatch(render(chartPointValueLabels(saved, false)), />136\.7<\/text>|>162\.3<\/text>/);
    assert.deepEqual(saved, original);
  }
});

test("zero, negative and missing points retain their meaning in visible labels", () => {
  const saved = cartesian();
  saved.series[0]!.data = [0, -2.75, null, 7.125, 8, 9, 10] as any;
  const option = chartPointValueLabels(saved, true, true);
  assert.equal(option.series[0].label.color, "#e2e8f0");
  assert.equal(option.series[0].labelLayout.hideOverlap, true);
  const svg = render(structuredClone(option));
  assert.match(svg, />-2\.75<\/text>/);
  assert.match(svg, />7\.125<\/text>/);
  assert.doesNotMatch(svg, />null<\/text>|>NaN<\/text>/);
  assert.deepEqual(option.series[0].data, saved.series[0]!.data);
  const chart = echarts.init(null, undefined, { renderer: "svg", ssr: true, width: 900, height: 320 });
  try {
    chart.setOption(option, true);
    assert.equal(chart.getOption().series[0].data[0], 0);
  } finally { chart.dispose(); }
});

test("the labels use each series' coordinates, support area/scatter and preserve heatmap labels", () => {
  const saved = cartesian();
  const area = { ...saved, series: [{ ...saved.series[0], areaStyle: {}, data: values }] };
  assert.match(render(chartPointValueLabels(area, true)), />136\.7<\/text>/);
  const scatter = {
    ...saved,
    xAxis: { type: "value" },
    series: [{ type: "scatter", data: [[1, 136.7], [2, 154.7]], symbolSize: 8 }],
  };
  const scatterSvg = render(structuredClone(chartPointValueLabels(scatter, true)));
  assert.match(scatterSvg, />136\.7<\/text>/);
  assert.doesNotMatch(scatterSvg, />1,136\.7<\/text>/);
  const multi = {
    ...saved,
    series: [saved.series[0], { name: "另一组", type: "bar", stack: "total", data: [12.3, 0, -1, 4, 5, 6, 7] }],
  };
  const labelled = chartPointValueLabels(multi, true);
  assert.equal(labelled.series[1].stack, "total");
  assert.ok(labelled.series.every((series) => series.label.show));
  assert.match(render(labelled), />12\.3<\/text>/);
  const heatmap = {
    ...saved,
    yAxis: { type: "category", data: ["one"] },
    series: [{ type: "heatmap", data: [[0, 0, 136.7]], label: { show: true } }],
  };
  const heatView = heatmapDisplay(heatmap, { showValues: true }).option;
  assert.equal(chartPointValueLabels(heatView, false).series[0], heatView.series[0]);
  assert.equal(heatView.series[0].label.show, true);
});

test("changing line/bar type with labels enabled keeps a chosen zoom window and exports labelled SVG", () => {
  const chart = echarts.init(null, undefined, { renderer: "svg", ssr: true, width: 400, height: 320 });
  try {
    chart.setOption(chartViewport(chartPointValueLabels(cartesian(), true), 400, 320), true);
    chart.dispatchAction({ type: "dataZoom", dataZoomId: "viewport-xAxis", start: 60, end: 100 });
    const range = chart.getOption().dataZoom[0];
    const next = chartViewport(chartPointValueLabels(cartesian("bar"), true), 400, 320);
    delete next.dataZoom[0].startValue;
    delete next.dataZoom[0].endValue;
    Object.assign(next.dataZoom[0], { start: range.start, end: range.end });
    chart.setOption(structuredClone(next), true);
    assert.deepEqual(chart.getOption().series[0].data, values);
    assert.equal(chart.getOption().dataZoom[0].start, range.start);
    const svg = chart.renderToSVGString();
    assert.match(svg, />160\.9<\/text>/);
    assert.doesNotMatch(svg, />136\.7<\/text>/);
  } finally { chart.dispose(); }
});
