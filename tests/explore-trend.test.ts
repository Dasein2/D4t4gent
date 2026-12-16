import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { decimal, isoCalendar, trendModel } from "../src/presentation/trend-model.js";

const explorer = readFileSync(new URL("../web/explore.js", import.meta.url), "utf8");
const renderer = readFileSync(new URL("../web/presentation/explore-trend.js", import.meta.url), "utf8");
const page = {
  id: "res_daily123", sessionId: "session", trend_eligible: true, truncated: "none",
  rowCount: 2, nextOffset: null, offset: 0,
  columns: ["直营", "其他", "日期", "总量", "渠道"].map(name => ({ name })),
  rows: [["9007199254740993.02", "A", "2026-01-31", "9007199254740993.03", "0.01"],
    ["1.02", "B", "2026-02-01", "1.03", "0.01"]],
};

class Element {
  style = {};
  dataset = {};
  value = "";
  hidden = false;
  open = false;
  disabled = false;
  checked = false;
  children: Element[] = [];
  onclose?: () => void;
  onclick!: () => Promise<void>;
  onchange!: (event: { target: Element }) => void;
  onsubmit!: (event: { preventDefault(): void }) => void;
  constructor(readonly tag: string, public textContent = "") {}
  get childElementCount() { return this.children.length; }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  setAttribute() {}
  removeAttribute() {}
  addEventListener(name: string, fn: () => void) { if (name === "close") this.onclose = fn; }
  remove() {}
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.onclose?.(); }
  all(tag: string): Element[] {
    return [...(this.tag === tag ? [this] : []), ...this.children.flatMap(n => n.all(tag))];
  }
}

async function workbench(full: any = page, first: Omit<typeof page, "trend_eligible"> & { trend_eligible?: boolean } = page) {
  const body = new Element("body");
  const env = {
    AbortController, decimal, isoCalendar, trendModel,
    document: { body, createElement: (tag: string) => new Element(tag), createTextNode: (text: string) => new Element("text", text) },
    Option: class extends Element { constructor(text: string, value: string) { super("option", text); this.value = value; } },
  };
  // Replace only the browser module boundaries. The actual UI handlers and arithmetic run together.
  const mountExploreTrend = runInNewContext(renderer.replace(/^import .+$/gm, "").replace("export function", "function") +
    "\nmountExploreTrend", env);
  const createExplorer = runInNewContext(explorer.replaceAll("export function", "function")
    .replace('import("/presentation/explore-trend.js")', "Promise.resolve(fixtureModule)") +
    "\ncreateExplorer", { ...env, fixtureModule: { mountExploreTrend } });
  const requests: string[] = [];
  let signal: AbortSignal | undefined;
  const openRef = () => {};
  await createExplorer({
    openRef,
    api: (url: string, options?: { signal: AbortSignal }) => {
      requests.push(url);
      signal = options?.signal;
      return requests.length === 1 ? first : full;
    },
  })(page.id);
  const toggle = body.all("button").find(b => b.textContent === "趋势分析")!;
  const panel = body.all("section")[0]!;
  return { body, toggle, panel, requests, openRef, signal: () => signal };
}

test("the workbench requests the entire result only on demand and keeps the original table", async () => {
  const h = await workbench();
  const table = h.body.all("table")[0];
  assert.deepEqual(h.requests, ["/v1/results/res_daily123?offset=0&limit=100"]);
  await h.toggle.onclick();
  assert.equal(h.requests[1], "/v1/results/res_daily123?offset=0&limit=500");
  const form = h.panel.all("form")[0]!;
  const [date, total] = form.all("select");
  const [direct, , channel, confirm] = form.all("input");
  const submit = () => form.onsubmit({ preventDefault() {} });
  date!.value = "2"; total!.value = "3";
  direct!.checked = channel!.checked = true;
  form.onchange({ target: direct! });
  submit();
  assert.equal(h.panel.all("d4-trend-view").length, 0);
  confirm!.checked = true;
  form.onchange({ target: confirm! });
  submit();
  const view = h.panel.all("d4-trend-view")[0] as any;
  assert.equal(view.openRef, h.openRef);
  assert.deepEqual([...view.data.columns], [2, 3, 0, 4]);
  assert.deepEqual([...view.data.rows[0]], ["2026-01-31", "9007199254740993.03", "9007199254740993.02", "0.01"]);
  assert.deepEqual([...view.node.groups[0].fields], ["直营", "渠道"]);
  await h.toggle.onclick();
  assert.equal(h.body.all("table")[0], table);
  await h.toggle.onclick();
  assert.equal(h.panel.all("d4-trend-view")[0], view);
  assert.equal(h.requests.length, 2);
});

test("the source and complete response must both be eligible, untruncated and non-synthetic", async () => {
  for (const patch of [{ synthetic: true }, { truncated: "rows" }, { trend_eligible: false },
    { trend_eligible: undefined }, { rowCount: 1 }, { rowCount: 501 }]) {
    const h = await workbench(page, { ...page, ...patch });
    await h.toggle.onclick();
    assert.equal(h.requests.length, 1);
    assert.equal(h.panel.all("form").length, 0);
  }
  for (const patch of [{ synthetic: true }, { truncated: "bytes" }, { trend_eligible: false },
    { id: "other" }, { sessionId: "other" }, { offset: 1 }, { nextOffset: 2 }, { rows: page.rows.slice(1) },
    { rows: [...page.rows].reverse() }, { rows: [page.rows[0], page.rows[0]] },
    { rows: [page.rows[0], [null, null, "2026-02-01", null, null]] }]) {
    const h = await workbench({ ...page, ...patch });
    await h.toggle.onclick();
    assert.equal(h.panel.all("form").length, 0);
    assert.ok(h.panel.all("p")[0]?.textContent);
  }
});

test("unequal breakdowns fail before drawing and late data cannot repopulate a closed dialog", async () => {
  const bad = await workbench({ ...page, rows: [page.rows[0], ["1.02", "B", "2026-02-01", "1.04", "0.01"]] });
  await bad.toggle.onclick();
  const form = bad.panel.all("form")[0]!;
  const [date, total] = form.all("select");
  date!.value = "2"; total!.value = "3";
  for (const input of form.all("input")) input.checked = true;
  form.onsubmit({ preventDefault() {} });
  assert.equal(bad.panel.all("d4-trend-view").length, 0);
  assert.match(form.all("p").at(-1)!.textContent, /分项之和/);
  let release!: (result: typeof page) => void;
  const pending = await workbench(new Promise(resolve => { release = resolve; }));
  const loaded = pending.toggle.onclick();
  pending.body.all("dialog")[0]!.close();
  assert.ok(pending.signal()!.aborted);
  release(page);
  await loaded;
  assert.equal(pending.panel.all("form").length, 0);
});
