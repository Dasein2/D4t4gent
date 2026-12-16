import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const charts = readFileSync(new URL("../web/charts.js", import.meta.url), "utf8");
const page = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");

function harness(observe = true) {
  class Element {
    children: Element[] = [];
    parentElement!: Element;
    className = "";
    dataset = {};
    style = {};
    isConnected = true;
    scrollTop = 0;
    disabled = false;
    textContent = "";
    innerHTML = "";
    onclick!: () => void;
    onfocus?: () => void;
    attributes = new Map<string, string>();
    constructor(readonly tag: string) {}
    get firstElementChild(): Element { return this.children[0] ?? this; }
    setAttribute(key: string, value: string) { this.attributes.set(key, value); }
    removeAttribute(key: string) { this.attributes.delete(key); }
    append(...nodes: Element[]) { for (const n of nodes) { n.parentElement = this; this.children.push(n); } }
    appendChild(node: Element) { this.append(node); }
    insertBefore(node: Element, before: Element | null) {
      node.parentElement = this;
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node);
    }
    querySelectorAll() { return []; }
    open = false;
    ontoggle?: () => void;
    prepend(node: Element) { node.parentElement = this; this.children.unshift(node); }
    replaceChildren() { this.children = []; }
    replaceWith(node: Element) {
      node.parentElement = this.parentElement;
      this.parentElement.children[this.parentElement.children.indexOf(this)] = node;
    }
    querySelector() { return null; }
    getBoundingClientRect() { return { top: 0 }; }
    focus() { document.activeElement = this; this.onfocus?.(); }
  }
  const document = { activeElement: null as Element | null, createElement: (tag: string) => new Element(tag) };
  const root = new Element("messages");
  const observed = new Set<Element>();
  let notify!: (entries: { target: Element; isIntersecting: boolean }[]) => void;
  class Observer {
    constructor(callback: typeof notify, options: { root: Element }) {
      assert.equal(options.root, root);
      notify = callback;
    }
    observe(node: Element) { observed.add(node); }
    unobserve(node: Element) { observed.delete(node); }
    disconnect() { observed.clear(); }
  }
  const context = createContext({ document, AbortController, IntersectionObserver: observe ? Observer : undefined });
  runInContext(charts.replaceAll("export function", "function"), context);
  return { context, root, observed, document, Element,
    intersect: (targets: Element[], isIntersecting = true) => notify(targets.map(target => ({ target, isIntersecting }))) };
}

test("restoring many turns only requests nearby figures, retaining order and keyboard access", async () => {
  const { context, root, Element, observed, intersect } = harness();
  const loaded: string[] = [];
  const state = { sessions: [] };
  Object.assign(context, {
    state, sessionViewVersion: 0, pendingSessionId: null, $: () => root, clearTranscript() {},
    addMessage() {
      const body = new Element("div");
      root.append(body);
      return body;
    },
    splitAnswerEvidence: () => ({}), attachResultEvidence() {}, openResult() {}, sqlEvidenceAction() {}, draftCanvas() {},
    applySession() {}, renderAssets() {}, diagrams: { attachTask() {} },
    requestAnimationFrame() {}, getComputedStyle: () => ({ paddingTop: 0 }),
    showPresentation: async (_: unknown, task: { id: string }) => loaded.push(task.id),
    renderArtifactInto: async (_: unknown, id: string) => loaded.push(id),
    renderBusinessReport: async (_: unknown, id: string) => loaded.push(id),
  });
  runInContext(page.slice(page.indexOf("function showSession("), page.indexOf("function clearSessionFailure(")), context);
  context.showSession({ session_id: "history", status: "ready" }, Array.from({ length: 100 }, (_, i) => ({
    id: "task_" + i, status: "succeeded", artifacts: ["art_" + i, "art_" + i],
    surface_id: "surface_" + i, business_results: ["res_" + i],
  })));
  assert.equal(observed.size, 100, "only primary figures should be queued");
  assert.equal(loaded.length, 0);
  const [main, more] = root.children.at(-1)!.children[0]!.children;
  assert.equal(main!.attributes.get("aria-label"), "交互视图");
  assert.equal(more!.children[0]!.textContent, "其他视图 · 2");
  main!.focus();
  assert.deepEqual(loaded, ["task_99"]);
  more!.open = true;
  more!.ontoggle!();
  const slots = more!.children.slice(1);
  assert.deepEqual(slots.map(n => n.attributes.get("aria-label")), ["分析结果", "图表"]);
  intersect([slots[1]!]);
  intersect([slots[1]!]);
  slots[0]!.focus();
  assert.deepEqual(loaded, ["task_99", "art_99", "res_99"]);
  await Promise.resolve();
  assert.equal(observed.size, 99);
});

