import assert from "node:assert/strict";
import { it } from "node:test";
import { Catalog, MessageProcessor, STRICT_VALIDATION } from "@a2ui/web_core";
import { ChildListSchema, CreateSurfaceMessageSchema, UpdateDataModelMessageSchema } from "@a2ui/web_core/v1_0";
import { z } from "zod3";
import { parseSpec } from "../src/presentation/spec.js";
import { promptWithContext } from "../src/agent/task-context.js";
import { until } from "./support.js";
import { project } from "../web/presentation/whatif.js";
import { applies, controlValues, predicate } from "../web/presentation/state.js";
import { CHART_SLOT, defer, harness, plan, queries, readEvents, view } from "./support-phase6.js";

const post = (base: string, taskId: string, auth: Record<string, string>, body: unknown) =>
  fetch(`${base}/v1/tasks/${taskId}/interaction`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });

it("streams dataset, staged and confirmed view events, previews reviewed cells and keeps rows out of durable events", async () => {
  const start = defer(), gate = defer();
  const h = await harness(async (turn, ids) => {
    if (turn === 0) { await start.promise; return plan; }
    if (turn === 1 || turn === 2) return queries[turn - 1]!;
    if (turn === 3) return { name: "analysis_review", args: { status: "supported", refs: [`${ids[0]}#row=0&col=1`, `${ids[1]}#row=0&col=2`] } };
    if (turn === 4) return { name: "presentation_publish", args: view(ids[0]!, ids[1]!) };
    if (turn === 5) return { name: "presentation_publish", args: view(ids[0]!, ids[1]!, "line") };
    await gate.promise;
    return { content: `华东销售额 123.4500 ${ids[0]}#row=0&col=1；门店明细 60.00 ${ids[1]}#row=0&col=2` };
  });
  try {
    assert.deepEqual(h.ids, []);
    const { task } = h.submit("区域销售与门店分析");
    const controller = new AbortController();
    try {
    const stream = await fetch(`${h.base}/v1/tasks/${task.id}/events`, { headers: h.auth, signal: controller.signal });
    const staged = defer();
    const frames = readEvents(stream, event => {
      if (event.type === "ui_message" && event.data.revision === 2) staged.resolve();
    }, event => event.type === "task_finished");
    // The awaited path reports a failure; a detached reader must never surface as an unhandled rejection.
    frames.catch(() => undefined);
    // The scripted model waits for `start`, so every frame after the backlog is delivered live.
    start.resolve();
    await staged.promise;

    const preview = await fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: h.auth });
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get("cache-control")!, /no-store/);
    const snapshot: any = await preview.json();
    assert.equal(snapshot.status, "preview");
    assert.equal(snapshot.revision, 2);
    assert.ok(CreateSurfaceMessageSchema.safeParse(snapshot.messages[0]).success);
    const cell = (table: any, row: number, field: string) => table.rows[row][table.fields.indexOf(field)];
    assert.equal(cell(snapshot.messages[0].createSurface.dataModel.tables[0], 0, "amount"), "123.4500");
    assert.equal(snapshot.messages[0].createSurface.dataModel.nodes[CHART_SLOT].kind, "line");
    const foreign = await fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: { ...h.auth, "x-caller-id": "other" } });
    assert.equal(foreign.status, 404);
    await foreign.text();

    gate.resolve();
    const events = await frames;
    const types = events.map(event => event.type);
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.deepEqual(types.filter(type => ["dataset_ready", "ui_message", "ui_ready", "ui_error"].includes(type)),
      ["dataset_ready", "dataset_ready", "ui_message", "ui_message", "ui_ready"]);
    assert.equal(types.indexOf("ui_ready") < types.indexOf("task_finished"), true);
    const datasets = events.filter(event => event.type === "dataset_ready").map(event => event.data);
    assert.deepEqual(datasets, [
      { result_id: h.ids[0], tool: "query_execute", rows: 2, truncated: "none", cached: false },
      { result_id: h.ids[1], tool: "query_execute", rows: 2, truncated: "none", cached: false },
    ]);
    const [first, second] = events.filter(event => event.type === "ui_message").map(event => event.data) as any[];
    assert.deepEqual({ status: first.status, revision: first.revision, base_revision: first.base_revision, mode: first.mode, change: first.change },
      { status: "preview", revision: 1, base_revision: 0, mode: "replace", change: "data" });
    assert.ok(CreateSurfaceMessageSchema.safeParse(first.messages[0]).success);
    assert.deepEqual({ status: second.status, revision: second.revision, base_revision: second.base_revision, mode: second.mode, change: second.change },
      { status: "preview", revision: 2, base_revision: 1, mode: "patch", change: "visual" });
    assert.equal(second.messages.length, 1);
    assert.ok(UpdateDataModelMessageSchema.safeParse(second.messages[0]).success);
    assert.deepEqual(second.messages[0].updateDataModel.path, `/nodes/${CHART_SLOT}`);
    assert.equal(second.messages[0].updateDataModel.value.kind, "line");
    const ready = events.find(event => event.type === "ui_ready")!.data;
    assert.deepEqual(ready, { surface_id: "ui_" + task.id, revision: 2, status: "published" });
    assert.equal(events.at(-1).data.surface_id, "ui_" + task.id);

    // Neither the durable log nor the replayable in-memory log carries bound rows or source SQL.
    for (const log of [h.service.history.listEvents(task.id), h.service.broker.list(task.id)]) {
      const stored = log.filter(event => event.type === "ui_message");
      assert.equal(stored.length, 2);
      for (const event of stored) {
        assert.equal(event.data.messages, undefined);
        assert.equal(typeof event.data.bytes, "number");
        assert.match(event.data.digest as string, /^[a-f0-9]{64}$/);
      }
      assert.doesNotMatch(JSON.stringify(stored), /123\.4500|60\.00|SELECT|createSurface/);
      // Source SQL is only ever the redacted tool argument, as before this phase.
      assert.deepEqual(log.filter(event => /SELECT/.test(JSON.stringify(event))).map(event => event.type), ["tool_started", "tool_started"]);
    }
    assert.doesNotMatch(JSON.stringify(h.service.history.presentation(task.id, h.owner)), /123\.4500|60\.00|SELECT/);

    const published: any = await (await fetch(`${h.base}/v1/tasks/${task.id}/presentation`, { headers: h.auth })).json();
    assert.equal(published.status, "published");
    assert.equal(published.revision, 2);
    assert.deepEqual(published.view, { filters: {}, scenarios: {} });
    assert.equal(published.messages[0].createSurface.dataModel.tables[1].fields.join(), "region,store,amount");
    } finally {
      // Release the stream before the harness closes its server, as the console does on task_finished.
      controller.abort();
    }
  } finally {
    await h.close();
  }
});

