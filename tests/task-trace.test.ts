import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskEvent } from "../src/agent/events.js";
import type { TaskRecord } from "../src/agent/runtime.js";
import { projectTaskTrace } from "../src/artifacts/task-trace.js";

const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const result = "res_12345678", chart = "art_87654321";
const task: TaskRecord = {
  id: "task_12345678", session_id: "sess_12345678", goal: "private question", answer: "private answer",
  created_at: at(-20), started_at: at(0), finished_at: at(1000), execution_ms: 794,
  status: "succeeded", turns: 2, queries_used: 1, results: [result], artifacts: [chart],
};
function stream() {
  let seq = 0;
  return (time: number, type: TaskEvent["type"], data: TaskEvent["data"] = {}): TaskEvent =>
    ({ id: String(++seq), seq, at: at(time), task_id: task.id, type, data });
}

test("projects Pi turns in start order, with disjoint clock buckets and nested source intervals", () => {
  const e = stream();
  const log = [
    e(0, "task_started"), e(10, "turn_started", { turn: 1, model: "test-model-v1", thinking_level: "max" }),
    e(30, "reasoning_delta", { text: "private thoughts" }),
    e(200, "tool_started", { call_id: "a", tool: "query_execute", args: { label: "分区销售额" } }),
    e(220, "model_response", { turn: 1, has_tools: true, input_tokens: 20, output_tokens: 6 }),
    e(230, "source_request", { id: 1, kind: "metadata", phase: "started" }),
    e(245, "source_request", { id: 2, kind: "source_select", phase: "started" }),
    e(250, "tool_started", { call_id: "b", tool: "result_read", args: { mode: "summary" } }),
    e(280, "source_request", { id: 1, phase: "finished" }),
    e(290, "source_request", { id: 2, phase: "finished", duration_ms: 44 }),
    e(360, "tool_finished", { call_id: "b", duration_ms: 104, details: { row_count: 40 } }),
    e(400, "question_asked", { id: "q", question: "按支付日期统计？" }),
    e(410, "tool_finished", { call_id: "a", details: { result_id: result, row_count: 0, cached: true } }),
    e(420, "usage", { input: 9999, output: 7777 }),
    e(600, "question_answered", { question_id: "q", text: "private free text" }),
    e(610, "task_started", { resumed: true }), e(620, "turn_started", { turn: 2 }),
    e(870, "model_response", { turn: 2, stop_reason: "stop", input_tokens: 0, output_tokens: 0 }),
    e(880, "answer_ready", { answer: task.answer }), e(900, "usage"), e(1001, "task_finished"),
  ];
  const trace = projectTaskTrace(task, [...log, log[3]!].reverse());
  assert.deepEqual(trace.timing, {
    elapsedMs: 1000, queueMs: 20, executionMs: 794, sourceMs: 60,
    waitingMs: 200, toolMs: 200, modelMs: 440, otherMs: 160,
  });
  assert.equal(trace.turns, 2);
  assert.equal(trace.calls, 2);
  const [first, last] = trace.steps.filter(s => s.kind === "turn");
  assert.equal(first!.model, "test-model-v1");
  assert.equal(first!.thinkingLevel, "max");
  assert.equal(first!.reasoningObserved, true);
  assert.equal(first!.responseMs, 210);
  assert.equal(first!.durationMs, 410);
  assert.equal(first!.inputTokens, 20);
  assert.equal(first!.outputTokens, 6);
  assert.equal(last!.inputTokens, 0);
  assert.equal(last!.reasoningObserved, undefined);
  const [a, b] = trace.steps.filter(s => s.kind === "tool");
  assert.equal(a!.purpose, "分区销售额");
  assert.match(a!.outcome!, /复用.*0 行/);
  assert.equal(a!.resultId, result);
  assert.equal(a!.durationMs, 210);
  assert.equal(b!.reportedMs, 104);
  assert.equal(b!.durationMs, 104);
  assert.equal(trace.steps.at(-1)?.startMs, 1000);
  assert.doesNotMatch(JSON.stringify(trace), /private/);
});

