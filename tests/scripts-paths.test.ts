import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const existsFromRoot = (path: string) => existsSync(join(root, path));

test("npm and Docker test commands resolve the repository's root scripts", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const expected = {
    accounts: "scripts/manage-accounts.ts",
    smoke: "scripts/smoke-http.sh",
    "test:integration:local": "scripts/test-integration-local.mjs",
    "eval:experience": "scripts/evaluate-answer-experience.ts",
  };
  for (const [name, path] of Object.entries(expected)) {
    assert.ok(pkg.scripts[name]?.includes(path), `${name} must invoke ${path}`);
    assert.ok(existsFromRoot(path), `${name} target does not exist: ${path}`);
  }

  const compose = readFileSync(join(root, "docker-compose.test.yml"), "utf8");
  for (const path of ["scripts/seed/postgres.sql", "scripts/seed/mysql.sql"]) {
    assert.ok(compose.includes(`./${path}:`), `Docker test fixture must mount ${path}`);
    assert.ok(existsFromRoot(path), `Docker test fixture does not exist: ${path}`);
  }
});

test("migrated script entry points and their local fixtures are present", () => {
  for (const path of [
    "scripts/pglite-server.mjs",
    "scripts/seed/postgres-pglite.sql",
    "scripts/e2e.sh",
    "scripts/remote-pg.sh",
    "scripts/doris-pilot-check.ts",
    "scripts/doris-pilot/planner.ts",
    "scripts/doris-pilot/service.ts",
    "scripts/doris-pilot/store.ts",
    "scripts/brand/build-brand.mjs",
    "scripts/brand/geometry.mjs",
  ]) assert.ok(existsFromRoot(path), `missing migrated script or fixture: ${path}`);
});

test("operator smoke scripts do not assume WSL or a fixed Windows installation path", () => {
  for (const path of ["scripts/smoke-http.sh", "scripts/e2e.sh", "scripts/remote-pg.sh"]) {
    const source = readFileSync(join(root, path), "utf8");
    assert.doesNotMatch(source, /\/mnt\/c\/Windows\/System32\/curl\.exe/, `${path} must use PATH-resolved curl`);
    assert.doesNotMatch(source, /\bwslpath\b/, `${path} must handle native paths without WSL`);
    assert.doesNotMatch(source, /NODE_BIN:-node\.exe/, `${path} must default to PATH-resolved Node`);
  }
});