it("withdraws a staged view when the answer fails review and when new analysis invalidates the review", async () => {
  const review = (ids: string[]) => ({ name: "analysis_review", args: { status: "supported", refs: [`${ids[0]}#row=0&col=1`, `${ids[1]}#row=0&col=2`] } });
  const publish = (ids: string[]) => ({ name: "presentation_publish", args: view(ids[0]!, ids[1]!) });
  const h = await harness((turn, ids, phase) => {
    if (turn === 0) return plan;
    if (turn === 1 || turn === 2) return queries[turn - 1]!;
    if (turn === 3 || turn === 4) return turn === 3 ? review(ids) : publish(ids);
    // Phase 1 re-analyses and reviews again; phase 2 reviews a second time without re-publishing.
    if (phase === 1 && turn === 5) return { name: "query_execute", args: { sql: "SELECT region, sum(amount) AS amount FROM sales GROUP BY region" } };
    if (phase === 1 && turn === 6) return review(ids);
    if (phase === 1 && turn === 7) return publish(ids);
    if (phase === 2 && turn === 5) return review(ids);
    return { content: phase === 0 ? `华东销售额 123.4500 ${ids[0]}#row=1&col=1` : `华东销售额 123.4500 ${ids[0]}#row=0&col=1；门店明细 60.00 ${ids[1]}#row=0&col=2` };
  });
  try {
    const failed = await h.run("引用错误");
    assert.equal(failed.task.status, "incomplete");
    assert.equal(failed.task.surface_id, undefined);
    const failure = failed.events.filter(event => ["ui_message", "ui_error", "ui_ready"].includes(event.type));
    assert.deepEqual(failure.map(event => event.type), ["ui_message", "ui_error"]);
    assert.equal(failure[1]!.data.code, "ANALYSIS_REVIEW_REQUIRED");
    const missing = await fetch(`${h.base}/v1/tasks/${failed.task.id}/presentation`, { headers: h.auth });
    assert.equal(missing.status, 404);
    await missing.text();

    h.reset(1);
    const restaged = await h.run("重新分析");
    assert.equal(restaged.task.status, "succeeded", JSON.stringify(restaged.task.error));
    const flow = restaged.events.filter(event => ["ui_message", "ui_error", "ui_ready"].includes(event.type));
    assert.deepEqual(flow.map(event => event.type), ["ui_message", "ui_error", "ui_message", "ui_ready"]);
    assert.equal(flow[1]!.data.code, "REVIEW_INVALIDATED");
    assert.equal(flow[2]!.data.revision, 1);
    assert.equal(flow[3]!.data.revision, 1);
    assert.equal(restaged.task.surface_id, "ui_" + restaged.task.id);
    assert.equal(h.ids.length, 5);

    // A second review supersedes the one that authorized the staged view, so the preview is withdrawn.
    h.reset(2);
    const rereviewed = await h.run("再次复核");
    assert.equal(rereviewed.task.status, "succeeded", JSON.stringify(rereviewed.task.error));
    assert.equal(rereviewed.task.surface_id, undefined);
    const superseded = rereviewed.events.filter(event => ["ui_message", "ui_error", "ui_ready"].includes(event.type));
    assert.deepEqual(superseded.map(event => event.type), ["ui_message", "ui_error"]);
    assert.equal(superseded[1]!.data.code, "REVIEW_INVALIDATED");
  } finally {
    await h.close();
  }
});

