import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskRecord } from "../src/agent/runtime.js";
import { projectTaskBrief } from "../src/artifacts/task-brief.js";

const total = "res_abc12345#row=0&col=0";
const ratio = "res_abc12345#row=0&col=1";
const chart = "art_abc12345#cell[region=east,year=2026]";
function task(answer: string): TaskRecord {
  return {
    id: "task_abc12345", session_id: "sess_abc12345", goal: "核对本月交易额", created_at: "2026-12-01T00:00:00Z",
    turns: 1, queries_used: 1, status: "succeeded", answer, results: [],
  };
}

test("extracts a lead, comparisons, risks and actions while retaining exact units and reviewed limitations", () => {
  const input = task([
    "# 交易情况", "## 核心结论", `交易额 **9007199254740993.40** 元（\`${total}\`）。`,
    `- 交易额 9007199254740993.40 元（${total}）。`,
    `- **环比增长率**：-2.00%（${ratio}）。`, "## 主要风险", "月末可能延迟入账。", "## 下一步",
    "1. 对账后再确认。", "### 适用范围与限制", "仅含已支付订单。", "不含退款。",
  ].join("\n"));
  input.analysis_review = { status: "limited", refs: [total, ratio], limitations: ["仅含已支付订单"] };
  assert.deepEqual(projectTaskBrief(input, [total, ratio]), {
    headline: "交易情况", lead: "交易额 9007199254740993.40 元[1]。",
    sections: [
      { title: "对比与变化", items: ["环比增长率：-2.00%[2]。"] },
      { title: "风险提示", items: ["月末可能延迟入账。"] },
      { title: "行动建议", items: ["对账后再确认。"] },
    ],
    limits: ["仅含已支付订单", "不含退款。"], shortened: false,
  });
});

test("numbers authorized references at their original findings without interpreting author-supplied markers", () => {
  const brief = projectTaskBrief(task(
    `东区 6 笔（来源：${chart}、${total}），占比 30% [${ratio}]（估算）。\n原文 [1]。\n另见 res_invalid1。`
  ), [total, chart]);
  assert.equal(brief.lead, "东区 6 笔[2]、[1]，占比 30% 〔依据不可用〕（估算）。");
  assert.deepEqual(brief.sections[0]?.items, ["原文 ［1］。", "另见 〔依据不可用〕。"]);
  assert.doesNotMatch(JSON.stringify(brief), /#row|#cell|res_invalid1/);
});

test("supports server-supplied grouped answers, individual findings and signed values", () => {
  const grouped = task(`**分区订单数**\n\n东区（${total}） 6（${ratio}）。`);
  const groupedBrief = projectTaskBrief(grouped, [total, ratio]);
  assert.equal(groupedBrief.headline, "分区订单数");
  assert.equal(groupedBrief.lead, "东区[1] 6[2]。");
  const list = task(`- 平均值 **12.540**（${total}）\n- 退款占比 **1.25%**（${ratio}）\n\n-20% 是减少百分比。按支付时间统计。`);
  const result = projectTaskBrief(list, [total, ratio]);
  assert.equal(result.lead, "平均值 12.540[1]");
  assert.deepEqual(result.sections[0]?.items, ["退款占比 1.25%[2]", "-20% 是减少百分比。", "按支付时间统计。"]);
});

test("omits fenced payloads, including nested fences and incomplete interactive views", () => {
  const source = [
    "统计范围已确认。", "````sql", "SELECT 1;", "```", "private_data", "````",
    "> ~~~python", "> print(1)", "> ~~~", "仅覆盖 7 天。", "```d4t4-view", `{"base":"${total}"}`,
  ].join("\n");
  const brief = projectTaskBrief(task(source), [total]);
  assert.equal(brief.lead, "统计范围已确认。");
  assert.deepEqual(brief.limits, ["仅覆盖 7 天。"]);
  assert.doesNotMatch(JSON.stringify(brief), /SELECT|private_data|print|base|\[1\]/);
  assert.equal(projectTaskBrief(task("~~~sql\nSELECT 2"), []).lead, "");
  assert.equal(projectTaskBrief({ ...task("未完成结论"), status: "failed" }, []).lead, "");
});

test("uses labeled table rows only as fallback and never clips a numeric value", () => {
  const table = ["| 地区 | 成交额（元） |", "| :-- | --: |", `| A区 | 6.10（${total}） |`, "| B区 | -3.00 |"].join("\n");
  const brief = projectTaskBrief(task(table), [total]);
  assert.equal(brief.lead, "地区 A区 · 成交额（元） 6.10[1]");
  assert.equal(brief.sections[0]?.items[0], "地区 B区 · 成交额（元） -3.00");
  const withText = projectTaskBrief(task(`A区成交额 6.10 元（${total}）。\n${table}`), [total]);
  assert.equal(withText.shortened, true);
  assert.deepEqual(withText.sections, []);
  const long = projectTaskBrief(task("9".repeat(500) + " 万元。\n仅供核对。"), []);
  assert.equal(long.shortened, true);
  assert.doesNotMatch(JSON.stringify(long), /9/);
});

test("selects the cited conclusion ahead of scope text and removes duplicate uncited prose", () => {
  const input = task([
    "## 一、统计范围", "已支付订单。", "## 二、核心结论", "订单数 8 笔。",
    `订单数 8 笔（${total}）。`, "## 三、风险", "部分卖家可能仍在补录。",
  ].join("\n"));
  const result = projectTaskBrief(input, [total]);
  assert.equal(result.headline, input.goal);
  assert.equal(result.lead, "订单数 8 笔[1]。");
  assert.deepEqual(result.sections, [
    { title: "分析口径", items: ["已支付订单。"] },
    { title: "风险提示", items: ["部分卖家可能仍在补录。"] },
  ]);
});
