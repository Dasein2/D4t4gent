import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { VisualPlan } from "../src/agent/visual-plan.js";

const script = readFileSync(new URL("../web/visual-plan.js", import.meta.url), "utf8");
const example = {
  metric: "收入", window: "近 7 天", grain: "按天", breakdown: "市场",
  aggregation: "sum", compare: true, charts: ["line", "contribution", "table"], allow_query: true,
};

class Node {
  children: Node[] = [];
  parent?: Node;
  attrs = new Map<string, string>();
  name = ""; type = ""; value = ""; textContent = ""; className = "";
  checked = false; disabled = false; hidden = false; focused = false;
  oninput?: () => void;
  onchange?: () => void;
  onclick!: () => Promise<void>;
  onsubmit!: (e: { preventDefault: () => void }) => Promise<void>;
  constructor(public tag: string) {}
  append(...nodes: Node[]) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  focus() { this.focused = true; }
  get all(): Node[] { return this.children.flatMap(child => [child, ...child.all]); }
  get elements(): Node[] { return this.all.filter(child => ["button", "input"].includes(child.tag)); }
}
function mount(settings: { saved?: boolean; needsDailyQuery?: boolean; plan?: Partial<typeof example>; submit?: (plan: typeof example) => Promise<void> } = {}) {
  const host = new Node("div");
  const document = { createElement: (tag: string) => new Node(tag), createElementNS: (_: string, tag: string) => new Node(tag) };
  const render = runInNewContext(script.replace("export function", "function") + "\nvisualPlanCard", { document });
  let cancelled = 0;
  const sent: typeof example[] = [];
  const initial = { ...example, ...settings.plan };
  const card = render(host, { result_id: settings.saved ? "res_fixture" : undefined, visualization: initial, needs_daily_query: settings.needsDailyQuery }, {
    submit: settings.submit || (async (plan: typeof example) => { sent.push(structuredClone(plan)); }),
    cancel() { cancelled++; },
  });
  const form = host.children[0]!;
  const field = (name: string, value?: string) => form.elements.find(n => n.name === name && (!value || n.value === value))!;
  const chart = (name: string) => field("charts", name);
  const toggle = (box: Node) => {
    assert.ok(!box.disabled);
    if (box.type === "radio") for (const n of form.elements.filter(el => el.type === "radio")) n.checked = false;
    box.checked = !box.checked;
    box.onchange?.();
    form.onchange!();
  };
  const edit = (key: string, text: string) => { field(key).value = text; field(key).oninput!(); };
  const send = () => form.onsubmit({ preventDefault() {} });
  return { host, form, card, sent, field, chart, toggle, edit, send, cancelled: () => cancelled,
    apply: form.elements.find(n => n.type === "submit")!, stop: form.elements.find(n => n.textContent === "取消")!,
    status: form.all.find(n => n.className === "vp-status")! };
}

test("saved results start without query permission, despite provider suggestions, and post only confirmed fields", async () => {
  const h = mount({ saved: true, plan: { charts: ["line", "contribution", "line", "table"] } });
  assert.equal(h.field("allow_query").checked, false);
  h.edit("metric", "  <img src=x>  ");
  h.edit("window", "近 14 天");
  h.edit("breakdown", " 渠道 ");
  assert.equal(h.form.all.some(n => n.tag === "img"), false);
  await h.send();
  assert.deepEqual(h.sent, [{ ...example, metric: "<img src=x>", window: "近 14 天", breakdown: "渠道", allow_query: false }]);
  assert.equal(h.host.children.length, 0);
  const optIn = mount({ saved: true });
  optIn.toggle(optIn.field("allow_query"));
  await optIn.send();
  assert.equal(optIn.sent[0]!.allow_query, true);
});

test("non-daily saved rows need separate consent before requesting a new daily comparison", async () => {
  const h = mount({ saved: true, needsDailyQuery: true });
  assert.ok(h.apply.disabled);
  assert.match(h.status.textContent, /每天一行/);
  await h.send();
  assert.equal(h.sent.length, 0);
  h.toggle(h.field("compare"));
  assert.ok(!h.apply.disabled);
  h.toggle(h.field("compare"));
  h.toggle(h.field("allow_query"));
  await h.send();
  assert.equal(h.sent[0]!.allow_query, true);
});

