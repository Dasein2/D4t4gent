import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { DEFAULT_ANALYSIS } from "../src/analysis/options.js";
import { AnalysisRuntime } from "../src/analysis/execution/runtime.js";
import { ScienceEnvironment, SCIENCE_LOCK, SCIENCE_PACKAGES } from "../src/analysis/execution/environment.js";
import { sha256 } from "../src/analysis/execution/protocol.js";
import { harness, plan, queries } from "./support-phase6.js";

const environment = ScienceEnvironment.parse({ sdk: "2", seed: 42, python: "3.12.13", packages: SCIENCE_PACKAGES, lock_sha256: SCIENCE_LOCK });
const exact = "12345678901234567890.001";
const output = { status: "succeeded", stdout: "private", stderr: "", outputs: [{ alias: "fit", columns: [
  { name: "label", type: "text" }, { name: "amount", type: "decimal" },
], rows: [["=1+2", exact]] }], exports: [{ alias: "fit", format: "csv" }, { alias: "fit", format: "json" }] };

it("binds the fixed science profile to the shipped dependency lock and all installed versions", async () => {
  const lock = (await readFile(new URL("../sandbox/requirements.lock", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  assert.equal(sha256(lock), SCIENCE_LOCK);
  assert.deepEqual(Object.fromEntries([...lock.matchAll(/^([a-z0-9-]+)==(\S+) /gm)].map(m => [m[1], m[2]])), SCIENCE_PACKAGES);
  for (const line of lock.replace(/\\\n/g, "").trim().split("\n")) assert.match(line, /--hash=sha256:[a-f0-9]{64}/);
  assert.ok(!ScienceEnvironment.safeParse({ ...environment, packages: { ...environment.packages, pandas: "0.1" } }).success);
  assert.ok(!ScienceEnvironment.safeParse({ ...environment, lock_sha256: "a".repeat(64) }).success);
});

it("authorizes file downloads against workspace lineage, preserves precision and restores virtual files after restart", async () => {
  const h = await harness(() => ({ content: "ok" }));
  try {
    const a = await h.session.db.query("SELECT amount FROM sales");
    const b = await h.session.db.query("SELECT amount FROM stores");
    const context = { sessionId: h.session.id, ownerKey: h.owner, taskId: "task_files", toolCallId: "first", deadline: Date.now() + 20000, assertActive() {} };
    const req = { language: "python", inputs: { a: a.id, b: b.id }, code: "private code fixture" };
    const runtime = (response: unknown, science = true, limit = 4, present = true) => new AnalysisRuntime(h.service.results, DEFAULT_ANALYSIS,
      { environment: present ? environment : undefined, healthy: async () => true, run: async () => response }, "sha256:" + "a".repeat(64), join(h.app.dataDir, "audit"), science, limit);
    await assert.rejects(runtime(output, true, 4, false).execute(context, req), { code: "SANDBOX_UNAVAILABLE" });
    await assert.rejects(runtime(output, false).execute(context, req), { code: "SANDBOX_OUTPUT_INVALID" });
    await assert.rejects(runtime(output, true, 1).execute(context, req), { code: "ARTIFACT_LIMIT_REACHED" });
    for (const exports of [[{ alias: "other", format: "csv" }], [{ alias: "fit", format: "html" }],
      [{ alias: "fit", format: "json", path: "x" }], [output.exports[0], output.exports[0]]]) {
      await assert.rejects(runtime({ ...output, exports }).execute(context, req), { code: "SANDBOX_OUTPUT_INVALID" });
    }
    assert.equal((await h.service.results.batches.listBySession(h.session.id)).length, 0);
    const executor = runtime(output);
    const receipt = await executor.execute(context, req);
    assert.equal(executor.snapshot().completed, 1);
    assert.equal(executor.snapshot().active, 0);
    assert.doesNotMatch(JSON.stringify(executor.snapshot()), /private|sess_|account|https|sha256/);
    const record = await h.service.results.batches.get(receipt.execution_id);
    assert.deepEqual(record?.inputs, receipt.datasets[0]!.lineage?.parents);
    assert.ok(record!.timeoutMs! <= 20000);
    assert.equal((await fetch(h.base + "/api/admin/analysis-runtime")).status, 403);
    assert.equal(receipt.artifacts.length, 2);
    assert.equal(receipt.datasets[0]!.lineage?.parents.length, 2);
    assert.deepEqual(receipt.environment, environment);
    const [csv, json] = receipt.artifacts;
    const url = (file: string) => `${h.base}/v1/sessions/${h.session.id}/workspace/files/${file}`;
    const get = (file: string) => fetch(url(file), { headers: h.auth });
    assert.equal((await fetch(url(csv!.id))).status, 401);
    assert.equal((await fetch(url(csv!.id), { headers: { ...h.auth, "x-caller-id": "another" } })).status, 404);
    assert.equal((await get("file_" + "1".repeat(24))).status, 404);
    const file = await get(csv!.id);
    assert.equal(file.status, 200);
    assert.match(file.headers.get("content-disposition")!, /attachment.*fit.csv/);
    assert.match(file.headers.get("cache-control")!, /no-store/);
    assert.equal(await file.text(), `label,amount\r\n'=1+2,${exact}\r\n`);
    await h.restart();
    const listing = await h.service.listWorkspace(h.session.id, h.owner, { section: "artifacts" });
    assert.equal(listing.entries.filter(x => x.type === "calculation_file").length, 2);
    assert.doesNotMatch(JSON.stringify(listing), /private|1234567890/);
    assert.deepEqual((await (await get(json!.id)).json() as any).rows, output.outputs[0]!.rows);
    assert.deepEqual((await runtime(null).execute(context, req)).artifacts, receipt.artifacts);
    const audit = await readFile(join(h.app.dataDir, "audit", "exports.ndjson"), "utf8");
    assert.ok(audit.includes(csv!.id) && audit.includes(json!.id));
    await h.service.results.deleteSession(h.session.id);
    assert.equal((await get(csv!.id)).status, 404);
  } finally { await h.close(); }
});

it("connects the existing Pi execution tool to file receipts and events without sending file contents", async () => {
  let id = "";
  const owner = "account/science";
  const h = await harness((turn, ids) => {
    if (!turn) return plan;
    if (turn < 3) return queries[turn - 1]!;
    if (turn === 3) return { name: "execute_code", args: { language: "python", code: "private fixture", inputs: { a: ids[0], b: ids[1] } } };
    if (turn === 4) return { name: "analysis_review", args: { status: "supported", refs: [id + "#row=0&col=1"] } };
    return { content: `${exact} ${id}#row=0&col=1` };
  }, { owner, sandbox: { owners: [owner], science: true, manager: { healthy: async () => true, environment, run: async job => {
    assert.equal(job.inputs.length, 2);
    id = "res_" + job.id.slice(4) + "00";
    return output;
  } } } });
  try {
    const { task, events } = await h.run("计算并导出");
    assert.equal(task.status, "succeeded", JSON.stringify(task.error));
    assert.equal(task.calculation_files?.length, 2);
    const runs = await h.service.listWorkspace(h.session.id, h.owner, { section: "runs" });
    const runsMeta = runs.entries.find(e => e.id === task.id)?.executions as any[];
    assert.equal(runsMeta[0].files, 2);
    assert.equal(runsMeta[0].outputs, 1);
    assert.doesNotMatch(JSON.stringify(runsMeta), /private|1234567890/);
    assert.deepEqual(events.at(-1)?.data.calculation_files, task.calculation_files);
    const ready = events.filter(e => e.type === "artifact_ready");
    assert.deepEqual(ready.map(e => e.data.artifact_id), task.calculation_files?.map(f => f.id));
    assert.doesNotMatch(JSON.stringify(ready), /1234567890|private/);
    assert.ok(!task.artifacts?.length, "calculation files are not chart IDs");
  } finally { await h.close(); }
});
