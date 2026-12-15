import assert from "node:assert/strict";
import { it } from "node:test";

const modulePath = "../web/diagrams.js";
const { taskReportRequests } = await import(modulePath);
const id = "task_accounts";
const target = { type: "task", id };
const trace = { kind: "lineage", target };
const metric = { kind: "metric", target };
const timing = { kind: "timing", task_id: id };
const brief = { kind: "brief", task_id: id };

it("offers the call history even when a reply has no persisted result", () => {
  const task = { id, finished_at: "2026-12-10", execution_ms: 0, results: [] };
  assert.deepEqual(taskReportRequests({ ...task, status: "failed", answer: "partial" }), [trace, timing]);
  assert.deepEqual(taskReportRequests({ ...task, status: "succeeded", answer: "你好" }), [trace, timing, brief]);
  assert.deepEqual(taskReportRequests({ id, status: "cancelled" }), [trace]);
});

it("offers scope for pending questions and reused evidence without requiring a diagram", () => {
  assert.deepEqual(taskReportRequests({ id, clarifications: [{}], status: "waiting_for_user" }), [trace, metric]);
  for (const key of ["results", "business_results", "reused_results", "recovery_results", "artifacts", "glossary_hits"])
    assert.deepEqual(taskReportRequests({ id, [key]: ["saved"], status: "succeeded", answer: " " }), [trace, metric]);
});
