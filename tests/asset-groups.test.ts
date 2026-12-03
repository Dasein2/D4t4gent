import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const assets = await readFile(new URL("../web/assets.js", import.meta.url), "utf8");
const profileStart = html.indexOf("const PROFILE_KEY =");
const profileEnd = html.indexOf("async function refreshProfiles", profileStart);
const groupStart = html.indexOf("const EXTRA_GROUPS_KEY =");
const groupEnd = html.indexOf("async function deleteSavedConnection", groupStart);
assert.ok(profileStart >= 0 && profileEnd > profileStart);
assert.ok(groupStart >= 0 && groupEnd > groupStart);
const source = assets.replaceAll("export function", "function") + "\n" +
  html.slice(profileStart, profileEnd) + html.slice(groupStart, groupEnd);
const profileKey = "data-agent-connections-v1";
const groupKey = "data-agent-asset-groups-v1";

interface Profile {
  id?: string;
  name: string;
  group?: string;
  engine: string;
  password?: string;
  ssh?: object;
}

interface Request {
  path: string;
  method: string;
  body: { group?: string; from?: string; to?: string };
}

interface Group {
  key: string;
  title: string;
  connections: string[];
}

function workspace(options: {
  server?: Profile[];
  browser?: Profile[];
  groups?: string[];
  storage?: Map<string, string>;
  account?: string;
} = {}) {
  const storage = options.storage ?? new Map([
    [profileKey, JSON.stringify(options.browser ?? [])],
    [groupKey, JSON.stringify(options.groups ?? [])],
  ]);
  let server = structuredClone(options.server ?? []);
  let failure: Error | undefined;
  const requests: Request[] = [];
  const state: { account: { username: string } | null; profiles: Profile[] } = {
    account: options.account ? { username: options.account } : null, profiles: structuredClone(server),
  };
  const context = createContext({
    state,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    renderAssets() {},
    initProfiles: async () => { state.profiles = structuredClone(server); },
    api: async (path: string, request: Omit<Request, "path">) => {
      requests.push(JSON.parse(JSON.stringify({ path, ...request })));
      if (failure) throw failure;
      if (path === "/v1/connections/groups") {
        server = server.map((profile) => profile.group === request.body.from ? { ...profile, group: request.body.to } : profile);
      } else {
        const name = decodeURIComponent(path.slice("/v1/connections/profiles/".length));
        assert.ok(server.some((profile) => profile.name === name));
        server = server.map((profile) => profile.name === name ? { ...profile, group: request.body.group || undefined } : profile);
      }
    },
  });
  runInContext(source, context);
  function call(name: string, ...args: unknown[]): Promise<void> {
    context.fixtureArgs = args;
    return runInContext(`${name}(...fixtureArgs)`, context) as Promise<void>;
  }
  return {
    storage,
    requests,
    failNextRequest: () => { failure = new Error("fixture request failed"); },
    move: (name: string, group: string) => {
      context.fixtureName = name;
      const profile = runInContext("readProfiles().find(profile => profile.name === fixtureName)", context);
      assert.ok(profile);
      return call("moveConnectionToGroup", profile, group);
    },
    rename: (from: string, to: string) => call("renameConnectionGroup", from, to),
    delete: (name: string) => call("deleteConnectionGroup", name),
    create: (name: string) => call("createConnectionGroup", name),
    tree: () => JSON.parse(runInContext(`JSON.stringify(buildAssetGroups(readProfiles(), [], new Set(), new Set(), extraGroups())
      .map(group => ({ key: group.key, title: group.title, connections: group.assets.map(asset => asset.title) })))`, context)) as Group[],
    reload: () => workspace({ server, storage }),
  };
}

const saved: Profile = {
  id: "profile_fixture",
  name: "fixture:database",
  group: "来源分组",
  engine: "postgres",
  password: "fixture-secret",
  ssh: { hops: [{ auth: { method: "privateKey", privateKey: "fixture-key" } }] },
};

test("moving the last server connection keeps both folders after reload and sends only the group label", async () => {
  const view = workspace({ server: [saved], groups: ["目标分组"] });
  await view.move(saved.name, "目标分组");
  const expected = [
    { key: "group:来源分组", title: "来源分组", connections: [] },
    { key: "group:目标分组", title: "目标分组", connections: [saved.name] },
  ];
  const sorted = (groups: Group[]) => groups.sort((first, second) => first.key.localeCompare(second.key));
  assert.deepEqual(sorted(view.tree()), sorted(expected));
  assert.deepEqual(sorted(view.reload().tree()), sorted(expected));
  assert.deepEqual(view.requests, [{
    path: "/v1/connections/profiles/fixture%3Adatabase",
    method: "PATCH",
    body: { group: "目标分组" },
  }]);
});

