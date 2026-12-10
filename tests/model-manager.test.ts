import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { test } from "node:test";

const source = (await readFile(new URL("../web/model-manager.js", import.meta.url), "utf8")).replace("export function", "function");

// Simulate the DOM boundary only: run the real delegated handlers and payload construction.
async function manager(activeProvider = "gw", piAvailable = false) {
  const nodes = new Map<string, any>();
  const rows: any[] = [], discoveredChecks: any[] = [], calls: any[] = [];
  const handlers: Record<string, (event: any) => any> = {};
  const node = (id: string): any => {
    if (!nodes.has(id)) nodes.set(id, { id, value: "", innerHTML: "", textContent: "", checked: false,
      disabled: false, hidden: false, dataset: {}, closest: () => null });
    return nodes.get(id);
  };
  const inputs = () => rows.map((r) => r.fields.id);
  const root: any = {
    innerHTML: "", addEventListener: (name: string, action: any) => { handlers[name] = action; },
    querySelector: (selector: string) => node(selector.slice(1)),
    querySelectorAll: (selector: string) => selector === ".mm-model" ? rows : selector === '[data-field="id"]' ? inputs() : [],
  };
  let catalog: any = { providers: [{ id: "gw", name: "Gateway", api: "openai-completions", baseUrl: "https://example.test/v1",
    models: [{ id: "alpha" }], authMode: "key" }], active: { provider: activeProvider, modelId: "alpha", thinkingLevel: "high" },
    editable: true, pi_available: piAvailable, storage: { protection: "aes-256-gcm" }, api_options: [], thinking_levels: ["off", "high"] };
  node("mmDiscovered").querySelectorAll = () => discoveredChecks.filter((n) => n.checked);
  node("mmModels").insertAdjacentHTML = (_where: string, html: string) => {
    const fields: Record<string, any> = {};
    for (const name of ["id", "name", "contextWindow", "maxTokens", "reasoning", "image", "compat", "thinkingLevelMap"]) {
      const tag = html.match(new RegExp('<(?:input|textarea)[^>]*data-field="' + name + '"[^>]*>'))?.[0] || "";
      const value = tag.match(/value="([^"]*)"/)?.[1] ?? "";
      fields[name] = { value, checked: /\schecked(?:\s|\/?>)/.test(tag) };
    }
    const row = { fields, querySelector: (s: string) => fields[s.match(/data-field="([^"]*)"/)![1]!],
      remove: () => { rows.splice(rows.indexOf(row), 1); } };
    rows.push(row);
  };
  const context = createContext({
    document: { getElementById: () => root }, window: { confirm: () => true },
    api: async (path: string, options?: any) => {
      calls.push({ path, ...options });
      if (path === "/v1/model/channels") return { channels: [{ id: "local", name: "Local", source: "pi-models" }] };
      if (path.endsWith("/discover")) return { models: [{ id: "beta" }, { id: "vision", name: "Vision", contextWindow: 8192, maxTokens: 2048, reasoning: true, input: ["text", "image"] }] };
      if (options?.method === "PUT") {
        const { selectModel, selectThinkingLevel, ...body } = options.body;
        catalog = { ...catalog, providers: [{ ...body, id: "gw" }],
          active: selectModel ? { provider: "gw", modelId: selectModel, thinkingLevel: selectThinkingLevel } : catalog.active };
      }
      return catalog;
    },
  });
  runInContext(source + '\nthis.manager = initModelManager({ api, enhanceSelect: () => {}, onChange: async () => {} });', context);
  await (context as any).manager.refresh();
  for (const [id, value] of Object.entries({ mmId: "gw", mmName: "Gateway", mmApi: "openai-completions", mmUrl: "https://example.test/v1", mmTarget: "beta", mmThinking: "high" })) node(id).value = value;
  const click = (id: string) => handlers.click!({ target: { closest: () => ({ id, dataset: {}, hasAttribute: () => false }) } });
  const addRow = (id: string, name = "", touched = false) => {
    node("mmModels").insertAdjacentHTML("beforeend", `<input data-field="id" value="${id}" /><input data-field="name" value="${name}" /><input data-field="contextWindow" value="128000" /><input data-field="maxTokens" value="16384" />`);
    if (touched) handlers.input!({ target: { id: "", closest: (s: string) => s === ".mm-model" ? rows.at(-1) : s === "#mmFields" ? node("mmFields") : null, matches: () => false } });
    return rows.at(-1);
  };
  return { node, rows, calls, click, addRow, discoveredChecks };
}

