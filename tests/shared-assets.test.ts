import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { AnalysisService, callerKey } from "../src/agent/service.js";
import { createHttpApp } from "../src/api/http.js";
import { adminScope, personalScope } from "../src/business-context/shared.js";
import { businessContextPrompt } from "../src/business-context/store.js";
import { sharedSourceError } from "../src/db/source-errors.js";
import { ConnectionConfig } from "../src/db/types.js";
import { cleanup, testConfig } from "./support.js";

test("shared assets use verified credentials, layered documents, and live grants across sessions", { timeout: 55_000 }, async () => {
  const config = await testConfig();
  config.requireAuth = true;
  config.adminPassword = "fixture-admin-password";
  config.profileSecretKey = "fixture-stable-key";
  config.model.apiKey = "fixture-model-key";
  config.budgets.queryTimeoutMs = 5000;
  const db = new PGlite();
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0, maxConnections: 8 });
  const service = await AnalysisService.create(config);
  const server = createServer(await createHttpApp(service));
  try {
    await socket.start();
    await db.exec(`
      CREATE SCHEMA sales;
      CREATE TABLE sales.orders (id integer);
      INSERT INTO sales.orders VALUES (1);
      CREATE ROLE fixture_reader LOGIN;
      GRANT USAGE ON SCHEMA sales TO fixture_reader;
      GRANT SELECT ON sales.orders TO fixture_reader;
    `);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    async function call(path: string, expected: number, cookie = "", method = "GET", body?: unknown, originHeader?: string) {
      const response = await fetch(origin + path, { method, headers: { cookie, "content-type": "application/json", ...(originHeader ? { origin: originHeader } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const raw = await response.text();
      assert.equal(response.status, expected, `${method} ${path}: ${raw}`);
      return { data: raw ? JSON.parse(raw) : null, cookie: response.headers.get("set-cookie")?.split(";")[0] };
    }
    async function login(username: string) {
      const password = username === "admin" ? config.adminPassword : `fixture-${username}-password`;
      return (await call("/v1/auth/login", 200, "", "POST", { username, password })).cookie!;
    }
    const admin = await login("admin");
    for (const username of ["alice", "bob"]) {
      await call("/api/admin/accounts", 201, admin, "POST", { username, password: `fixture-${username}-password` });
    }
    const alice = await login("alice"), bob = await login("bob");
    const accounts = (await call("/api/account/accounts", 200, admin)).data.accounts;
    const aliceId = accounts.find((account: { username: string }) => account.username === "alice").id;
    const bobId = accounts.find((account: { username: string }) => account.username === "bob").id;
    await call("/api/admin/groups", 403, alice);
    await call("/api/admin/groups", 403, admin, "GET", undefined, "https://other.invalid");
    await call("/api/admin/groups/all", 403, admin, "PATCH", { name: "blocked" });
    await call("/api/admin/groups/all/members", 403, admin, "PUT", { accountIds: [aliceId] });
    const group = (await call("/api/admin/groups", 201, admin, "POST", { name: "Finance" })).data.group;
    await call(`/api/admin/groups/${group.id}/members`, 204, admin, "PUT", { accountIds: [aliceId] });

    const connection = { engine: "postgres", host: "127.0.0.1", port: Number(socket.getServerConn().split(":").at(-1)), database: "postgres",
      user: "fixture_reader", password: "never-return-this-db-password", workspace: { name: "sales" } };
    await db.exec("SET ROLE postgres");
    await call("/api/admin/assets", 403, admin, "POST", { name: "Orders", connection });
    // PGlite multiplexes a single PG backend. Set its effective role before running the
    // wire-protocol tests against that same restricted backend.
    await db.exec("SET ROLE fixture_reader");
    await call("/api/admin/assets/scopes", 403, alice, "POST", { connection });
    await call("/api/admin/assets/test-ssh", 403, alice, "POST", { connection });
    const discovery = (await call("/api/admin/assets/scopes", 200, admin, "POST", { connection })).data;
    assert.ok(discovery.scopes.includes("sales"));
    assert.doesNotMatch(JSON.stringify(discovery), /never-return-this/);
    const databases = (await call("/v1/connections/scopes", 200, alice, "POST",
      { connection, databases: true, withoutDatabase: true })).data;
    assert.ok(databases.scopes.includes("postgres"));
    const asset = (await call("/api/admin/assets", 201, admin, "POST", { name: "Orders", connection })).data.asset;
    assert.equal(service.shared.prepare(asset.id, { host: "different.test" }).password, "");
    assert.equal(service.shared.prepare(asset.id, { proxy: { host: "proxy.test", port: 3128 } }).password, "");
    assert.equal(service.shared.prepare(asset.id, { color: "blue" }).password, connection.password);
    await call(`/api/admin/assets/${asset.id}/scopes`, 403, alice, "POST", {});
    const visible = (await call(`/api/admin/assets/${asset.id}/scopes`, 200, admin, "POST", {})).data;
    assert.deepEqual(visible.scopes, discovery.scopes);
    assert.equal(asset.config.workspace, undefined);
    assert.equal(asset.config.password, undefined);
    const ref = `shared:${asset.id}`, adminPath = `/api/admin/assets/${asset.id}`;
    const userPath = `/api/assets/shared/${asset.id}/contexts`;
    assert.equal((await call("/api/profiles", 200, admin)).data.shared.length, 1);
    assert.deepEqual((await call("/api/profiles", 200, alice)).data.shared, []);
    await call("/api/sessions", 403, alice, "POST", { assetRef: ref });
    await call(adminPath + "/grants", 204, admin, "PUT", { accounts: [], groups: [group.id] });
    const publicView = (await call("/api/profiles", 200, alice)).data.shared[0];
    assert.equal(publicView.database, "postgres");
    assert.equal(publicView.ref, ref);
    assert.doesNotMatch(JSON.stringify(publicView), /127\.0\.0\.1|fixture_reader|host|port|password|ssl|ssh/);
    assert.match(await readFile(join(config.dataDir, "connections.json"), "utf8"), /"secret": "v3:/);
    assert.doesNotMatch(await readFile(join(config.dataDir, "connections.json"), "utf8"), /never-return-this-db-password|127\.0\.0\.1/);
    await call(adminPath + "/test", 403, alice, "POST");
    await call(userPath, 403, bob);

    const common = (await call(adminPath + "/contexts", 201, admin, "POST", { name: "同名", content: "管理员定义" })).data.file;
    await call(adminPath + "/contexts/defaults", 200, admin, "PUT", { ids: [common.id] });
    const own = (await call(userPath, 201, alice, "POST", { name: "同名", content: "个人定义" })).data.file;
    assert.deepEqual((await call(userPath, 200, alice)).data.defaults, [`admin:${common.id}`]);
    await call(userPath + "/personal/" + common.id, 404, alice, "PUT", { name: "overwrite", content: "blocked" });
    await call(userPath + "/defaults", 200, alice, "PUT", { refs: [`admin:${common.id}`, own.id] });
    const session = (await call("/api/sessions", 201, alice, "POST", { assetRef: ref })).data.session;
    assert.equal(session.assetRef, ref);
    assert.equal(session.host, undefined);
    assert.deepEqual(session.business_context.map((file: { source: string }) => file.source), ["admin", "personal"]);
    const owner = `account/${aliceId}`;
    const snapshot = service.history.getSession(session.session_id, owner);
    assert.equal(snapshot.connectionKey, undefined);
    assert.match(businessContextPrompt(snapshot.businessContext!.files), /apply the admin definition/);
    assert.doesNotMatch(JSON.stringify(snapshot), /never-return-this-db-password|127\.0\.0\.1|fixture_reader/);
    const sessionPath = `/api/sessions/${session.session_id}`;
    const catalog = await call(sessionPath + "/catalog", 200, alice);
    assert.ok(catalog.data.objects.some((item: { name: string }) => item.name === "orders"));

    await call(`/api/admin/groups/${group.id}/members`, 204, admin, "PUT", { accountIds: [] });
    assert.equal((await call(sessionPath + "/catalog", 403, alice)).data.error.code, "ASSET_ACCESS_REVOKED");
    assert.equal((await call(sessionPath + "/tasks", 403, alice, "POST", { goal: "查看订单" })).data.error.code, "ASSET_ACCESS_REVOKED");
    await call(sessionPath + "/reconnect", 403, alice, "POST");
    await call(sessionPath, 200, alice);
    await call(userPath, 403, alice);
    await call(adminPath + "/grants", 204, admin, "PUT", { accounts: [aliceId], groups: [] });
    assert.equal((await call(userPath, 200, alice)).data.personal[0].id, own.id);
    const renamed = (await call(adminPath, 200, admin, "PATCH", { name: "Orders 2026", connection: { password: "" } })).data.asset;
    assert.equal(renamed.id, asset.id);
    assert.equal(renamed.version, 2);
    assert.equal(service.shared.connection(asset.id).password, connection.password);
    assert.equal((await call(sessionPath + "/catalog", 409, alice)).data.error.code, "ASSET_CHANGED");
    assert.equal((await call(sessionPath + "/reconnect", 200, alice, "POST")).data.session.assetRef, ref);
    await call(adminPath + "/grants", 204, admin, "PUT", { accounts: [], groups: ["all"] });
    await call("/api/admin/accounts", 201, admin, "POST", { username: "newuser", password: "fixture-newuser-password" });
    const newcomer = await login("newuser");
    assert.equal((await call("/api/profiles", 200, newcomer)).data.shared[0].ref, ref);
    assert.deepEqual((await call(userPath, 200, bob)).data.personal, []);
    const effective = (await call(adminPath + "/effective-accounts", 200, admin)).data;
    assert.deepEqual({ all: effective.all, count: effective.count, accounts: effective.accounts }, { all: true, count: 4, accounts: undefined });
    await call(adminPath + "/grants", 204, admin, "PUT", { accounts: [bobId], groups: [] });
    await call("/api/admin/accounts/bob", 204, admin, "DELETE");
    assert.deepEqual(service.accounts!.grants(asset.id), { accounts: [], groups: [] });
    await call(adminPath, 204, admin, "DELETE");
    assert.equal(service.businessContext.list(adminScope(asset.id)).length, 0);
    assert.equal(service.businessContext.list(personalScope(asset.id, owner)).length, 0);
    const personal = (await call("/v1/connections/profiles/owner-orders", 200, admin, "PUT", { connection })).data.profile;
    const ownSession = (await call("/api/sessions", 201, admin, "POST", { assetRef: `profile:${personal.id}` })).data.session;
    const ownContextPath = `/api/sessions/${ownSession.session_id}/business-context`;
    const original = (await call(ownContextPath, 201, admin, "POST", { name: "私人口径", content: "升级后成为管理员文档" })).data.file;
    await call(ownContextPath + "/defaults", 200, admin, "PUT", { ids: [original.id] });
    const promoted = (await call("/api/admin/assets/promote", 201, admin, "POST", { profileId: personal.id })).data.asset;
    const copied = (await call(`/api/admin/assets/${promoted.id}/contexts`, 200, admin)).data;
    assert.equal(copied.files[0].name, original.name);
    assert.deepEqual(copied.default_ids, [copied.files[0].id]);
    assert.notEqual(copied.files[0].id, original.id);
    assert.equal((await call(ownContextPath, 200, admin)).data.files[0].id, original.id);
    assert.ok((await call("/api/admin/audit", 200, admin)).data.events.some((event: { action: string }) => event.action === "grants_updated"));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await service.shutdown();
    await socket.stop();
    await db.close();
    await cleanup(config);
  }
});

test("shared source errors omit the connection target and credentials", () => {
  const config = ConnectionConfig.parse({ engine: "mysql", host: "internal.example", port: 3306,
    database: "sales", user: "service-reader", password: "fixture-secret" });
  const failure = Object.assign(new Error("unknown column at internal.example:3306 for service-reader, fixture-secret"), { code: "ER_BAD_FIELD_ERROR" });
  const actual = sharedSourceError(failure, config);
  assert.equal(actual.code, "SQL_FIELD_ERROR");
  assert.doesNotMatch(actual.message, /internal\.example|3306|service-reader|fixture-secret/);
  assert.throws(() => callerKey("", "SHARED"), /Reserved caller identity/);
});