test("summarizes recorded plan, repair, review, and publication without replaying raw data", () => {
  const e = stream();
  const { steps, failures, retries } = projectTaskTrace(task, [
    e(0, "turn_started", { turn: 1 }), e(20, "tool_started", { call_id: "a", tool: "analysis_plan" }),
    e(40, "tool_finished", { call_id: "a", details: { scope_status: "ready", metric: "订单金额", window: "上月", grain: "按天", definition_basis: "仅支付成功" } }),
    e(60, "tool_started", { call_id: "b", tool: "query_execute" }),
    e(90, "tool_finished", { call_id: "b", is_error: true, error_code: "SQL_FIELD_ERROR", summary: "private error" }),
    e(95, "retry", { attempt: 1, error: "private retry" }), e(100, "usage"),
    e(120, "notice", { code: "CITATION_REPAIR", text: "private prompt" }),
    e(150, "turn_started", { turn: 2 }), e(200, "tool_started", { call_id: "a", tool: "analysis_review" }),
    e(215, "tool_finished", { call_id: "a", details: { status: "limited", refs: ["private ref"], limitations: ["private"] } }),
    e(300, "tool_started", { call_id: "c", tool: "chart_create" }),
    e(310, "tool_finished", { call_id: "c", details: { chart_id: chart } }),
    e(320, "tool_started", { call_id: "d", tool: "presentation_publish" }),
    e(330, "tool_finished", { call_id: "d", details: { surface_id: "private", citations: ["private"] } }),
    e(340, "usage"), e(350, "ui_ready"), e(1000, "task_finished"),
  ]);
  const [plan, query, review, graph, draft] = steps.filter(s => s.kind === "tool");
  assert.match(plan!.purpose!, /订单金额.*上月.*按天/);
  assert.match(plan!.outcome!, /仅支付成功/);
  assert.equal(query!.code, "SQL_FIELD_ERROR");
  assert.equal(failures, 1);
  assert.equal(retries, 1);
  assert.equal(review!.turn, 2);
  assert.match(review!.outcome!, /1 个引用.*限制/);
  assert.equal(graph!.chartId, chart);
  assert.match(draft!.outcome!, /暂存/);
  assert.ok(steps.some(s => s.code === "CITATION_REPAIR"));
  assert.ok(steps.some(s => s.kind === "presentation" && s.status === "ok"));
  assert.doesNotMatch(JSON.stringify(steps), /private/);
});

test("keeps hidden thinking, SQL, Python, rows, raw errors, and unrelated IDs out of the trace", () => {
  const e = stream();
  const trace = projectTaskTrace(task, [
    e(0, "turn_started", { turn: 1, model: "https://private", thinking_level: "private" }),
    e(2, "message_delta", { text: "private text" }), e(3, "reasoning_delta", { text: "private" }),
    e(4, "notice", { code: "STEERED", text: "private" }),
    e(5, "tool_started", { tool: "query_execute", call_id: "private", args: { sql: "SELECT private", label: "SELECT private", token: "private" } }),
    e(6, "tool_finished", { call_id: "private", summary: "private", details: { preview: [["private"]], result_id: "res_87654321", chart_id: "art_12345678" } }),
    e(7, "tool_started", { tool: "execute_code", call_id: "b", args: { code: "print('private')" } }),
    e(8, "tool_finished", { call_id: "b", details: { stdout: "private", datasets: [{ result_id: result, row_count: 1, alias: "private" }] } }),
    e(9, "tool_started", { tool: "constructor", call_id: "c" }),
    e(10, "tool_finished", { call_id: "c", error_code: "PRIVATE_ERROR", summary: "private" }),
    { ...e(11, "tool_started", { tool: "result_compute" }), task_id: "task_another" },
    e(12, "ui_message", { messages: ["private"] }), e(13, "usage"), e(1000, "task_finished"),
  ]);
  assert.doesNotMatch(JSON.stringify(trace), /private|SELECT|res_87654321|art_12345678|constructor|result_compute/i);
  assert.equal(trace.steps.find(s => s.tool === "execute_code")?.resultId, result);
  assert.equal(trace.timing.modelMs, undefined);
  assert.equal(trace.failures, 1);
});

test("marks broken pairs, repeated dispatch IDs and invalid clocks without inventing spans", () => {
  const e = stream();
  const trace = projectTaskTrace(task, [
    e(0, "task_started"), e(10, "tool_started", { call_id: "a", tool: "query_execute" }),
    e(10, "tool_started", { call_id: "a", tool: "query_execute" }),
    e(20, "source_request", { id: 1, kind: "source_select", phase: "started" }),
    e(30, "source_request", { id: 1, phase: "finished", code: "QUERY_TIMEOUT" }),
    e(50, "task_started", { resumed: true }),
    e(60, "source_request", { id: 1, kind: "metadata", phase: "started" }),
    e(80, "source_request", { id: 1, phase: "finished" }),
    e(100, "tool_finished", { call_id: "b", tool: "result_read", duration_ms: 0 }),
    e(100, "tool_finished", { call_id: "b", tool: "result_read", duration_ms: 0 }),
    e(200, "tool_started", { call_id: "c", tool: "query_explain" }),
    e(120, "tool_finished", { call_id: "c", duration_ms: 50 }),
    e(1000, "task_finished"),
  ]);
  assert.equal(trace.calls, 3);
  assert.equal(trace.timing.sourceMs, 30);
  assert.equal(trace.timing.toolMs, 0);
  assert.equal(trace.timing.otherMs, 1000);
  const [a, b, c] = trace.steps.filter(s => s.kind === "tool");
  assert.equal(a!.status, "incomplete");
  assert.equal(a!.endMs, undefined);
  assert.equal(b!.startMs, undefined);
  assert.equal(b!.reportedMs, 0);
  assert.equal(c!.endMs, undefined);
  assert.ok(trace.notes.length);
});

