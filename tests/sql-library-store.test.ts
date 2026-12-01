import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AppError } from "../src/errors.js";
import { SqlLibraryStore } from "../src/sql-library/store.js";

const scope = "c".repeat(64), other = "d".repeat(64);
const draft = (sql: string, extra = {}) => ({ name: "Daily count", description: "Orders by day", group: "Orders", sql, ...extra });

test("SQL library validates on create and SQL changes, protects revisions and keeps run metadata out of revisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "data-agent-sql-library-"));
  try {
    const store = new SqlLibraryStore(root);
    const validate = (sql: string) => { if (!/^SELECT\b/i.test(sql)) throw new AppError("INVALID_INPUT", "read-only SELECT required"); };
    const first = store.create(scope, draft("SELECT 1 AS n"), validate);
    assert.match(first.id, /^sql_[a-f0-9]{20}$/);
    assert.equal(store.update(scope, first.id, draft(" SELECT 1 AS n "), first.revision, () => assert.fail("no change")).revision, first.revision);
    assert.throws(() => store.create(scope, draft("x".repeat(30_001)), validate), /30000/);
    if (process.platform !== "win32") {
      assert.equal((await stat(join(root, scope))).mode & 0o777, 0o700);
      assert.equal((await stat(join(root, scope, first.id + ".json"))).mode & 0o777, 0o600);
    }
    assert.throws(() => store.create(scope, draft("SELECT 1 AS n", { name: "duplicate" }), validate), /相同 SQL/);
    assert.throws(() => store.create(scope, draft("DELETE FROM orders"), validate), /read-only/);
    const summary = store.list(scope);
    assert.deepEqual(summary.groups, ["Orders"]);
    assert.equal(summary.items[0]?.sqlPreview, "SELECT 1 AS n");
    assert.equal("sql" in (summary.items[0] ?? {}), false);
    assert.equal(store.list(other).items.length, 0);
    const edited = store.update(scope, first.id, draft("SELECT 2 AS n"), first.revision, validate);
    assert.notEqual(edited.revision, first.revision);
    assert.throws(() => store.update(scope, first.id, draft("DELETE FROM orders"), edited.revision, validate), /read-only/);
    assert.throws(() => store.update(scope, first.id, draft("SELECT 3 AS n"), first.revision, validate),
      (error: unknown) => error instanceof AppError && error.code === "REVISION_CONFLICT" && error.status === 409);
    const runAt = "2026-01-01T00:00:00.000Z";
    store.recordRun(scope, edited, { at: runAt, status: "succeeded", durationMs: 12, rowCount: 1, resultId: "res_fixture" });
    const afterRun = store.get(scope, first.id);
    assert.equal(afterRun.revision, edited.revision);
    assert.equal(afterRun.lastRun?.resultId, "res_fixture");
    store.recordRun(scope, { ...edited, revision: "stale-revision" }, { at: "2026-01-02T00:00:00.000Z", status: "failed", durationMs: 1 });
    assert.equal(store.get(scope, first.id).lastRun?.resultId, "res_fixture");
    store.delete(scope, first.id, afterRun.revision);
    assert.deepEqual(await readdir(join(root, scope)), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