test("Pi migration is shown and queried only when a Pi model configuration is available", async () => {
  const deployed = await manager();
  assert.equal(deployed.node("mmPiMigration").hidden, true);
  assert.equal(deployed.calls.some((call) => call.path === "/v1/model/channels"), false);

  const local = await manager("gw", true);
  assert.equal(local.node("mmPiMigration").hidden, false);
  assert.match(local.node("mmPi").innerHTML, /data-import-pi="local"/);
});

test("selected discovered models fill the form and replace untouched blank placeholders", async () => {
  const m = await manager("other");
  m.addRow("");
  await m.click("mmDiscover");
  m.discoveredChecks.push({ value: "beta", checked: true }, { value: "vision", checked: true });
  await m.click("mmAddDiscovered");
  assert.deepEqual(m.rows.map((r) => r.fields.id.value), ["beta", "vision"]);
  assert.equal(m.rows[0].fields.name.value, "beta", "missing names default to the model ID");
  assert.equal(m.rows[1].fields.name.value, "Vision");
  assert.equal(m.rows[1].fields.contextWindow.value, "8192");
  assert.equal(m.rows[1].fields.maxTokens.value, "2048");
  assert.equal(m.rows[1].fields.reasoning.checked, true);
  assert.equal(m.rows[1].fields.image.checked, true);
  await m.click("mmSave");
  const saved = m.calls.find((c) => c.method === "PUT");
  assert.ok(saved, "the import can be saved immediately");
  assert.deepEqual(Array.from(saved.body.models, (r: any) => r.id), ["beta", "vision"]);
  assert.equal(saved.body.selectModel, undefined, "saving additions never changes the default");
});

test("save confirms and submits a replacement default together with the channel", async () => {
  const m = await manager();
  m.addRow("beta");
  await m.click("mmSave");
  const saved = m.calls.find((c) => c.method === "PUT");
  assert.equal(saved.body.selectModel, "beta");
  assert.equal(saved.body.selectThinkingLevel, "high");
});

test("activate saves dirty drafts even when the old default remains in their list", async () => {
  const m = await manager();
  m.addRow("alpha"); m.addRow("beta", "Beta", true);
  await m.click("mmActivate");
  const saved = m.calls.find((c) => c.method === "PUT");
  assert.equal(saved.body.selectModel, "beta");
  assert.equal(saved.body.models.length, 2);
});

test("empty initial placeholders are skipped but incomplete edited models are preserved", async () => {
  const m = await manager("other");
  m.addRow(""); m.addRow("beta");
  await m.click("mmSave");
  assert.equal(m.calls.find((c) => c.method === "PUT").body.models.length, 1);
  const incomplete = await manager("other");
  incomplete.addRow("", "My unfinished draft", true); incomplete.addRow("beta");
  await incomplete.click("mmSave");
  assert.equal(incomplete.calls.some((c) => c.method === "PUT"), false);
  assert.match(incomplete.node("mmStatus").textContent, /已编辑的模型未填写 ID/);
});

test("duplicate IDs are rejected locally with a readable message", async () => {
  const m = await manager("other");
  m.addRow("beta"); m.addRow("beta");
  await m.click("mmSave");
  assert.equal(m.calls.some((c) => c.method === "PUT"), false);
  assert.match(m.node("mmStatus").textContent, /不能重复/);
});

test("thinking map renders default / disabled / custom controls per level over a hidden JSON source", async () => {
  const m = await manager();
  const html = String(m.node("mmEditor").innerHTML);
  for (const level of ["off", "high"]) assert.match(html, new RegExp('data-level="' + level + '" data-mode="default"'));
  assert.match(html, /data-tl-mode="off"[^>]*>已禁用/);
  assert.match(html, /<textarea data-field="thinkingLevelMap" hidden>/);
});
