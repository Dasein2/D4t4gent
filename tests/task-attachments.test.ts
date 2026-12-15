import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { harness, plan } from "./support-phase6.js";
import { safeAttachmentError } from "../src/agent/task-attachments.js";
import { until } from "./support.js";

const png = { name: "截图.png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEElEQVR4AQEFAPr/AHstQ/8D/QHriCZITQAAAABJRU5ErkJggg==" };
const csv = { name: "收入.csv", data: Buffer.from("code,amount,secret\n001,12345678901234567890.1234,restricted-value\n002,0.2000,hidden").toString("base64") };
type Harness = Awaited<ReturnType<typeof harness>>;

function post(h: Harness, attachments: unknown, options: { other?: boolean; ordinary?: boolean; context?: unknown } = {}) {
  return fetch(`${h.base}/v1/sessions/${h.session.id}/tasks` + (options.ordinary ? "" : "/attachments"), {
    method: "POST", headers: { ...h.auth, "content-type": "application/json", ...(options.other && { "x-caller-id": "other" }) },
    body: JSON.stringify({ goal: "请汇总附件中的金额", context: options.context, attachments }),
  });
}

test("chat uploads reach only the intended model turn and saved results support local SQL, evidence, isolation and purge", async () => {
  const requests: string[] = [];
  let resultId = "", sumId = "";
  const h = await harness(turn => {
    const ids = [...new Set(requests.at(-1)?.match(/res_[a-f0-9]{20,24}/g))];
    if (turn === 0) { resultId = ids[0]!; return plan; }
    if (turn === 1) return { name: "result_transform", args: {
      source: { kind: "result", id: resultId }, sql: "SELECT SUM(amount) AS total FROM data",
    } };
    if (turn === 2) {
      sumId = ids[1]!;
      return { name: "analysis_review", args: { status: "supported", refs: [sumId + "#row=0&col=0"] } };
    }
    return { content: turn === 3 ? `金额合计 12345678901234567890.3234 ${sumId}#row=0&col=0` : "好的" };
  }, { imageInput: true, leanTools: true, coreTools: true, onRequest: payload => requests.push(JSON.stringify(payload.messages)) });
  try {
    h.app.analysis = { masking: [{ column: "SECRET", mode: "deny" }] };
    assert.equal(h.session.snapshot().image_input, true);
    const response = await post(h, [png, csv]);
    const body = await response.json();
    assert.equal(response.status, 202, JSON.stringify(body));
    const task = h.session.getTask(body.task.id);
    await until(() => Boolean(task.finished_at), 25_000);
    assert.ok(resultId, JSON.stringify(task.error));
    assert.ok(sumId, requests[2]?.slice(-900));
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.equal(task.queries_used, 0);
    assert.deepEqual(task.results, [resultId, sumId]);
    assert.equal(task.attachments?.[1]?.results?.[0], resultId);
    assert.deepEqual(task.attachments?.map(f => f.kind), ["image", "table"]);
    assert.ok(requests.length >= 4 && requests.every(req => req.includes("data:image/png;base64," + png.data)));
    assert.ok(!requests[0]!.includes("12345678901234567890") && !requests.some(req => req.includes("restricted-value")));
    assert.ok(!JSON.stringify([body, task]).includes(png.data));
    const page = await h.service.readResult(resultId, h.owner, 0, 10);
    assert.deepEqual(page.rows, [["001", "12345678901234567890.1234", null], ["002", "0.2000", null]]);
    assert.equal(page.upload?.filename, csv.name);
    assert.equal((await h.service.resultEvidence(resultId + "#row=0&col=0", h.owner)).value, "001");
    assert.equal((await h.service.resultEvidence(sumId + "#row=0&col=0", h.owner)).value, "12345678901234567890.3234");
    assert.equal((await h.service.results.get(sumId))?.lineage?.parent_result_id, resultId);
    const other = await fetch(h.base + "/v1/results/" + resultId, { headers: { ...h.auth, "x-caller-id": "other" } });
    assert.equal(other.status, 404);
    await h.run("好的");
    assert.ok(!requests.at(-1)!.includes(png.data));
    const dir = join(h.app.dataDir, "conversations", h.session.id);
    const files = (await readdir(dir)).filter(name => name.endsWith(".jsonl"));
    assert.ok(files.length);
    for (const name of files) assert.ok(!(await readFile(join(dir, name), "utf8")).includes(png.data));
    await h.restart();
    assert.deepEqual((await h.service.readResult(resultId, h.owner, 0, 10)).rows, page.rows);
    await h.service.deleteSession(h.session.id, h.owner);
    assert.equal(await h.service.results.get(resultId), undefined);
  } finally { await h.close(); }
});