test("moving a browser connection preserves its empty source folder and credentials after reload", async () => {
  const view = workspace({ browser: [saved] });
  await view.move(saved.name, "目标分组");
  assert.deepEqual(view.requests, []);
  assert.deepEqual(JSON.parse(view.storage.get(profileKey)!), [{ ...saved, group: "目标分组" }]);
  assert.ok(view.tree().some((group) => group.title === "来源分组" && group.connections.length === 0));
  assert.deepEqual(view.reload().tree(), view.tree());
});

test("moving to ungrouped retains the named source folder without creating a named empty group", async () => {
  const view = workspace({ server: [saved] });
  await view.move(saved.name, "");
  const tree = view.reload().tree();
  assert.ok(tree.some((group) => group.title === "来源分组" && group.connections.length === 0));
  assert.ok(tree.some((group) => group.key === "group:" && group.connections.includes(saved.name)));
  assert.deepEqual(JSON.parse(view.storage.get(groupKey)!), ["来源分组"]);
});

test("a server folder renamed before being emptied keeps its new name after reload", async () => {
  const view = workspace({ server: [saved] });
  await view.rename("来源分组", "重命名分组");
  await view.move(saved.name, "目标分组");
  const tree = view.reload().tree();
  assert.ok(tree.some((group) => group.title === "重命名分组" && group.connections.length === 0));
  assert.ok(!tree.some((group) => group.title === "来源分组"));
  assert.deepEqual(view.requests[0], {
    path: "/v1/connections/groups", method: "PATCH", body: { from: "来源分组", to: "重命名分组" },
  });
});

test("a failed move preserves the original folder list and connection assignment", async () => {
  const view = workspace({ server: [saved], groups: ["已有空组"] });
  const before = [...view.storage];
  const tree = view.tree();
  view.failNextRequest();
  await assert.rejects(view.move(saved.name, "新目标"), /fixture request failed/);
  assert.deepEqual([...view.storage], before);
  assert.deepEqual(view.reload().tree(), tree);
});

test("a failed rename does not replace the stored folder name", async () => {
  const view = workspace({ server: [saved], groups: ["来源分组"] });
  const before = [...view.storage];
  view.failNextRequest();
  await assert.rejects(view.rename("来源分组", "新名字"), /fixture request failed/);
  assert.deepEqual([...view.storage], before);
  assert.ok(view.reload().tree().some((group) => group.title === "来源分组"));
});

test("only explicitly deleting an emptied folder removes it after reload", async () => {
  const view = workspace({ server: [saved] });
  await view.move(saved.name, "目标分组");
  await assert.rejects(view.delete("目标分组"), /分组内还有连接/);
  await view.delete("来源分组");
  assert.deepEqual(view.reload().tree(), [{ key: "group:目标分组", title: "目标分组", connections: [saved.name] }]);
});

test("empty folders are stored per account, so another login in the same browser never sees or deletes them", async () => {
  const storage = new Map<string, string>();
  const admin = workspace({ storage, account: "admin" });
  const analyst = workspace({ storage, account: "analyst" });
  await admin.create("管理员分组");
  assert.deepEqual(analyst.tree(), []);
  await analyst.create("分析师分组");
  assert.deepEqual(admin.tree().map((group) => group.title), ["管理员分组"]);
  await admin.delete("管理员分组");
  assert.deepEqual(admin.tree(), []);
  assert.deepEqual(analyst.tree().map((group) => group.title), ["分析师分组"]);
  assert.ok(![...storage.keys()].includes(groupKey), "an account never writes the shared unscoped key");
});

test("renaming a folder to an existing empty folder rejects without changing either folder", async () => {
  const view = workspace({ server: [saved], groups: ["已有空组"] });
  const before = [...view.storage];
  await assert.rejects(view.rename("来源分组", "已有空组"), /已存在同名分组/);
  assert.deepEqual(view.requests, []);
  assert.deepEqual([...view.storage], before);
  assert.deepEqual(view.reload().tree(), view.tree());
});
