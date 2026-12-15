import { it } from "node:test";
import assert from "node:assert/strict";
import { harness, plan, queries } from "./support-phase6.js";
import { ToolLeases, projectTools, toolFootprint, type Projection } from "../src/agent/tool-profile.js";
import { reusableReduction } from "../src/analysis/analytics-sdk.js";

it("expires idle task groups, renews active ones and suppresses the unavailable worker", () => {
  const leases = new ToolLeases();
  leases.grant("management", 1); leases.grant("compute", 1);
  leases.touch("snapshot_list", 4);
  assert.deepEqual([...leases.active(5)], ["management"]);
  assert.equal(leases.active(8).size, 0);
  const t = [{name:"result_compute", parameters:{}, description:""}];
  assert.deepEqual(projectTools(t, {lean:true, compact:false, saved:true, reviewed:false, groups:new Set(), workerUnavailable:true}), []);
});

it("exposes the dashboard shorthand before review and never mutates the full catalog", () => {
  const list = ["presentation_publish", "analysis_review", "execute_code", "query_execute", "ask_user"].map(name => ({ name, description: "full", parameters: { full: true } }));
  const state: Projection = { lean: true, compact: true, saved: true, groups: new Set(["visuals"]), reviewed: false };
  assert.deepEqual(projectTools(list, state).map(t => t.name), ["query_execute", "ask_user"]);
  const ready = { ...state, plan: { ...plan.args, answered_at_lock: 0 } as Projection["plan"] };
  const subset = projectTools(list, ready);
  assert.ok(JSON.stringify(subset[0]!.parameters).includes("dashboard"));
  assert.ok(!JSON.stringify(subset[0]!.parameters).includes("components"));
  assert.equal(projectTools(list, { ...ready, reviewed: true })[0], list[0]);
  assert.ok(!projectTools(list.slice(3), ready).some(t => t.name === "execute_code"));
  assert.equal(toolFootprint({ tools: [{ unknown: true }] }), undefined);
  assert.doesNotMatch(JSON.stringify(toolFootprint({ tools: list, messages: ["private"], headers: ["private"] })), /private/);
  assert.deepEqual(toolFootprint({ tools: list })?.names, list.map(t => t.name));
  const google = [{ functionDeclarations: list.map(({ name, parameters }) => ({ name, parametersJsonSchema: parameters })) }];
  const sample = toolFootprint({ tools: google });
  assert.equal(sample?.count, list.length);
  assert.equal(sample?.declaration_bytes, Buffer.byteLength(JSON.stringify(google)));
  assert.deepEqual(sample?.names, list.map(t => t.name));
});

it("projects group declarations only for the requesting task and measures actual Pi requests", async () => {
  const h = await harness((turn, ids, phase) => {
    if (phase) return { content: "完成" };
    if (turn === 0) return { name: "session_info", args: { tool_group: "management" } };
    if (turn === 1) return plan;
    if (turn === 2) return queries[0]!;
    if (turn === 3) return { name: "analysis_review", args: { status: "supported", refs: [ids[0] + "#row=0&col=1"] } };
    return { content: "123.4500 " + ids[0] + "#row=0&col=1" };
  }, { leanTools: true });
  try {
    const { task } = await h.run("核对金额");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.equal(task.tool_footprint?.length, h.declarations.length);
    for (const [i, capture] of h.declarations.entries()) {
      assert.equal(capture.bytes, task.tool_footprint?.[i]?.schema_bytes);
      assert.equal(capture.names.length, task.tool_footprint?.[i]?.count);
    }
    const [initial, requested, ready, , reviewed] = h.declarations;
    assert.ok(initial!.names.includes("session_info") && !initial!.names.includes("chart_archive"));
    assert.ok(requested!.names.includes("chart_archive"));
    assert.ok(ready!.names.includes("presentation_publish"));
    assert.ok(reviewed!.bytes > ready!.bytes + 5000);
    h.reset(1);
    await h.run("谢谢");
    assert.deepEqual(h.declarations.at(-1)!.names, initial!.names);
  } finally { await h.close(); }
});

it("shares a bounded local reduction between HTTP, Pi and snapshots without bypassing explicit recalculation", async () => {
  const sql = "SELECT sum(amount) AS total FROM data";
  assert.equal(reusableReduction(sql), true);
  for (const other of ["SELECT * FROM data LIMIT 1", "SELECT now() FROM data", "SELECT sum(amount) FROM other", "SELECT count(*) FROM data; SELECT 1"]) assert.equal(reusableReduction(other), false);
  const h = await harness(() => ({ content: "ok" }), { leanTools: true });
  try {
    const input = await h.session.db.query("SELECT amount FROM sales");
    // The fixture source read can include a separate budgeted preflight. Measure only the local operations.
    const beforeLocal = h.session.db.snapshot().queries.used;
    assert.ok(beforeLocal > 0);
    const first = await h.service.transformResult(input.id, h.owner, sql);
    const second = await h.session.db.resultSql(input.id, sql);
    assert.equal(second.id, first.id);
    assert.equal(second.cached, true);
    const snapshot = await h.session.db.snapshotCreate(input.id, "Sales");
    assert.equal((await h.session.db.snapshotQuery(snapshot.id, sql)).id, first.id);
    const fresh = await h.session.db.snapshotQuery(snapshot.id, sql, "task_renew", true);
    assert.notEqual(fresh.id, first.id);
    assert.equal(fresh.lineage?.parent_result_id, input.id);
    assert.equal((await h.service.results.read(fresh.id, 0, 1))?.rows[0]?.[0], "221.5700");
    await assert.rejects(h.service.transformResult(input.id, "other", sql), { code: "NOT_FOUND" });
    await assert.rejects(h.service.resultSummary(input.id, "other"), { code: "NOT_FOUND" });
    assert.equal(h.session.db.snapshot().queries.used, beforeLocal, "local reuse and forced recomputation never query the source");
  } finally { await h.close(); }
});
