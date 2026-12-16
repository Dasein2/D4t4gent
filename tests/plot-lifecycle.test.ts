import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as echarts from "echarts";
import { cancelFilters, createPlot, invalidateFilters } from "../web/presentation/plots.js";

function globals(t: TestContext, values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

test("one frame invalidates linked plots, readout and page, never an unrelated table", t => {
  const frames = new Map<number, () => void>();
  globals(t, {
    requestAnimationFrame(callback: () => void) { frames.set(frames.size, callback); return frames.size - 1; },
    cancelAnimationFrame(id: number) { frames.delete(id); },
  });
  const panels = ["sales", "payments", "other", undefined].map(result_id => ({
    definition: { result_id, component: result_id ? "DataTable" : "Grid" },
    page: 3, paints: 0, requestUpdate() { this.paints++; },
  }));
  const state = { host: { querySelectorAll: () => panels }, group: { table: { result_id: "sales" } } };
  for (let i = 0; i < 100; i++) invalidateFilters(state, { result_id: "sales" });
  invalidateFilters(state, { result_id: "sales", link: [{ result_id: "payments", field: "region" }] });
  assert.equal(frames.size, 1);
  frames.get(0)!();
  frames.clear();
  assert.deepEqual(panels.map(p => [p.page, p.paints]), [[0, 1], [0, 1], [3, 0], [0, 1]]);
  invalidateFilters(state, { result_id: "other" });
  cancelFilters(state);
  assert.equal(frames.size, 0);
});

const spec = { result_id: "sales", component: "ECharts", fields: ["region", "amount"], kind: "bar" };
const rows = [["华东", "3.12"], ["华中", "4.1234567890123456"], ["华北", "6.40"]];
const points = rows.map((cells, i) => ({ cells, i: i + 5 }));

// ECharts returns a normalized array per component, even when setOption received one object.
function options(chart: echarts.ECharts) {
  return chart.getOption() as {
    dataZoom: [{ start: number }];
    series: [{ type: string; tooltip: { valueFormatter: (value: number, index: number) => string };
      data: { itemStyle: { opacity: number } }[] }];
    legend: [{ selected: Record<string, boolean> }];
    xAxis: [{ data: string[] }];
    color: string[];
  };
}

/** Real ECharts uses its SVG SSR backend here. Size and theme events are deterministic. */
function harness(t: TestContext, grouped = false) {
  const event = { resize() {}, theme() {}, click(_e: unknown) {} };
  const counts = { init: 0, resize: 0, style: 0, disconnect: 0, created: 0 };
  const appearance = { accent: "#2563eb" };
  const source: string[] = [];
  const element = {
    clientWidth: 650, textContent: "", replaceChildren() { counts.created++; }, closest() { return null; },
  };
  class Observer {
    observe() {}
    disconnect() { counts.disconnect++; }
  }
  globals(t, {
    ResizeObserver: class extends Observer { constructor(cb: () => void) { super(); event.resize = cb; } },
    MutationObserver: class extends Observer { constructor(cb: () => void) { super(); event.theme = cb; } },
    getComputedStyle: () => ({ color: "#334155", getPropertyValue: (name: string) => name === "--accent" ? appearance.accent : "" }),
    document: { documentElement: {}, createElement: () => ({ style: {}, getContext: () => null }) },
  });
  let chart: echarts.ECharts;
  const lib = {
    init() {
      counts.init++;
      chart = echarts.init(null, undefined, { renderer: "svg", ssr: true, width: 650, height: 280 });
      return {
        on(_name: string, cb: (e: unknown) => void) { event.click = cb; },
        resize() { counts.resize++; chart.resize({ width: element.clientWidth }); },
        dispose() { chart.dispose(); },
        setOption(...args: Parameters<typeof chart.setOption>) { counts.style++; chart.setOption(...args); },
        getOption() { return chart.getOption(); },
        dispatchAction(input: { type: string }) { chart.dispatchAction(input); },
      };
    },
  };
  const state = {
    tables: [{ id: "sales", fields: spec.fields, columns: [3, 8] }],
    group: grouped ? { measure: { label: "收入" }, filter: { id: "market" } } : undefined,
    filters: new Map<string, string>(),
    actions: {
      ensureEcharts: () => Promise.resolve(lib),
      openRef(ref: string) { source.push(ref); },
      canvasStyle: grouped ? undefined : { zoom: true },
    },
    peek: undefined as undefined | ((value?: string) => void),
  };
  const view = createPlot(element, state);
  t.after(() => view.dispose());
  return { view, event, counts, appearance, element, source, state, lib, chart: () => chart };
}

test("preserves the chart, zoom state and exact evidence mapping across projection changes", async t => {
  const { view, event, source, counts, element, chart, appearance } = harness(t);
  await view.update(spec, points);
  const instance = chart();
  instance.dispatchAction({ type: "dataZoom", start: 20, end: 90 });
  await view.update(spec, points.slice(1));
  assert.equal(options(instance).dataZoom[0].start, 20);
  const dataTip = options(instance).series[0].tooltip.valueFormatter;
  assert.equal(dataTip(0, 0), "4.1234567890123456");
  event.click({ componentType: "series", seriesIndex: 0, dataIndex: 0 });
  assert.deepEqual(source, ["sales#row=6&col=8"]);
  const line = { ...spec, kind: "line" };
  await view.update(line, points.slice(1));
  assert.equal(options(instance).series[0].type, "line");
  assert.equal(options(instance).dataZoom[0].start, 20);
  await view.update(line, points.slice(1));
  assert.equal(counts.style, 3, "the same patch confirmation must not redraw the chart");
  element.clientWidth = 340;
  event.resize();
  assert.equal(counts.resize, 1);
  assert.equal(counts.style, 3);
  appearance.accent = "#7aa7ff";
  event.theme();
  assert.equal(options(instance).color[0], appearance.accent);
  assert.equal(element.textContent, "");
  assert.equal(chart(), instance);
  assert.equal(counts.created, 1);
  assert.equal(counts.init, 1);
  view.dispose();
  assert.equal(counts.disconnect, 2);
  assert.equal(instance.isDisposed(), true);
});

test("preserves hidden series when switching charts or refreshing colors", async t => {
  const { view, event, state, appearance, chart } = harness(t);
  const fields = [...spec.fields, "units"];
  const series = points.map(({ cells, i }) => ({ cells: [...cells, String(i)], i }));
  state.tables = [{ id: spec.result_id, fields, columns: [3, 8, 11] }];
  await view.update({ ...spec, fields }, series);
  const instance = chart();
  instance.dispatchAction({ type: "legendUnSelect", name: "units" });
  await view.update({ ...spec, fields, kind: "line" }, series);
  assert.equal(options(instance).legend[0].selected.units, false);
  appearance.accent = "#7aa7ff";
  event.theme();
  assert.equal(options(instance).legend[0].selected.units, false);
});

test("a hidden plot resumes on the latest pick, clears stale evidence and keeps hover local", async t => {
  const { view, event, source, counts, element, chart, state } = harness(t, true);
  await view.update(spec, points);
  element.clientWidth = 0;
  event.resize();
  state.filters.set("market", "华北");
  await view.update(spec, points);
  assert.equal(counts.style, 1);
  element.clientWidth = 650;
  event.resize();
  const series = options(chart()).series[0];
  assert.deepEqual(series.data.map(p => p.itemStyle.opacity), [.25, .25, 1]);
  assert.equal(counts.init, 1);
  state.peek!("华中");
  state.peek!();
  assert.equal(counts.style, 2);
  await view.update(spec, []);
  event.click({ componentType: "series", seriesIndex: 0, dataIndex: 0 });
  assert.deepEqual(source, []);
  await view.update(spec, points);
  assert.equal(counts.init, 1);
  view.dispose();
  assert.equal(state.peek, undefined);
});

test("a superseded library load cannot create stale charts", async t => {
  const { view, counts, state, lib, chart } = harness(t);
  let ready!: (loaded: typeof lib) => void;
  const pending = new Promise<typeof lib>(resolve => { ready = resolve; });
  state.actions.ensureEcharts = () => pending;
  const first = view.update(spec, points);
  const last = view.update(spec, points.slice(1));
  ready(lib);
  await Promise.all([first, last]);
  assert.equal(counts.init, 1);
  assert.deepEqual(options(chart()).xAxis[0].data, ["华中", "华北"]);
});

test("a disconnected view cannot create stale charts", async t => {
  const removed = harness(t);
  const inFlight = removed.view.update(spec, points);
  removed.view.dispose();
  await inFlight;
  assert.equal(removed.counts.init, 0);
});
