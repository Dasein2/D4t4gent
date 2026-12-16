import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { runInNewContext } from "node:vm";
import { harness, plan } from "./support-phase6.js";
import { until } from "./support.js";

class Element {
  children: Element[] = [];
  dataset = {};
  value = "";
  disabled = false;
  isConnected = true;
  open = false;
  scrollTop = 0;
  label = "";
  onclick!: (event?: { currentTarget: Element }) => Promise<void>;
  onchange!: () => Promise<void>;
  constructor(readonly tag: string, public textContent = "") {}
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; }
  setAttribute(name: string, value: string) { if (name === "aria-label") this.label = value; }
  addEventListener() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  querySelectorAll(tags: string): Element[] {
    return this.children.flatMap(c => [...(tags.split(",").includes(c.tag) ? [c] : []), ...c.querySelectorAll(tags)]);
  }
  button(label: string) { return this.querySelectorAll("button").find(b => b.textContent === label)!; }
}

function canvasUI(handlers: object) {
  const body = new Element("body"), entry = new Element("button");
  const init = runInNewContext(readFileSync(new URL("../web/canvases.js", import.meta.url), "utf8")
    .replaceAll("export function", "function") + "\ninitCanvases", {
    document: { body, getElementById: () => entry, createElement: (tag: string) => new Element(tag) },
    Option: class extends Element { constructor(text: string, value: string) { super("option", text); this.value = String(value); } },
  });
  const controller = init(handlers);
  controller.enable();
  return { controller, body, entry };
}

