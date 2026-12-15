import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { AnalysisService } from "../src/agent/service.js";
import { ManagedModel, ProviderWrite, ProviderStore } from "../src/agent/provider-store.js";
import { createHttpApp } from "../src/api/http.js";
import { cleanup, testConfig } from "./support.js";

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as any).port}`;
}
async function close(server?: Server) {
  if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
}

test("project providers work without pi, isolate credentials, test drafts and survive restart", async () => {
  const app = await testConfig(); app.allowModelEdit = true; app.profileSecretKey = "fixture-master-key";
  const requests: { auth?: string; org?: string; path?: string }[] = [];
  const upstream = createServer(async (req, res) => {
    requests.push({ auth: req.headers.authorization, org: req.headers["x-org"] as string, path: req.url });
    if (req.method === "GET") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "alpha" }, { id: "beta" }, { id: "alpha" }] })); return; }
    for await (const _ of req) { /* drain */ }
    if (req.url?.includes("echo")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "project-secret private-org", type: "invalid_request_error" } })); return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "alpha", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const baseUrl = await listen(upstream) + "/v1";
  let service: AnalysisService | undefined, http: Server | undefined;
  try {
    service = await AnalysisService.create(app);
    const web = await createHttpApp(service); http = createServer(web);
    const origin = await listen(http);
    // The HTML and optional module must be deployable together, including retry cache-busters.
    const module = await fetch(origin + "/model-manager.js?load=2");
    assert.equal(module.status, 200);
    assert.match(module.headers.get("content-type") || "", /javascript/);
    assert.match(await module.text(), /export function initModelManager/);
    const call = async (path: string, method = "GET", body?: unknown, auth = true) => {
      const res = await fetch(origin + path, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: "Bearer test-token" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() as any };
    };
    const config = { name: "Independent", api: "openai-completions", baseUrl, models: [
      { id: "alpha", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } },
      { id: "beta", reasoning: true, thinkingLevelMap: { minimal: null, max: "high" } },
    ], apiKey: "project-secret", headers: { "X-Org": "private-org" } };
    assert.equal((await call("/v1/model/providers", "GET", undefined, false)).status, 401);
    assert.equal((await call("/v1/model/providers/gw", "PUT", config)).status, 200);
    let listing = (await call("/v1/model/providers")).body;
    assert.deepEqual(listing.providers[0].models.map((m: any) => m.thinkingLevelMap), config.models.map((m) => m.thinkingLevelMap));
    assert.equal(listing.providers[0].has_api_key, true);
    assert.deepEqual(listing.providers[0].header_names, ["X-Org"]);
    assert.equal(JSON.stringify(listing).includes("project-secret"), false);
    assert.equal(JSON.stringify(listing).includes("private-org"), false);
    assert.equal((await call("/v1/model/providers/gw/discover", "POST", { ...config, apiKey: undefined, headers: undefined })).body.models.length, 2);
    const before = service.modelView();
    const probe = (await call("/v1/model/providers/gw/test", "POST", { config: { ...config, apiKey: undefined, headers: undefined }, modelId: "alpha" })).body;
    assert.equal(probe.ok, true, JSON.stringify(probe));
    assert.equal(service.modelView().provider, before.provider, "testing a draft cannot activate it");
    assert.equal(requests.at(-1)?.auth, "Bearer project-secret");
    assert.equal(requests.at(-1)?.org, "private-org");
    const badProbe = (await call("/v1/model/providers/gw/test", "POST", { config: { ...config, baseUrl: baseUrl + "/echo" }, modelId: "alpha" })).body;
    assert.equal(badProbe.ok, false);
    assert.equal(JSON.stringify(badProbe).includes("project-secret"), false);
    assert.equal(JSON.stringify(badProbe).includes("private-org"), false);
    // New destinations do not get saved credentials without explicit re-entry.
    await call("/v1/model/providers/gw/test", "POST", { config: { ...config, baseUrl: baseUrl + "/new", apiKey: undefined, headers: undefined }, modelId: "alpha" });
    assert.equal(requests.at(-1)?.path?.includes("/new"), false);
    const switched = await call("/v1/model/select", "POST", { provider: "gw", modelId: "alpha", thinkingLevel: "high" });
    assert.equal(switched.status, 200); assert.equal(switched.body.api_key_source, "managed");
    assert.equal(service.modelView().thinking_level, "high");
    assert.equal(service.channels().channels.find((c) => c.id === "gw")?.source, "project");
    assert.equal((await call("/v1/model/providers/gw", "DELETE")).status, 400);
    assert.equal((await call("/v1/model/providers/gw", "PUT", { ...config, models: [{ id: "beta" }] })).status, 400);
    assert.equal((await call("/v1/model/providers/gw", "PUT", { ...config, baseUrl: baseUrl + "/other", apiKey: undefined, headers: undefined })).status, 400);
    assert.equal((await call("/v1/model/providers/gw", "PUT", { ...config, apiKey: "!whoami" })).status, 400);
    const publicFile = await readFile(join(app.dataDir, "model-providers.json"), "utf8");
    const generated = await readFile(join(app.dataDir, "pi", "models.json"), "utf8");
    const keys = await readFile(join(app.dataDir, "model-provider-secrets.json"), "utf8");
    for (const secret of ["project-secret", "private-org"]) {
      assert.equal(publicFile.includes(secret), false); assert.equal(generated.includes(secret), false); assert.equal(keys.includes(secret), false);
    }
    // Restart from a fresh config, without any pi directory or environment key.
    await service.shutdown(); const fresh = { ...app, model: { provider: "openai", modelId: "gpt-5.2", thinkingLevel: "off" as const } };
    service = await AnalysisService.create(fresh);
    assert.equal(service.modelView().provider, "gw"); assert.equal(service.modelView().ready, true);
    assert.deepEqual(service.providerCatalog().providers[0]!.models.map((m) => m.thinkingLevelMap), config.models.map((m) => m.thinkingLevelMap));
    assert.equal((await service.testModel()).ok, true);
    assert.equal(requests.at(-1)?.auth, "Bearer project-secret");
    // A second channel never borrows the first one's credential.
    await service.saveProvider("other", ProviderWrite.parse({ ...config, name: "Other", apiKey: undefined, headers: undefined }));
    // Concurrent writes serialize instead of dropping each other's catalogue additions.
    await Promise.all(["parallel-a", "parallel-b"].map((id) => service!.saveProvider(id, ProviderWrite.parse({ ...config, name: id, apiKey: undefined, headers: undefined }))));
    assert.ok(service.providerCatalog().providers.some((p) => p.id === "parallel-a"));
    assert.ok(service.providerCatalog().providers.some((p) => p.id === "parallel-b"));
    await service.deleteProvider("parallel-a"); await service.deleteProvider("parallel-b");
    await service.selectChannel("other", "beta");
    assert.equal(service.modelReady, false); assert.equal((await service.testModel()).ok, false);
    await service.saveProvider("other", ProviderWrite.parse({ ...config, name: "Other", apiKey: null, headers: {}, authMode: "none" }));
    assert.equal(service.modelReady, true); assert.equal((await service.testModel()).ok, true);
    await service.deleteProvider("gw");
    assert.equal(service.providerCatalog().providers.some((p) => p.id === "gw"), false);
    await service.selectChannel("openai", "gpt-5.2");
    await service.deleteProvider("other");
    assert.equal(service.providerCatalog().providers.length, 0);
    app.allowModelEdit = false;
    // HTTP retains the original service, whose configuration gate still applies.
    assert.equal((await call("/v1/model/providers/denied", "PUT", config)).status, 403);
  } finally { await close(http); await close(upstream); await service?.shutdown(); await cleanup(app); }
});

test("read-only pi channels cannot be copied into project providers through HTTP", async () => {
  const app = await testConfig(); app.allowModelEdit = true;
  const modelsPath = join(app.dataDir, "source-models.json"), settingsPath = join(app.dataDir, "source-settings.json");
  let service: AnalysisService | undefined, http: Server | undefined;
  try {
    await writeFile(modelsPath, JSON.stringify({ providers: { "pi-source": { api: "openai-completions", baseUrl: "https://example.com/v1", apiKey: "import-secret", models: [{ id: "alpha", reasoning: true }] } } }));
    await writeFile(settingsPath, JSON.stringify({ enabledModels: ["pi-source/*"] }));
    const original = await readFile(modelsPath, "utf8");
    app.piModelsPath = modelsPath; app.piSettingsPath = settingsPath;
    service = await AnalysisService.create(app);
    assert.ok(service.channels().channels.some((channel) => channel.id === "pi-source"));
    const origin = await listen(http = createServer(await createHttpApp(service)));
    const res = await fetch(origin + "/v1/model/import-pi", {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ sourceId: "pi-source", targetId: "independent" }),
    });
    assert.equal(res.status, 404);
    assert.deepEqual(service.providerCatalog().providers, []);
    assert.equal("pi_available" in service.providerCatalog(), false);
    assert.equal(await readFile(modelsPath, "utf8"), original);
  } finally { await close(http); await service?.shutdown(); await cleanup(app); }
});

test("thinking mappings accept individual overrides and reject unknown levels or invalid values", () => {
  const parse = (thinkingLevelMap: unknown) => ManagedModel.safeParse({ id: "alpha", reasoning: true, thinkingLevelMap });
  for (const map of [{ xhigh: "xhigh" }, { max: "max" }, { low: null }]) {
    const result = parse(map);
    assert.ok(result.success);
    assert.deepEqual(result.data.thinkingLevelMap, map);
  }
  for (const map of [{ turbo: "high" }, { max: 3 }, { xhigh: "x".repeat(41) }]) {
    assert.equal(parse(map).success, false);
  }
});

test("replacing the default model happens in one save instead of two refusals", async () => {
  const app = await testConfig(); app.allowModelEdit = true; app.profileSecretKey = "fixture-master-key";
  const auths: (string | undefined)[] = [];
  const upstream = createServer(async (req, res) => {
    auths.push(req.headers.authorization);
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "beta", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "beta", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const baseUrl = await listen(upstream) + "/v1";
  let service: AnalysisService | undefined, http: Server | undefined;
  try {
    service = await AnalysisService.create(app);
    http = createServer(await createHttpApp(service));
    const origin = await listen(http);
    const call = async (path: string, method = "GET", body?: unknown) => {
      const res = await fetch(origin + path, { method, headers: { "content-type": "application/json", authorization: "Bearer test-token" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() as any };
    };
    const config = { name: "Swap", api: "openai-completions", baseUrl, models: [{ id: "alpha" }, { id: "beta" }], apiKey: "swap-secret" };
    assert.equal((await call("/v1/model/providers/gw", "PUT", config)).status, 200);
    assert.equal((await call("/v1/model/select", "POST", { provider: "gw", modelId: "alpha", thinkingLevel: "high" })).status, 200);
    // Dropping the default without naming a replacement is still refused.
    const orphan = await call("/v1/model/providers/gw", "PUT", { ...config, models: [{ id: "beta" }] });
    assert.equal(orphan.status, 400);
    assert.match(orphan.body.error.message, /alpha.*当前默认模型/);
    // Naming the replacement in the same save switches the default and keeps the runtime working.
    const swapped = await call("/v1/model/providers/gw", "PUT", { ...config, models: [{ id: "beta" }], selectModel: "beta" });
    assert.equal(swapped.status, 200, JSON.stringify(swapped.body));
    assert.equal(service.modelView().provider, "gw");
    assert.equal(service.modelView().model_id, "beta");
    assert.equal(service.modelView().thinking_level, "high", "the switched model keeps the console thinking level");
    assert.equal((await call("/v1/model/providers")).body.providers[0].models.length, 1);
    // A replacement that is not in the saved list matches nothing, so the guard still holds.
    const absent = await call("/v1/model/providers/gw", "PUT", { ...config, models: [{ id: "gamma" }], selectModel: "beta" });
    assert.equal(absent.status, 400);
    assert.equal(service.modelView().model_id, "beta");
    // Selecting a saved draft must also work when the old default remains in its list.
    const kept = await call("/v1/model/providers/gw", "PUT", { ...config, selectModel: "alpha", selectThinkingLevel: "low" });
    assert.equal(kept.status, 200);
    assert.equal(service.modelView().model_id, "alpha");
    assert.equal(service.modelView().thinking_level, "low");
    // A new channel can be saved and activated together; an ordinary save never activates it.
    assert.equal((await call("/v1/model/providers/other", "PUT", { ...config, name: "Other" })).status, 200);
    assert.equal(service.modelView().provider, "gw");
    const fresh = await call("/v1/model/providers/other", "PUT", { ...config, name: "Other", selectModel: "beta" });
    assert.equal(fresh.status, 200);
    assert.equal(service.modelView().provider, "other");
    assert.equal(service.modelView().thinking_level, "low");
    // Validation fails before any configuration, default or credentials are changed.
    const before = await readFile(join(app.dataDir, "model-providers.json"), "utf8");
    const invalid = await call("/v1/model/providers/other", "PUT", { ...config, models: [{ id: "gamma", contextWindow: 1024, maxTokens: 2048 }], selectModel: "gamma" });
    assert.equal(invalid.status, 400);
    assert.equal(await readFile(join(app.dataDir, "model-providers.json"), "utf8"), before);
    // Disk failure during default persistence rolls the channel and its credentials back.
    const settingsPath = join(app.dataDir, "model-settings.json");
    await mkdir(settingsPath + ".tmp");
    const failed = await call("/v1/model/providers/other", "PUT", { ...config, models: [{ id: "gamma" }], apiKey: "new-secret", selectModel: "gamma" });
    assert.equal(failed.status, 500);
    assert.equal(service.modelView().model_id, "beta");
    assert.equal(await readFile(join(app.dataDir, "model-providers.json"), "utf8"), before);
    await rm(settingsPath + ".tmp", { recursive: true });
    // Both the old default and its credential survive a fresh service runtime.
    await service.shutdown();
    service = await AnalysisService.create({ ...app, model: { provider: "openai", modelId: "gpt-5.2", thinkingLevel: "off" } });
    assert.equal(service.modelView().provider, "other");
    assert.equal(service.modelView().model_id, "beta");
    assert.equal(service.modelView().thinking_level, "low");
    assert.equal((await service.testModel()).ok, true);
    assert.equal(auths.at(-1), "Bearer swap-secret");
    // Failure to persist the catalogue also restores the old credential.
    const cataloguePath = join(app.dataDir, "model-providers.json");
    await rename(cataloguePath, cataloguePath + ".backup");
    await mkdir(cataloguePath);
    try {
      await assert.rejects(service.saveProvider("other", ProviderWrite.parse({ ...config, apiKey: "wrong-key" }), { modelId: "alpha" }));
      assert.equal(service.modelView().model_id, "beta");
      assert.equal((await service.testModel()).ok, true);
      assert.equal(auths.at(-1), "Bearer swap-secret");
    } finally {
      await rm(cataloguePath, { recursive: true });
      await rename(cataloguePath + ".backup", cataloguePath);
    }
    // A malformed selection cannot hide unrelated unknown fields in a strict channel body.
    assert.equal((await call("/v1/model/providers/gw", "PUT", { ...config, selectModel: 42 })).status, 400);
    assert.equal((await call("/v1/model/providers/gw", "PUT", { ...config, selectModel: "alpha", typo: true })).status, 400);
  } finally { await close(http); await close(upstream); await service?.shutdown(); await cleanup(app); }
});

test("provider validation rejects unsafe or ambiguous configurations and refuses corrupt stores", async () => {
  const app = await testConfig();
  try {
    const valid = { name: "a", api: "openai-completions", baseUrl: "https://example.com/v1", models: [{ id: "a" }] };
    for (const patch of [{ baseUrl: "file:///etc/passwd" }, { baseUrl: "https://user:secret@example.com" }, { models: [{ id: "a", contextWindow: 1024, maxTokens: 2048 }] }, { models: [{ id: "a" }, { id: "a" }] }, { apiKey: "${KEY}" }, { headers: { Authorization: "!read-secret" } }]) {
      assert.equal(ProviderWrite.safeParse({ ...valid, ...patch }).success, false, JSON.stringify(patch));
    }
    const path = join(app.dataDir, "model-providers.json");
    await writeFile(path, "{broken");
    const store = new ProviderStore(path);
    assert.equal(store.status, "invalid");
    assert.throws(() => store.save({}), /unreadable/);
    assert.equal(await readFile(path, "utf8"), "{broken");
  } finally { await cleanup(app); }
});