test("rapid scrolling drops waiting figures and disposing a session aborts active requests", async () => {
  const { context, root, observed, intersect } = harness();
  const active: AbortSignal[] = [];
  const done: Array<() => void> = [];
  let settled = 0;
  const queue = context.createHistoryFigures(root, () => settled++);
  for (let i = 0; i < 6; i++) {
    queue.add(root, "图表", (_: unknown, signal: AbortSignal) => new Promise<void>(resolve => {
      active.push(signal);
      done.push(resolve);
    }));
  }
  intersect(root.children);
  assert.equal(active.length, 3);
  intersect([...observed], false);
  done[0]!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active.length, 3);
  assert.equal(settled, 1);
  queue.dispose();
  assert.equal(observed.size, 0);
  assert.ok(active.every(s => s.aborted));
  intersect(root.children);
  for (const finish of done) finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(active.length, 3);
  assert.equal(settled, 1);
});

test("browsers without IntersectionObserver still load every figure after one fails", async () => {
  const { context, root } = harness(false);
  let settled = 0;
  const queue = context.createHistoryFigures(root, () => settled++);
  for (let i = 0; i < 8; i++) queue.add(root, "图表", async () => { if (i === 1) throw Error(); });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, 8);
  assert.match(root.children[1]!.textContent, /无法加载/);
});

test("a trend shortcut preselects only one continuous, ascending calendar series", () => {
  const { context } = harness();
  const spec = { type: "line", result_id: "res_example", x: { field: "dt" }, value: { field: "amount" } };
  const preset = (data: string[], extra = {}) => context.trendPreset({ ...spec, ...extra }, { xAxis: { type: "category", data } });
  const valid = ["2026-12-31", "2027-01-01"];
  assert.deepEqual({ ...preset(valid) }, { date: "dt", total: "amount" });
  assert.equal(preset(valid, { series: { field: "scene" } }), undefined);
  assert.equal(preset(["2026-02-28", "2026-02-29"]), undefined);
  assert.equal(preset(["2026-12-01", "2026-12-03"]), undefined);
  assert.equal(preset(valid.toReversed()), undefined);
});

test("large artifact tables build just one page, keep focus, and use absolute row evidence", () => {
  const { context, document, Element } = harness();
  const refs: string[] = [];
  let cells = 0;
  const charts = context.createCharts({
    escapeHtml: String, cellToString(value: string) { cells++; return value; }, openRef: (ref: string) => refs.push(ref),
  });
  function tablePane(count: number) {
    const card = charts.buildChartCard({
      id: "art_snapshot", compiled: { renderer: "table" },
      spec: { scope: { window: "沿用确认口径 dt >= '2026-12-01'" } },
      data: { columns: [{ name: "项目" }], rows: Array.from({ length: count }, (_, i) => [String(i)]) },
    }) as InstanceType<typeof Element>;
    assert.equal(card.children[0]!.children[0]!.children[1]!.textContent, count + " 行");
    const tools = card.children.find(n => n.className === "cc-actions")!.children[0]!;
    assert.equal(tools.children.filter(n => n.textContent === "放大表格").length, 1);
    assert.equal(tools.children.find(n => n.textContent === "放大表格")!.attributes.get("aria-haspopup"), "dialog");
    return card.children.find(n => n.className === "cc-table")!;
  }
  const panel = tablePane(101);
  const [previous, status, next] = panel.children[0]!.children;
  const pane = panel.children[1]!;
  assert.equal(pane.className, "table-pan");
  const rows = () => pane.children[0]!.children[1]!.children;
  assert.equal(cells, 50);
  assert.equal(rows().length, 50);
  assert.equal(previous!.disabled, true);
  pane.scrollTop = 100;
  next!.focus();
  next!.onclick();
  assert.equal(pane.scrollTop, 0);
  assert.equal(status!.textContent, "51–100 / 101 行");
  rows()[0]!.children[0]!.children[0]!.onclick();
  next!.onclick();
  assert.equal(rows().length, 1);
  assert.equal(next!.disabled, true);
  assert.equal(document.activeElement, previous);
  rows()[0]!.children[0]!.children[0]!.onclick();
  assert.deepEqual(refs, ["art_snapshot#row=50", "art_snapshot#row=100"]);
  previous!.onclick();
  assert.equal(rows()[0]!.innerHTML, "<td>50</td>");
  assert.equal(tablePane(50).children[0]!.children[0]!.tag, "table");
});