it("applies deterministic interactions with revision, idempotency and identity checks, and never re-queries the source", async () => {
  const h = await harness((turn, ids) => {
    if (turn === 0) return plan;
    if (turn === 1 || turn === 2) return queries[turn - 1]!;
    if (turn === 3) return { name: "analysis_review", args: { status: "supported", refs: [`${ids[0]}#row=0&col=1`, `${ids[1]}#row=0&col=2`] } };
    if (turn === 4) return { name: "presentation_publish", args: view(ids[0]!, ids[1]!) };
    return { content: `华东销售额 123.4500 ${ids[0]}#row=0&col=1；门店明细 60.00 ${ids[1]}#row=0&col=2` };
  });
  try {
    const { task } = await h.run("区域销售与门店分析");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    const surface = "ui_" + task.id;
    const url = () => `${h.base}/v1/tasks/${task.id}/presentation`;
    const before: any = await (await fetch(url(), { headers: h.auth })).json();
    const queriesBefore = h.session.db.snapshot().queries.used;
    const budgetBefore = task.queries_used;
    let revision = before.revision;
    let key = 0;
    const send = (body: Record<string, unknown>, auth: Record<string, string> = h.auth) =>
      post(h.base, task.id, auth, { surface_id: surface, revision, idempotency_key: `key-${String(++key).padStart(8, "0")}`, ...body });
    const ok = async (body: Record<string, unknown>) => {
      const response = await send(body);
      assert.equal(response.status, 200, await response.clone().text());
      const payload: any = await response.json();
      assert.equal(payload.revision, ++revision);
      return payload;
    };
    const rejected = async (body: Record<string, unknown>, status: number, code: string) => {
      const response = await send(body);
      assert.equal(response.status, status, await response.clone().text());
      assert.equal((await response.json() as any).error.code, code);
    };

    const status = async (response: Promise<Response>) => {
      const resolved = await response;
      const text = await resolved.text();
      return { code: resolved.status, text };
    };
    assert.deepEqual(await status(post(h.base, task.id, {}, { surface_id: surface, revision, action: "clear" })), { code: 401, text: '{"error":{"code":"UNAUTHORIZED","message":"Missing or invalid bearer token"}}' });
    assert.deepEqual(await status(send({ action: "clear" }, { ...h.auth, "x-caller-id": "other" })), { code: 404, text: `{"error":{"code":"TASK_NOT_FOUND","message":"Task ${task.id} not found"}}` });
    assert.deepEqual(await status(send({ action: "clear", surface_id: "ui_task_00000000000000000000" })), { code: 404, text: '{"error":{"code":"TASK_NOT_FOUND","message":"No published presentation for this task"}}' });

    const filtered = await ok({ action: "filter", component_id: "region", value: "华东" });
    assert.deepEqual({ mode: filtered.mode, messages: filtered.messages, view: filtered.view, change: filtered.change, replayed: filtered.replayed },
      { mode: "state", messages: [], view: { filters: { region: "华东" }, scenarios: {} }, change: "visual", replayed: false });
    await rejected({ action: "filter", component_id: "region", value: "西北" }, 400, "INVALID_INPUT");
    await rejected({ action: "filter", component_id: "metric", value: "华东" }, 400, "INVALID_INPUT");
    await rejected({ action: "filter", component_id: "price", value: 500 }, 400, "INVALID_INPUT");
    await rejected({ action: "filter", component_id: "date", value: { start: "2026-12-05" } }, 400, "INVALID_INPUT");
    await rejected({ action: "filter", component_id: "date", value: { start: "2026-12-02", end: "2026-12-01" } }, 400, "INVALID_INPUT");
    await ok({ action: "filter", component_id: "price", value: 100 });
    await ok({ action: "filter", component_id: "date", value: { start: "2026-12-01" } });
    await rejected({ action: "simulate", component_id: "metric", percent: 10 }, 400, "INVALID_INPUT");
    await rejected({ action: "simulate", component_id: "whatif", percent: 500 }, 400, "INVALID_INPUT");
    const simulated = await ok({ action: "simulate", component_id: "whatif", percent: 10 });
    assert.deepEqual(simulated.view, { filters: { region: "华东", price: 100, date: { start: "2026-12-01" } }, scenarios: { whatif: 10 } });
    await rejected({ action: "restyle", component_id: "rows", kind: "line" }, 400, "INVALID_INPUT");
    await rejected({ action: "restyle", component_id: "chart", kind: "bar" }, 400, "INVALID_INPUT");
    await rejected({ action: "explode" }, 400, "INVALID_INPUT");
    await rejected({ action: "clear", component_id: "whatif" }, 400, "INVALID_INPUT");
    assert.equal(revision, 5, "rejected interactions never advance the revision");

    const restyleKey = `key-${String(++key).padStart(8, "0")}`;
    const restyle = { surface_id: surface, revision, idempotency_key: restyleKey, action: "restyle", component_id: "chart", kind: "line" };
    const response = await post(h.base, task.id, h.auth, restyle);
    assert.equal(response.status, 200);
    const switched: any = await response.json();
    revision = switched.revision;
    assert.deepEqual({ mode: switched.mode, change: switched.change, view: switched.view }, { mode: "patch", change: "visual", view: simulated.view });
    assert.equal(switched.messages.length, 1);
    assert.ok(UpdateDataModelMessageSchema.safeParse(switched.messages[0]).success);
    assert.deepEqual(switched.messages[0].updateDataModel, { surfaceId: surface, path: `/nodes/${CHART_SLOT}`, value: { id: "chart", component: "ECharts", kind: "line", fields: ["region", "amount"], result_id: h.ids[0] } });

    const replay = await post(h.base, task.id, h.auth, restyle);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { ...switched, replayed: true });
    const reused = await post(h.base, task.id, h.auth, { ...restyle, kind: "bar" });
    assert.equal(reused.status, 400);
    assert.equal((await reused.json() as any).error.code, "INVALID_INPUT");
    const stale = await post(h.base, task.id, h.auth, { ...restyle, idempotency_key: `key-${String(++key).padStart(8, "0")}`, revision: revision - 1 });
    assert.equal(stale.status, 409);
    assert.deepEqual((await stale.json() as any).error.details, { revision });

    const after: any = await (await fetch(url(), { headers: h.auth })).json();
    assert.equal(after.revision, revision);
    assert.deepEqual(after.view, simulated.view);
    assert.deepEqual(after.messages[0].createSurface.dataModel.tables, before.messages[0].createSurface.dataModel.tables);
    assert.equal(after.messages[0].createSurface.dataModel.nodes[CHART_SLOT].kind, "line");
    assert.equal(h.session.db.snapshot().queries.used, queriesBefore, "a visual change reuses the saved data");
    assert.equal(task.queries_used, budgetBefore);

    // The official processor accepts the patch on top of the first revision and reaches the second.
    const names = ["Row", "Column", "Grid", "Card", "Tabs", "Text", "Metric", "EvidenceLink", "DataTable", "Select", "Slider", "DateRange", "Artifact", "ECharts", "VegaLite", "Mermaid", "WhatIf"];
    const catalog = new Catalog("d4t4gent:analysis-v1", "1.0", names.map(name => ({
      name, tagName: "d4-" + name.toLowerCase(), element: class {},
      schema: z.object({ slot: z.number().int().min(0).max(31), ...(["Row", "Column", "Grid", "Card", "Tabs"].includes(name) && { children: ChildListSchema }) }).strict(),
    })));
    const processor = new MessageProcessor([catalog], undefined, { validationConfig: STRICT_VALIDATION });
    let model: any;
    processor.onSurfaceCreated(created => { model = created; });
    processor.processMessages([before.messages[0]]);
    processor.processMessages(switched.messages);
    assert.deepEqual(model.dataModel.get("/nodes"), after.messages[0].createSurface.dataModel.nodes);
    processor.dispose();

    const ask = (context: object, auth = h.auth) => fetch(`${h.base}/v1/sessions/${h.session.id}/tasks`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ goal: "解释这个选区", context }),
    });
    const selection = { reply_to: task.id, view_revision: revision };
    assert.equal((await ask({ ...selection, view_revision: revision - 1 })).status, 400);
    assert.equal((await ask({ ...selection, selected_view: { filters: ["伪造"] } })).status, 400);
    assert.equal((await ask({ ...selection, recovery: "verify" })).status, 400);
    assert.equal((await ask({ view_revision: revision })).status, 400);
    assert.equal((await ask(selection, Object.assign({}, h.auth, { "x-caller-id": "other" }))).status, 404);
    const posted = await ask(selection);
    assert.equal(posted.status, 202, await posted.clone().text());
    const followUp = h.session.getTask((await posted.json() as any).task.id);
    assert.equal(followUp.goal, "解释这个选区");
    const chosen = followUp.context?.selected_view;
    assert.deepEqual(chosen?.filters.map(f => f.value), ["华东", 100, { start: "2026-12-01" }]);
    assert.equal(chosen?.scenarios[0]?.percent, 10);
    const prompt = promptWithContext(followUp.goal, followUp.context, task);
    assert.match(prompt, /"selected_view"/);
    assert.doesNotMatch(prompt, /"rows":\[|98\.1200/);
    await until(() => Boolean(followUp.finished_at), 15_000);

    h.app.uiEvents = false;
    await h.restart();
    const disabled = await post(h.base, task.id, h.auth, { surface_id: surface, revision, idempotency_key: "key-disabled01", action: "clear" });
    assert.equal(disabled.status, 409);
    assert.equal((await disabled.json() as any).error.code, "FEATURE_UNSUPPORTED");
    const legacy: any = await (await fetch(url(), { headers: h.auth })).json();
    assert.equal(legacy.status, "published");
    assert.equal(legacy.revision, revision);
    h.reset();
    const quiet = await h.run("关闭开关后的任务");
    assert.equal(quiet.task.status, "succeeded", JSON.stringify(quiet.task.error));
    assert.deepEqual(quiet.events.filter(event => ["dataset_ready", "ui_message", "ui_ready", "ui_error", "artifact_ready"].includes(event.type)), []);
    assert.equal(quiet.task.surface_id, "ui_" + quiet.task.id);
  } finally {
    await h.close();
  }
});