test("supports older task snapshots with only a clarification, aggregate wait or execution time", () => {
  const trace = projectTaskTrace({ ...task, clarifications: [{
    id: "q", question: "统计日期", impact: "时间范围", asked_at: at(150), expires_at: at(900),
    options: [{ id: "paid", label: "支付时间" }], answer: { text: "private", option_id: "paid", answered_at: at(350) },
  }] }, []);
  assert.equal(trace.timing.waitingMs, 200);
  assert.equal(trace.timing.otherMs, 800);
  assert.match(trace.steps[0]!.outcome!, /支付时间/);
  assert.equal(trace.turns, 2);
  assert.equal(trace.calls, 0);
  assert.ok(trace.notes.length);
  const aggregate = projectTaskTrace({ ...task, waiting_ms: 350 }, []);
  assert.equal(aggregate.timing.waitingMs, 350);
  assert.equal(aggregate.timing.otherMs, 650);
  const missing = projectTaskTrace({ ...task, started_at: undefined }, []);
  assert.equal(missing.timing.elapsedMs, undefined);
  assert.equal(missing.timing.executionMs, 794);
  assert.equal(missing.timing.otherMs, undefined);
});

test("only the first matching response closes the response interval, even on an aborted or failed turn", () => {
  const e = stream();
  const trace = projectTaskTrace({ ...task, status: "failed", error: { code: "MODEL_ERROR", message: "private" } }, [
    e(10, "turn_started", { turn: 1 }), e(12, "model_response", { turn: 7, input_tokens: 999 }),
    e(40, "model_response", { turn: 1, stop_reason: "aborted", input_tokens: 5 }),
    e(45, "model_response", { turn: 1, stop_reason: "stop", input_tokens: 999 }), e(60, "usage"),
    e(100, "turn_started", { turn: 2 }), e(200, "model_response", { turn: 2, stop_reason: "error" }),
    e(1000, "task_finished", { error: { message: "private" } }),
  ]);
  assert.equal(trace.steps[0]!.inputTokens, 5);
  assert.equal(trace.steps[0]!.responseMs, 30);
  assert.equal(trace.steps[0]!.status, "cancelled");
  assert.equal(trace.steps[1]!.status, "error");
  assert.equal(trace.steps[1]!.endMs, undefined);
  assert.equal(trace.timing.modelMs, 130);
  assert.equal(trace.timing.otherMs, 870);
  assert.doesNotMatch(JSON.stringify(trace), /private|999/);
});

test("identifies tool groups, trusted guidance, upload and additional Python outputs without duplication", () => {
  const e = stream();
  const second = "res_99999999", upload = "res_33333333";
  const trace = projectTaskTrace({ ...task, results: [upload, result, second] }, [
    e(1, "dataset_ready", { tool: "attachment_import", result_id: upload, rows: 3 }),
    e(2, "tool_started", { call_id: "a", tool: "session_info", args: { tool_group: "compute" } }),
    e(3, "tool_finished", { call_id: "a", details: { group: "compute" } }),
    e(4, "tool_started", { call_id: "b", tool: "skill_load", args: { id: "statistical-analysis" } }),
    e(5, "tool_finished", { call_id: "b", details: { text: "private", reused: true } }),
    e(10, "tool_started", { call_id: "c", tool: "execute_code" }),
    e(30, "tool_finished", { call_id: "c", details: { datasets: [{ result_id: result }, { result_id: second }] } }),
    e(31, "dataset_ready", { tool: "execute_code", result_id: result }),
    e(32, "dataset_ready", { tool: "execute_code", result_id: second, rows: 10 }),
    e(40, "context_compacting"), e(60, "context_compacted", { completed: true }),
  ]);
  assert.deepEqual(trace.steps.flatMap(s => s.resultId ?? []), [upload, result, second]);
  assert.match(trace.steps[1]!.title, /本地计算/);
  assert.match(trace.steps[2]!.purpose!, /统计分析/);
  assert.equal(trace.steps.at(-1)?.durationMs, 20);
  assert.equal(trace.timing.toolMs, 22);
  assert.doesNotMatch(JSON.stringify(trace), /private/);
});
