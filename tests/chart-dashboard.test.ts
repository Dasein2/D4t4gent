import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { test } from "node:test";

const source = await readFile(new URL("../web/workbench.js", import.meta.url), "utf8");
const start = source.indexOf("  async function showDashboard(");
const finish = source.indexOf("  dashboard.onclick", start);
assert.ok(start > 0 && finish > start);

function harness() {
  const frames = new Map<number, () => void>();
  let frameId = 0;
  const observed = new Set<Node>();
  let observerCallback: () => void;
  let focused: Node | undefined;
  const requests: Array<{ id: string; signal: AbortSignal; resolve: (reply: unknown) => void; reject: (error: Error) => void }> = [];
  class Node extends EventTarget {
    parent?: Node;
    children: Node[] = [];
    textContent = "";
    className: string;
    attrs = new Map<string, string>();
    height = 260;
    scrollTop = 0;
    open = false;
    onclick?: () => void;
    classList = { add: (name: string) => { this.className += " " + name; } };
    constructor(readonly tag: string, cls = "", text = "") { super(); this.className = cls; this.textContent = text; }
    append(...nodes: Node[]) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
    replaceWith(node: Node) {
      assert.ok(this.parent);
      const index = this.parent.children.indexOf(this);
      this.parent.children[index] = node;
      node.parent = this.parent;
      this.parent = undefined;
    }
    replaceChildren(...nodes: Node[]) { this.children.forEach(node => { node.parent = undefined; }); this.children = []; this.append(...nodes); }
    remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = undefined; }
    setAttribute(name: string, value: string) { this.attrs.set(name, value); }
    removeAttribute(name: string) { this.attrs.delete(name); }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event("close")); }
    focus() { focused = this; }
    get isConnected(): boolean { return this === body || Boolean(this.parent?.isConnected); }
    getBoundingClientRect(): { top: number } {
      if (this.className === "dashboard-body") return { top: 56 };
      const parent = this.parent;
      const siblingsBefore = parent?.children.slice(0, parent.children.indexOf(this)) ?? [];
      return { top: 56 + 16 + siblingsBefore.reduce((sum, node) => sum + node.height + 16, 0) - viewport().scrollTop };
    }
  }
  const body = new Node("body");
  const artifacts = [1, 2, 3, 4].map(id => ({ id: `art_${id}`, title: `Chart ${id}` }));
  const context = createContext({
    artifacts,
    el: (tag: string, cls?: string, text?: string) => new Node(tag, cls, text),
    document: { body, dispatchEvent() {} }, Event, AbortController,
    getComputedStyle: () => ({ paddingTop: "16" }),
    requestAnimationFrame: (callback: () => void) => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    ResizeObserver: class {
      constructor(callback: () => void) { observerCallback = callback; }
      observe(node: Node) { observed.add(node); }
      unobserve(node: Node) { observed.delete(node); }
      disconnect() { observed.clear(); }
    },
    api: (path: string, options: { signal: AbortSignal }) => new Promise((resolve, reject) => requests.push({ id: path.split("/").at(-1)!, signal: options.signal, resolve, reject })),
    buildChartCard: (artifact: { id: string; height?: number }) => {
      const node = new Node("div", "chart-card", artifact.id);
      node.height = artifact.height ?? 400;
      return node;
    },
  });
  runInContext(source.slice(start, finish), context);
  const viewport = () => body.children[0]!.children[1]!;
  const grid = () => viewport().children[0]!;
  const flushFrames = () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback()); };
  const resolve = async (index: number, height?: number) => {
    requests[index]!.resolve({ artifact: { id: requests[index]!.id, height } });
    await Promise.resolve(); await Promise.resolve();
  };
  return {
    body, requests, observed, grid, viewport, flushFrames, resolve,
    resize: () => { if (observed.size) observerCallback(); flushFrames(); },
    focus: () => focused,
    open: (id?: string) => runInContext(`showDashboard(${JSON.stringify(id)})`, context) as Promise<void>,
  };
}

test("the selected chart loads first in its original slot and stays aligned while earlier cards grow", async () => {
  const h = harness();
  const work = h.open("art_4");
  assert.equal(h.requests[0]!.id, "art_4");
  assert.equal(h.grid().children.length, 4, "every chart position is reserved before the first fetch");
  h.flushFrames();
  assert.equal(h.viewport().scrollTop, 3 * (260 + 16));
  await h.resolve(0);
  h.flushFrames();
  assert.equal(h.focus()?.textContent, "art_4");
  assert.match(h.grid().children[3]!.className, /highlight/);
  assert.equal(h.requests[1]!.id, "art_1");
  await h.resolve(1, 640);
  h.resize();
  assert.equal(h.viewport().scrollTop, 640 + 16 + 2 * (260 + 16));
  await h.resolve(2, 500);
  await h.resolve(3, 420);
  await work;
  h.resize();
  assert.deepEqual(h.grid().children.map(node => node.textContent), ["art_1", "art_2", "art_3", "art_4"]);
  assert.equal(h.viewport().scrollTop, 640 + 500 + 420 + 3 * 16);
  h.body.children[0]!.close();
  assert.equal(h.observed.size, 0);
  assert.equal(h.body.children.length, 0);
});

test("manual reading stops auto-positioning and closing cancels pending loads", async () => {
  const h = harness();
  const work = h.open("art_4");
  h.flushFrames();
  await h.resolve(0);
  h.flushFrames();
  h.viewport().dispatchEvent(new Event("wheel"));
  h.viewport().scrollTop = 60;
  await h.resolve(1, 700);
  h.resize();
  assert.equal(h.viewport().scrollTop, 60, "a late chart above must not pull the user away");
  h.body.children[0]!.close();
  assert.equal(h.requests[2]!.signal.aborted, true);
  await h.resolve(2);
  await work;
  assert.equal(h.requests.length, 3, "no more chart requests after closing");
});

test("opening all charts starts at the beginning, and a failed selected chart retains its error slot", async () => {
  const all = harness();
  const loadingAll = all.open();
  assert.equal(all.requests[0]!.id, "art_1");
  all.flushFrames();
  assert.equal(all.viewport().scrollTop, 0);
  all.body.children[0]!.close();
  await all.resolve(0);
  await loadingAll;

  const h = harness();
  const work = h.open("art_4");
  h.requests[0]!.reject(new Error("fixture unavailable"));
  await new Promise<void>(resolve => setImmediate(resolve));
  h.flushFrames();
  const target = h.grid().children[3]!;
  assert.match(target.className, /highlight/);
  assert.equal(target.attrs.has("aria-busy"), false);
  assert.match(target.children[0]!.textContent, /fixture unavailable/);
  h.body.children[0]!.close();
  await h.resolve(1);
  await work;
});