it("keeps scenario projection, control predicates and linked results deterministic", () => {
  // Independent float oracle: the projection is the linear estimate rounded to two decimals.
  for (const base of ["123.4500", "98.1200", "0", "-12.5", "0.005", "999999.99"]) {
    for (const percent of [-100, -50, -5, 0, 5, 10, 100]) {
      const expected = Number(base) * (100 + percent) / 100;
      assert.ok(Math.abs(project(base, percent)! - expected) <= 0.005 + 1e-9, `${base} at ${percent}%`);
    }
  }
  assert.equal(project("123.4500", 10), 135.8);
  assert.equal(project("123.4500", -50), 61.73);
  assert.equal(project("123.4500", 0), 123.45);
  assert.equal(project("9007199254740991", 0), 9007199254740991);
  assert.equal(project("x", 10), null);
  assert.equal(project("1", 2.5), null);
  assert.equal(project("1", 101), 2.01);
  assert.equal(Object.is(project("-1", -100), 0), true);

  const sales = { id: "res_sales", fields: ["region", "amount", "day"], columns: [0, 1, 3],
    rows: [["华东", "123.4500", "2026-12-01"], ["华南", "98.1200", "2026-12-02"], [null, "10", "2026-12-03"]] };
  const stores = { id: "res_stores", fields: ["region", "store"], columns: [0, 1], rows: [["华东", "A"], ["华南", "B"]] };
  const select = { id: "region", component: "Select", field: "region", result_id: "res_sales", link: [{ result_id: "res_stores", field: "region" }] } as any;
  const slider = { id: "price", component: "Slider", field: "amount", result_id: "res_sales" } as any;
  const dates = { id: "date", component: "DateRange", field: "day", result_id: "res_sales" } as any;
  assert.deepEqual(controlValues(select, sales), ["华东", "华南", null]);
  assert.deepEqual(controlValues(slider, sales), ["10", "98.1200", "123.4500"]);
  assert.equal(applies(select, sales) && applies(select, stores) && !applies(select, { id: "res_other" }), true);
  assert.equal(applies(slider, stores), false);
  const count = (rows: unknown[][], filter: (row: unknown[]) => boolean) => rows.filter(filter).length;
  assert.equal(count(sales.rows, predicate(select, "region", sales, "华东")!), 1);
  assert.equal(count(sales.rows, predicate(select, "region", sales, null)!), 1);
  assert.equal(count(stores.rows, predicate(select, "region", stores, "华东")!), 1);
  assert.equal(count(sales.rows, predicate(slider, "amount", sales, "98.1200")!), 2);
  assert.equal(count(sales.rows, predicate(dates, "day", sales, { start: "2026-12-02" })!), 2);
  assert.equal(count(sales.rows, predicate(dates, "day", sales, { start: "2026-12-02", end: "2026-12-02" })!), 1);
  assert.equal(predicate(select, "region", sales, undefined), undefined);

  const good = view("res_abcdefgh", "res_12345678") as any;
  assert.equal(parseSpec(good).ids.length, 2);
  for (const mutate of [
    (spec: any) => { spec.components[6].link = [{ result_id: "res_99999999", field: "region" }]; },
    (spec: any) => { spec.components[6].link = [{ result_id: "res_12345678", field: "region" }, { result_id: "res_12345678", field: "store" }, { result_id: "res_12345678", field: "amount" }, { result_id: "res_12345678", field: "day" }]; },
    (spec: any) => { spec.components[6].link = [{ result_id: "res_12345678", field: "region", extra: 1 }]; },
    (spec: any) => { spec.components[4].min = 5; },
    (spec: any) => { spec.components[4].step = 0; },
    (spec: any) => { spec.components[4].step = 2.5; },
    (spec: any) => { spec.components[4].min = -1.5; },
    (spec: any) => { spec.components[4].max = 5000; },
    (spec: any) => { spec.components[4].formula = "amount*2"; },
  ]) {
    const spec = structuredClone(good);
    mutate(spec);
    assert.throws(() => parseSpec(spec), { code: "INVALID_INPUT" });
  }
  const defaults = structuredClone(good);
  delete defaults.components[4].min;
  delete defaults.components[4].max;
  delete defaults.components[4].step;
  assert.deepEqual(parseSpec(defaults).bound.find((c: any) => c.id === "whatif"), { id: "whatif", component: "WhatIf", result_id: "res_abcdefgh", field: "amount", row: 0, label: "华东销售额情景", min: -50, max: 100, step: 5 });
});

