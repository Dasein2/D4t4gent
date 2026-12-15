import { it } from "node:test";
import assert from "node:assert/strict";
import { Check } from "typebox/value";
import { createDatabaseTools, selectTools, type ToolRuntime } from "../src/agent/tools.js";
import { selectModelTools } from "../src/agent/tool-profile.js";
import { harness, plan, queries } from "./support-phase6.js";

const migrated = ["catalog_search", "catalog_overview", "result_compute", "job_get", "snapshot_list", "chart_list"];

it("uses one scoped, bounded discovery implementation with the original access checks and repeat hints", async () => {
  let blocked = false, checks = 0;
  const searches: Array<{ schema?: string; limit?: number; refresh?: boolean; searchColumns?: boolean }> = [], overviews: unknown[][] = [];
  const db = {
    assertAssetAccess() { checks++; },
    catalogSearch: async (options: typeof searches[number]) => { searches.push(options); return [{ name: "orders", schema: "shop", kind: "table" }]; },
    catalogOverview: async (...args: unknown[]) => { overviews.push(args); return { tables: ["orders"] }; },
  };
  const tools = createDatabaseTools({
    coreTools: true, db, budgets: {}, currentTaskId: () => "task", targetScope: () => "shop",
    sourceBlocked: () => blocked, revealGroup() {},
  } as unknown as ToolRuntime);
  const run = (name: string, input: object) => tools.find(t => t.name === name)!.execute("call", input, undefined, undefined, {} as never);
  const discover = async (input: object) => {
    const result = await run("data_discover", input);
    return { content: result.content, details: result.details as { repeated?: boolean; code?: string } };
  };
  const schema = tools.find(t => t.name === "data_discover")!.parameters;
  for (const input of [{ limit: 201 }, { objects: [] }, { mode: "drop" }, { sql: "text" }]) assert.equal(Check(schema, input), false);
  const search = { search: "orders", refresh: true, search_columns: true };
  assert.deepEqual((await discover(search)).content, (await run("catalog_search", search)).content);
  assert.equal(searches[0]!.schema, "shop");
  assert.equal(searches[0]!.limit, 100);
  assert.equal(searches[0]!.refresh, true);
  assert.equal(searches[0]!.searchColumns, true);
  assert.equal((await discover(search)).details.repeated, true);
  const selected = { schema: "other", objects: [{ name: "orders" }] };
  assert.deepEqual((await discover(selected)).content, (await run("catalog_overview", selected)).content);
  assert.deepEqual(overviews[0], ["other", 12, selected.objects]);
  for (const input of [{ mode: "overview", limit: 21 }, { mode: "search", ...selected }, { ...selected, search: "x" }])
    assert.equal((await discover(input)).details.code, "INVALID_INPUT");
  blocked = true;
  assert.equal((await discover({})).details.code, "SESSION_UNAVAILABLE");
  assert.equal(checks, 9);
  assert.equal(searches.length, 3);
  assert.equal(overviews.length, 2);
});

it("preserves authorized source workspace operations and never restores denied capabilities", () => {
  const tools = createDatabaseTools({ db: {}, budgets: {}, coreTools: true } as unknown as ToolRuntime);
  const features = { explain: false, cancel: true, streaming: true, explainAnalyze: false };
  for (const access of ["none", "views_only"] as const) {
    const allowed = selectTools(tools, { features, workspaceName: "source", workspaceAccess: access });
    const names = selectModelTools(allowed, true).map(t => t.name);
    assert.ok(!names.includes("query_explain"));
    for (const name of ["dataset_list", "dataset_create", "dataset_drop"]) assert.equal(names.includes(name), access !== "none");
    for (const name of migrated) assert.ok(!names.includes(name));
    assert.deepEqual(selectModelTools(allowed, false), allowed);
  }
});

it("registers core tools without lean mode and restores the previous session catalog on rollback", async () => {
  const h = await harness(() => ({ content: "ok" }), { coreTools: true });
  try {
    await h.run("hello");
    const first = h.declarations[0]!;
    assert.ok(first.names.includes("data_discover") && first.names.includes("chart_archive"));
    assert.ok(first.names.includes("presentation_publish"));
    assert.deepEqual(first.names.slice().sort(), h.session.tools.map(t => t.name).sort());
    assert.match(first.system, /data_discover/);
    assert.doesNotMatch(first.system, new RegExp(migrated.join("|")));
    h.app.coreTools = false;
    await h.restart();
    await h.run("hello again");
    const restored = h.declarations.at(-1)!;
    for (const name of migrated) assert.ok(restored.names.includes(name), name);
    assert.ok(!restored.names.includes("data_discover"));
    assert.equal(restored.names.length - first.names.length, migrated.length - 1);
  } finally { await h.close(); }
});

