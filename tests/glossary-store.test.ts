import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AppError } from "../src/errors.js";
import { GlossaryStore } from "../src/glossary/store.js";
import { businessContextScope } from "../src/business-context/store.js";
import { ConnectionConfig } from "../src/db/types.js";

const scopeA = "a".repeat(64), scopeB = "b".repeat(64);
const draft = { term: "近期", synonyms: ["最近"], definition: "最近 7 天", expression: "created_at >= current_date - 7", enabled: true };

test("glossary store normalizes uniqueness, persists atomic private records, snapshots revisions and isolates scopes", async () => {
  const root = await mkdtemp(join(tmpdir(), "data-agent-glossary-"));
  try {
    const store = new GlossaryStore(root);
    const first = store.create(scopeA, draft);
    assert.match(first.id, /^trm_[a-f0-9]{20}$/);
    if (process.platform !== "win32") {
      assert.equal((await stat(join(root, scopeA))).mode & 0o777, 0o700);
      assert.equal((await stat(join(root, scopeA, first.id + ".json"))).mode & 0o777, 0o600);
    }
    assert.deepEqual(await readdir(join(root, scopeA)), [first.id + ".json"]);
    assert.match(await readFile(join(root, scopeA, first.id + ".json"), "utf8"), /最近 7 天/);
    assert.throws(() => store.create(scopeA, { term: "新别名", synonyms: ["近期"], definition: "冲突" }),
      (error: unknown) => error instanceof AppError && error.code === "INVALID_INPUT" && /近期/.test(error.message));
    assert.throws(() => store.create(scopeA, { term: "甲", synonyms: [], definition: "单字拒绝" }), />=2|至少需要 2 个字符/);
    assert.throws(() => store.create(scopeA, { term: "重复", synonyms: ["重复"], definition: "重复" }), /重复/);
    const noExpression = store.create(scopeB, { term: "ＧＭＶ", definition: "示例" });
    assert.throws(() => store.create(scopeB, { term: "成交额", synonyms: ["gmv"], definition: "冲突" }), /ＧＭＶ/);
    assert.equal(store.update(scopeB, noExpression.id, { term: "ＧＭＶ", definition: "示例", expression: " " }, noExpression.revision).revision, noExpression.revision);
    await writeFile(join(root, scopeA, `trm_${"f".repeat(20)}.json`), "{broken");
    assert.deepEqual(store.list(scopeA).map(entry => entry.id), [first.id]);
    assert.equal(store.list(scopeB, "最近").length, 0);
    assert.equal(store.get(scopeA, first.id).revision, first.revision);
    const same = store.update(scopeA, first.id, { ...draft, synonyms: ["最近", "近来"] }, first.revision);
    assert.notEqual(same.revision, first.revision);
    const unchanged = store.update(scopeA, first.id, { ...draft, synonyms: ["最近", "近来"] }, same.revision);
    assert.equal(unchanged.revision, same.revision);
    assert.throws(() => store.update(scopeA, first.id, draft, first.revision),
      (error: unknown) => error instanceof AppError && error.code === "REVISION_CONFLICT" && error.status === 409 && error.details?.revision === same.revision);
    store.delete(scopeA, first.id, same.revision);
    assert.throws(() => store.get(scopeA, first.id), (error: unknown) => error instanceof AppError && error.code === "NOT_FOUND");
    assert.throws(() => store.list("../"), (error: unknown) => error instanceof AppError && error.code === "INVALID_INPUT");
    assert.throws(() => store.get(scopeA, "../../outside"), (error: unknown) => error instanceof AppError && error.code === "INVALID_INPUT");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("business scopes include both caller and complete database identity", () => {
  const base = ConnectionConfig.parse({ engine: "postgres", host: "localhost", port: 5432, database: "sales", user: "reader", password: "p", environment: "production" });
  assert.equal(businessContextScope("alice", base), businessContextScope("alice", { ...base }));
  assert.notEqual(businessContextScope("alice", base), businessContextScope("bob", base));
  assert.notEqual(businessContextScope("alice", base), businessContextScope("alice", { ...base, database: "other" }));
});