test("contributions need additive daily trends, a breakdown and a preceding period", async () => {
  const h = mount();
  const source = h.chart("contribution");
  const more = h.form.all.find(n => n.textContent === "更多图表")!;
  assert.equal(more.attrs.get("aria-expanded"), "false");
  await more.onclick();
  assert.equal(more.attrs.get("aria-expanded"), "true");
  for (const kind of ["bar", "heatmap", "kpi", "funnel", "scatter"]) assert.ok(h.chart(kind).disabled);
  for (const kind of ["distinct", "rate", "other"]) {
    h.toggle(h.field("aggregation", kind));
    assert.ok(source.disabled && !source.checked);
    assert.equal(h.chart("bar").disabled, false);
  }
  h.toggle(h.field("aggregation", "sum"));
  assert.equal(source.disabled, false);
  h.toggle(h.field("compare"));
  assert.ok(source.disabled && !source.checked);
  h.toggle(h.field("compare"));
  h.toggle(h.chart("line"));
  assert.ok(source.disabled && !source.checked);
  h.toggle(h.chart("bar"));
  h.toggle(h.chart("line"));
  assert.ok(h.chart("bar").disabled && !h.chart("bar").checked);
  h.edit("breakdown", "   ");
  assert.ok(source.disabled && !source.checked);
  await h.send();
  assert.deepEqual(h.sent[0], { ...example, charts: ["line", "table"], breakdown: "" });
});

test("empty fields and empty chart picks block submission but leave cancellation available", async () => {
  const h = mount({ plan: { charts: ["table"] } });
  for (const key of ["metric", "window", "grain"]) {
    h.edit(key, "   ");
    assert.ok(h.apply.disabled);
    await h.send();
    h.edit(key, "有效");
    assert.ok(!h.apply.disabled);
  }
  h.toggle(h.chart("table"));
  assert.ok(h.apply.disabled);
  await h.send();
  assert.equal(h.sent.length, 0);
  await h.stop.onclick();
  assert.equal(h.cancelled(), 1);
  assert.equal(h.host.children.length, 0);
});

test("selecting every enabled chart satisfies the server schema under each aggregation and comparison mode", async () => {
  for (const aggregation of ["sum", "distinct", "rate", "other"]) for (const compare of [true, false]) {
    const h = mount({ plan: { aggregation, compare, charts: ["line"] } });
    await h.form.all.find(n => n.textContent === "更多图表")!.onclick();
    const boxes = h.form.elements.filter(n => n.name === "charts");
    assert.equal(boxes.length, 8);
    for (const box of boxes) if (!box.checked && !box.disabled) h.toggle(box);
    await h.send();
    const approved = VisualPlan.parse(h.sent[0]);
    assert.equal(approved.aggregation, aggregation);
    assert.equal(approved.compare, compare);
    assert.equal(approved.charts.length, aggregation === "sum" && compare ? 3 : 7);
  }
});

test("busy confirmation is single-flight and failures preserve drafts, focus, permission and constraints", async () => {
  let reject!: () => void, attempts = 0;
  const h = mount({ saved: true, submit: () => ++attempts > 1 ? Promise.resolve() :
    new Promise<void>((_, fail) => { reject = () => fail(Error("sensitive internal details")); }) });
  h.edit("grain", "每日");
  h.toggle(h.field("allow_query"));
  const pending = h.send();
  assert.ok(h.form.elements.every(field => field.disabled));
  await h.send();
  assert.equal(attempts, 1);
  reject();
  await pending;
  assert.match(h.status.textContent, /重试/);
  assert.doesNotMatch(h.status.textContent, /sensitive/);
  assert.equal(h.field("grain").value, "每日");
  assert.ok(h.field("allow_query").checked && h.chart("bar").disabled);
  assert.ok(!h.apply.disabled && h.apply.focused);
  await h.send();
  assert.equal(attempts, 2);
  h.card.finish();
  await h.send();
  assert.equal(attempts, 2);
});