it("rejects a link whose field is missing and a date control over a driver-local timestamp", async () => {
  const h = await harness((turn, ids, phase) => {
    if (turn === 0) return plan;
    if (turn === 1 || turn === 2) return queries[turn - 1]!;
    if (turn === 3) return { name: "analysis_review", args: { status: "supported", refs: [`${ids[0]}#row=0&col=1`, `${ids[1]}#row=0&col=2`] } };
    if (turn === 4) {
      const spec = view(ids[0]!, ids[1]!);
      (spec.components[6] as any).link = [{ result_id: ids[1], field: "missing" }];
      return { name: "presentation_publish", args: spec };
    }
    if (turn === 5) return { name: "query_execute", args: { sql: "SELECT region, amount, orders, day::timestamp AS day, target FROM sales" } };
    if (turn === 6) return { name: "analysis_review", args: { status: "supported", refs: [`${ids[0]}#row=0&col=1`, `${ids[1]}#row=0&col=2`, `${ids[2]}#row=0&col=1`] } };
    if (turn === 7) {
      const spec = view(ids[2]!, ids[1]!);
      spec.components.find((node: any) => node.id === "metric")!.result_id = ids[0];
      return { name: "presentation_publish", args: spec };
    }
    return { content: `华东销售额 123.4500 ${ids[0]}#row=0&col=1；门店明细 60.00 ${ids[1]}#row=0&col=2；合计 123.4500 ${ids[2]}#row=0&col=1` };
  });
  try {
    const { task, events } = await h.run("联动字段缺失");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.equal(task.surface_id, undefined);
    assert.deepEqual(events.filter(event => event.type === "ui_message"), []);
    const published = events.filter(event => event.type === "tool_finished" && event.data.tool === "presentation_publish");
    assert.equal(published.length, 2);
    assert.equal(published[0]!.data.error_code, "INVALID_INPUT");
    assert.equal(published[1]!.data.error_code, "INVALID_INPUT");
    assert.match(published[1]!.data.summary as string, /DateRange requires ISO dates/);
    const stored = await h.service.results.read(h.ids[2]!, 0, 1);
    assert.match(String(stored!.rows[0]![3]), /^\d{4}-\d{2}-\d{2}T/, "the driver timestamp is stored as an ISO instant");
  } finally {
    await h.close();
  }
});
