import assert from "node:assert/strict";
import { it } from "node:test";
import { harness, plan, queries } from "./support-phase6.js";
import { until } from "./support.js";
import { explainReview, reviewProblem } from "../src/agent/review-recovery.js";
import { previewText, visibleTurn } from "../web/chat-history.js";
import { describeCell } from "../web/review-recovery.js";

it("distinguishes missing review, truncated and simulated data without claiming the SQL was wrong", () => {
  const check = { ok: false, kind: "no_review" as const, text: "", extra: [], missing: [] };
  for (const [reason, expected] of [["truncated", "不完整"], ["synthetic", "模拟"], ["invalidated", "更新"], ["invalid_ref", "单元格"], ["not_recalculated", "重算"]] as const) {
    assert.ok(explainReview(reviewProblem(check, [], undefined, reason)).hint.includes(expected));
  }
  const refs = Array.from({ length: 80 }, (_, row) => `res_abcdefgh#row=${row}&col=2`);
  const problem = reviewProblem({ ...check, kind: "refs_mismatch", extra: refs });
  assert.equal(problem.extra.length, 16);
  assert.equal(problem.extra_count, 80);
  assert.equal(describeCell(refs[2], { results: ["res_abcdefgh"] }, problem), "结果 1 · 第 3 行 · 第 3 列");
  assert.match(explainReview(problem).hint, /80 处未经核对/);
});

it("selects the active question from variable-height turns and keeps the last short answer reachable", () => {
  assert.equal(visibleTurn([], 5, true), -1);
  assert.equal(visibleTurn([15, 98, 400, 413], 0, false), 0);
  assert.equal(visibleTurn([15, 98, 400, 413], 98, false), 1);
  assert.equal(visibleTurn([15, 98, 400, 413], 98, true), 3);
  assert.equal(previewText("  问\n题📊编号  ", 4), "问 题📊…");
});

it("defers review and presentation schemas until ready, guards rechecks and rejects stale totals on recalculation", async t => {
  const h = await harness((turn, ids, phase) => {
    const ref = `${ids[0]}#row=0&col=1`;
    if (phase === 0) {
      if (turn === 0) return plan;
      if (turn === 1) return queries[0]!;
      if (turn === 2) return { name: "analysis_review", args: { status: "supported", refs: [ref] } };
      return { content: `华东销售额 123.4500 ${ids[0]}#row=1&col=1` };
    }
    if (phase === 1) {
      if (turn === 0) return { name: "result_read", args: { result_id: ids[1] } };
      if (turn === 1) return { name: "analysis_review", args: { status: "supported", refs: [ids[1] + "#row=0&col=0"] } };
      if (turn === 2) return { name: "analysis_review", args: { status: "supported", refs: [ref] } };
      return { content: "华东销售额 123.4500 " + ref };
    }
    if (phase === 2 && turn === 0) return { name: "analysis_review", args: { status: "supported", refs: [ref] } };
    return { content: "华东销售额 123.4500 " + ref };
  }, { compactTools: true });
  try {
    const { task } = await h.run("区域销售");
    assert.equal(task.status, "incomplete");
    const [first, ready] = h.declarations;
    assert.ok(first!.names.includes("analysis_plan"));
    for (const tool of ["analysis_review", "presentation_publish"]) {
      assert.ok(!first!.names.includes(tool));
      assert.ok(ready!.names.includes(tool));
    }
    assert.ok(first!.bytes + 7000 < ready!.bytes);
    t.diagnostic(`Pi schema bytes: ${first!.names.length} tools/${first!.bytes} before plan; ${ready!.names.length} tools/${ready!.bytes} ready`);
    assert.equal(task.error?.review?.fields?.[task.analysis_review!.refs[0]!], "amount");
    const other = await h.session.db.query("SELECT 1 AS unrelated");
    h.ids.push(other.id);
    h.reset(1);
    const post = (context: object, caller?: string) => fetch(h.base + `/v1/sessions/${h.session.id}/tasks`, {
      method: "POST", headers: { ...h.auth, "Content-Type": "application/json", ...(caller ? { "x-caller-id": caller } : {}) },
      body: JSON.stringify({ goal: "核对", context }),
    });
    const selection = { reply_to: task.id, recovery: "verify" };
    assert.equal((await post(selection, "other")).status, 404);
    assert.equal((await post({ ...selection, target_scope: "public" })).status, 400);
    assert.equal((await post({ ...selection, reply_to: "task_" + "a".repeat(20) })).status, 404);
    const response = await post(selection);
    assert.equal(response.status, 202);
    const attempt = h.session.getTask((await response.json() as any).task.id);
    await until(() => !!attempt.finished_at, 15_000);
    assert.equal(attempt.status, "succeeded", JSON.stringify(attempt.error));
    assert.equal(attempt.queries_used, 0);
    const rejected = h.service.history.listEvents(attempt.id).filter(e => e.type === "tool_finished" && e.data.is_error);
    assert.deepEqual(rejected.map(e => e.data.error_code), ["FORBIDDEN", "ANALYSIS_REVIEW_REQUIRED"]);
    h.reset(2);
    const stale = h.session.submit("按原口径重算", { context: { recovery: "recalculate", reply_to: task.id }, maxTurns: 2 });
    await until(() => !!stale.finished_at, 15_000);
    assert.equal(stale.status, "incomplete");
    assert.equal(stale.error?.review?.reason, "not_recalculated");
    assert.ok(!h.service.history.listEvents(stale.id).some(e => e.type === "answer_ready"));
    await h.restart();
    assert.deepEqual(h.session.getTask(task.id).error?.review, JSON.parse(JSON.stringify(task.error!.review)));
  } finally { await h.close(); }
});