it("keeps leased edits, diagrams, SQL and plots usable without presentation or Python", async () => {
  const h = await harness((turn, ids) => {
    if (turn === 0) return { name: "data_discover", args: { search: "sales" } };
    if (turn === 1) return { name: "data_discover", args: { mode: "overview", objects: [{ name: "sales", schema: "public" }] } };
    if (turn === 2) return { name: "session_info", args: { tool_group: "management" } };
    if (turn === 3) return plan;
    if (turn === 4) return queries[0]!;
    if (turn === 5) return { name: "result_transform", args: { source: { kind: "result", id: ids[0] }, sql: "SELECT sum(amount) AS total FROM data" } };
    if (turn === 6) return { name: "chart_create", args: { result_id: ids[0], type: "bar", x: { field: "region" }, value: { field: "amount" } } };
    if (turn === 7) return { name: "session_info", args: { tool_group: "management" } };
    if (turn === 8) return { name: "snapshot_create", args: { result_id: ids[0], name: "sales" } };
    if (turn === 9) return { name: "workspace_list", args: { section: "snapshots" } };
    if (turn === 10) return { name: "workspace_list", args: { section: "artifacts" } };
    const ref = ids[1] + "#row=0&col=0";
    if (turn === 11) return { name: "analysis_review", args: { status: "supported", refs: [ref] } };
    return { content: "221.5700 " + ref };
  }, { coreTools: true, leanTools: true, presentation: false });
  try {
    const { task, events } = await h.run("核对金额合计");
    assert.deepEqual(events.filter(e => e.type === "tool_finished" && e.data.is_error), []);
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.equal((await h.service.results.read(h.ids[1]!, 0, 1))?.rows[0]?.[0], "221.5700");
    const names = (i: number) => h.declarations[i]!.names;
    assert.ok(!names(0).includes("chart_archive") && names(3).includes("chart_archive"));
    assert.ok(!names(7).includes("snapshot_create") && names(8).includes("snapshot_create"));
    for (const name of ["result_transform", "chart_create", "analysis_diagram", "analysis_review"]) assert.ok(names(4).includes(name), name);
    for (const declaration of h.declarations) {
      for (const name of [...migrated, "presentation_publish", "execute_code"]) assert.ok(!declaration.names.includes(name), name);
      assert.doesNotMatch(declaration.system, /presentation_publish|result_compute|catalog_search/);
    }
    const response = await fetch(h.base + "/v1/tools?session_id=" + h.session.id, { headers: h.auth });
    assert.equal(response.status, 200);
    const { runtime } = await response.json() as { runtime: { core: boolean; session_count: number; model_last_request: { names: string[] } } };
    assert.equal(runtime.core, true);
    assert.equal(runtime.session_count, h.session.tools.length);
    assert.deepEqual(runtime.model_last_request.names, h.declarations.at(-1)!.names);
    for (const section of ["snapshots", "artifacts"]) {
      const page = await fetch(h.base + "/v1/sessions/" + h.session.id + "/workspace?section=" + section, { headers: h.auth });
      const { entries } = await page.json() as { entries: { result_id: string }[] };
      assert.equal(entries[0]?.result_id, h.ids[0]);
    }
    const before = h.session.db.snapshot().queries.used;
    const legacy = await fetch(h.base + "/v1/results/" + h.ids[0] + "/compute", {
      method: "POST", headers: { ...h.auth, "Content-Type": "application/json" },
      body: JSON.stringify({ aggregates: [{ fn: "sum", field: "amount", as: "total" }] }),
    });
    assert.equal(legacy.status, 200);
    const { result } = await legacy.json() as { result: { id: string } };
    assert.equal((await h.service.results.read(result.id, 0, 1))?.rows[0]?.[0], "221.5700");
    assert.equal(h.session.db.snapshot().queries.used, before);
  } finally { await h.close(); }
});