test("attachment endpoint rejects mixed failures atomically, unsupported models, ownership bypass and excessive files", async () => {
  const h = await harness(() => ({ content: "好的" }));
  try {
    assert.equal(h.session.snapshot().image_input, false);
    assert.equal((await post(h, [csv], { other: true })).status, 404);
    assert.equal((await post(h, [csv], { ordinary: true })).status, 400);
    assert.equal((await post(h, [csv], { context: { recovery: "verify" } })).status, 400);
    assert.equal((await (await post(h, [csv, png])).json()).error.code, "FEATURE_UNSUPPORTED");
    for (const invalid of [[], [csv, csv, csv, csv, csv], [{ ...csv, name: "../escape.csv" }],
      [{ ...csv, name: "macro.xlsm" }], [{ ...csv, data: csv.data + "!" }], [csv, { ...csv, name: "fake.xlsx" }],
      [{ ...csv, data: "a".repeat(7_000_000) }], [{ ...csv, result_id: "res_forged" }]]) {
      const response = await post(h, invalid);
      assert.equal(response.status, 400, (await response.text()).slice(0, 180));
    }
    assert.equal(h.session.listTasks().length, 0);
    assert.deepEqual(await h.service.listResults(h.session.id, h.owner), []);
    const valid = await post(h, [csv, csv]);
    assert.equal(valid.status, 202);
    const task = h.session.getTask((await valid.json()).task.id);
    await until(() => Boolean(task.finished_at));
    assert.equal(new Set(task.results).size, 2);
    assert.equal(task.attachments?.[1]?.results?.length, 1);
    const imported = await h.service.listResults(h.session.id, h.owner);
    h.app.analysis = { maxSessionBytes: imported.reduce((sum, item) => sum + item.bytes, 0) };
    await h.restart();
    const limited = await post(h, [csv]);
    assert.equal(limited.status, 202);
    const failed = h.session.getTask((await limited.json()).task.id);
    await until(() => Boolean(failed.finished_at));
    assert.equal(failed.error?.code, "DATASET_LIMIT_REACHED");
    assert.equal(failed.attachments?.[0]?.results, undefined);
    assert.equal((await h.service.listResults(h.session.id, h.owner)).length, 2);
  } finally { await h.close(); }
});

test("clarification retains the image only for its active task and does not duplicate table imports", async () => {
  const requests: string[] = [];
  const h = await harness(turn => turn === 0
    ? { name: "ask_user", args: { question: "统计所有订单吗？", impact: "会影响统计范围。" } }
    : { content: "已确认范围。" }, { imageInput: true, onRequest: payload => requests.push(JSON.stringify(payload.messages)) });
  try {
    const response = await post(h, [csv, png]);
    assert.equal(response.status, 202);
    const task = h.session.getTask((await response.json()).task.id);
    await until(() => task.status === "waiting_for_user", 10_000);
    assert.equal((await post(h, [png])).status, 409);
    assert.equal(task.results.length, 1);
    assert.ok(!safeAttachmentError("gateway error " + png.data, task.attachments).includes(png.data));
    h.session.answerClarification(task.id, { question_id: task.clarifications![0]!.id, text: "全部订单" });
    await until(() => Boolean(task.finished_at), 10_000);
    assert.equal(task.results.length, 1);
    assert.equal(requests.length, 2);
    assert.ok(requests.every(request => request.split(png.data).length === 2));
    await h.run("收到");
    assert.ok(!requests.at(-1)?.includes(png.data));
  } finally { await h.close(); }
});