it("uses a single authorized read per Trend edit and advances the mounted canvas independently of the task", async t => {
  const h = await harness((turn, ids) => {
    if (!turn) return plan;
    if (turn === 1) return { name: "query_execute", args: {
      sql: `SELECT day::text AS day, amount,
        CASE WHEN target = '门店' THEN amount ELSE 0 END AS shop,
        CASE WHEN target = '线上' THEN amount ELSE 0 END AS online
        FROM sales ORDER BY day`,
    } };
    if (turn === 2) return { name: "presentation_publish", args: { dashboard: {
      result_id: ids[0], title: "每日销售额", dimension: "day", measure: "amount", rows: [1, 0],
      trend: { aggregation: "sum", groups: [{ label: "渠道", fields: ["shop", "online"] }] },
    } } };
    return { content: "[[dashboard]]" };
  }, { canvases: true });
  try {
    const { task } = await h.run("每日销售额与贡献");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    const session = h.session.id;
    const store = h.service.canvases;
    const { id } = await store.add(session, h.owner, { task_id: task.id, title: "趋势" });
    await store.change(session, h.owner, id, { action: "rename", revision: 1, title: "销售趋势" });
    const requests: string[] = [];
    const api = async (path: string, options?: { method: string; body: unknown }) => {
      requests.push((options?.method ?? "GET") + " " + path);
      const response = await fetch(h.base + path, { headers: { ...h.auth, "content-type": "application/json" },
        method: options?.method, body: JSON.stringify(options?.body) });
      assert.ok(response.ok, String(response.status));
      return await response.json();
    };
    const renders: { host: Element; data: any; actions: any }[] = [];
    const { body, entry } = canvasUI({ state: { sessionId: session }, api,
      render: (host: Element, board: string, data: any, actions: any) => {
        assert.equal(board, id);
        renders.push({ host, data, actions });
      },
    });
    await entry.onclick();
    await body.button("销售趋势").onclick();
    const first = renders[0]!;
    const dialog = body.querySelectorAll("dialog")[0]!;
    dialog.scrollTop = 287;
    assert.equal(first.data.revision, 2);
    const [picker] = body.querySelectorAll("select");
    assert.equal(picker!.label, "历史版本");
    assert.equal(body.querySelectorAll("select").length, 1, "no unrelated style or drill-down controls");
    assert.equal(body.button("全部层级"), undefined);
    assert.equal(body.button("图例"), undefined);
    const stream = t.mock.method(h.service.results, "iterateRows");
    const selection = { start: "2026-12-01", end: "2026-12-02", split: 0, focus: 1 };
    const input = (revision: number) => ({
      action: "filter", component_id: "root", surface_id: id, revision, idempotency_key: "canvas-save-" + revision,
      value: { ...selection, focus: revision % 2 + 1 },
    });
    for (const revision of [2, 3]) {
      const saving = first.actions.interact(input(revision));
      assert.equal(picker!.disabled, true);
      const receipt = await saving;
      assert.equal(receipt.snapshot.base_revision, revision);
      assert.equal(receipt.snapshot.revision, revision + 1);
      assert.equal(receipt.snapshot.mode, "state");
      assert.deepEqual(receipt.snapshot.messages, []);
      assert.doesNotMatch(JSON.stringify(receipt), /123\.4500|98\.1200/);
      await first.actions.apply(receipt);
      assert.equal(picker!.value, String(revision + 1));
      assert.equal(picker!.disabled, false);
      assert.equal(renders.at(-1)?.host, first.host);
      assert.equal(renders.at(-1)?.data, receipt.snapshot);
    }
    assert.equal(stream.mock.callCount(), 2);
    assert.equal(requests.filter(r => r.startsWith("GET")).length, 2, "one list, one board and no remount fetch");
    assert.equal(dialog.scrollTop, 287);
    assert.deepEqual(picker!.children.map(item => item.value), ["4", "3", "2", "1"]);
    assert.equal((await h.service.readPresentation(task.id, h.owner)).revision, 1);
    picker!.value = "3";
    await picker!.onchange();
    const past = renders.at(-1)!;
    assert.equal(past.data.revision, 3);
    assert.deepEqual(past.data.view.filters.root, selection);
    assert.equal(past.actions.interact, undefined);
    await body.button("恢复此版").onclick();
    await until(() => renders.at(-1)?.data.revision === 5);
    assert.deepEqual(renders.at(-1)?.data.view.filters.root, selection);

    const change = (revision: number) => store.change(session, h.owner, id, { action: "interact", revision, input: input(revision) });
    await assert.rejects(change(4), { code: "REVISION_CONFLICT" });
    const original = (await h.service.results.get(h.ids[0]!))!;
    await h.service.results.saveMeta({ ...original, truncated: "rows" });
    await assert.rejects(change(5), { code: "INVALID_INPUT" });
    await h.service.results.saveMeta(original);
    for (let revision = 5; revision <= 31; revision++) await change(revision);
    await h.restart();
    const restored = await h.service.canvases.read(session, h.owner, id);
    assert.equal(restored.versions.length, 30);
    assert.equal(restored.versions[0]?.revision, 3);
    assert.equal(restored.snapshot.revision, 32);
    assert.deepEqual(restored.snapshot.view.filters.root, input(31).value);
  } finally { await h.close(); }
});

it("waits for pending view changes before saving a canvas and abandons a failed or detached view", async () => {
  const state = { sessionId: "session" };
  let calls = 0;
  const { controller } = canvasUI({ state, api: async () => { calls++; return { items: [] }; } });
  const bar = new Element("div");
  const holder = { isConnected: true, querySelector: (selector: string) => selector === ".scope.bar" ? bar : null };
  let ready!: (ok: boolean) => void;
  controller.attach(holder, { status: "succeeded", id: "task" }, () => new Promise<boolean>(resolve => { ready = resolve; }));
  const save = bar.button("保存到画布");
  const click = () => save.onclick({ currentTarget: save });
  const failed = click();
  assert.equal(save.disabled, true);
  ready(false);
  await failed;
  assert.equal(calls, 0);
  const success = click();
  assert.equal(calls, 0);
  ready(true);
  await success;
  assert.equal(calls, 1);
  const detached = click();
  holder.isConnected = false;
  ready(true);
  await detached;
  assert.equal(calls, 1);
});
