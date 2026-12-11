import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAnalysisAnswer, completeAnswerRefs, type AnalysisPlan, type AnalysisReview } from "../src/agent/analysis-workflow.js";
import { describeTaskError } from "../src/agent/task-errors.js";

const result = "res_abc12345";
const total = result + "#row=0&col=0";
const average = result + "#row=0&col=1";
const plan: AnalysisPlan = {
  kind: "descriptive", delivery: "answer", scope_status: "ready",
  metric: "订单金额", definition_basis: "已保存结果", answered_at_lock: 0,
};
const review: AnalysisReview = { status: "supported", refs: [total, average], limitations: [] };

test("only completes the first bare ID when exactly one reviewed cell remains", () => {
  assert.equal(completeAnswerRefs(result, [total]), total);
  assert.equal(completeAnswerRefs(result, [total, average]), result);
  assert.equal(completeAnswerRefs(total, [total]), total);
  assert.equal(completeAnswerRefs(`${total} ${result} ${result}`, [total, average]), `${total} ${average} ${result}`);
  assert.equal(completeAnswerRefs(result + "#row=0", [total]), result + "#row=0");
});

test("distinguishes missing review, unresolved scope and both directions of citation mismatch", () => {
  assert.equal(checkAnalysisAnswer({ ...plan, scope_status: "needs_clarification" }, review, total).kind, "scope");
  assert.equal(checkAnalysisAnswer(plan, undefined, total).kind, "no_review");
  const missing = checkAnalysisAnswer(plan, review, total);
  assert.equal(missing.kind, "refs_mismatch");
  assert.deepEqual(missing.missing, [average]);
  assert.deepEqual(missing.extra, []);
  const outside = "res_xyz67890#row=0&col=0";
  const extra = checkAnalysisAnswer(plan, review, `${total} ${average} ${outside}`);
  assert.equal(extra.kind, "refs_mismatch");
  assert.deepEqual(extra.missing, []);
  assert.deepEqual(extra.extra, [outside]);
  assert.equal(checkAnalysisAnswer(plan, review, `${total} ${result}`).text, `${total} ${average}`);
  assert.equal(checkAnalysisAnswer(plan, review, `${total} ${result}`).ok, true);
});

test("interactive view operands do not satisfy the visible answer's citation review", () => {
  const view = '\n\n~~~d4t4-view\n{"type":"scenario","base":"' + total + '","scale":"' + average + '"}\n~~~';
  assert.deepEqual(checkAnalysisAnswer(plan, review, total + view).missing, [average]);
  assert.equal(checkAnalysisAnswer(plan, review, total + " " + average + view).ok, true);
  assert.deepEqual(checkAnalysisAnswer(plan, review, total + view.slice(0, -3)).missing, [average]);
});

test("classifies exact and prefixed codes, including unknown codes", () => {
  const error = (code: string) => describeTaskError({ code, message: "raw details" });
  assert.equal(error("ANALYSIS_REVIEW_REQUIRED").category, "evidence");
  assert.equal(error("SESSION_EXPIRED").category, "interrupted");
  assert.equal(error("SQL_FIELD_ERROR").category, "source");
  assert.equal(error("CHART_MISSING").title, "图表生成失败");
  for (const code of ["UNKNOWN_ERROR", "constructor"]) {
    const classified = error(code);
    assert.equal(classified.category, "internal");
    assert.equal(classified.message, "raw details");
    assert.ok(classified.title && classified.hint);
  }
});
