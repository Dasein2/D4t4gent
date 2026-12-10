import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext, Script } from "node:vm";
import { it } from "node:test";
import { createServer } from "node:http";
import { createHttpApp } from "../src/api/http.js";
import { AnalysisService } from "../src/agent/service.js";
import { testConfig, cleanup } from "./support.js";

it("all eagerly imported console modules are served over HTTP, including progress and evidence", async () => {
  const app = await testConfig();
  const service = await AnalysisService.create(app);
  const server = createServer(await createHttpApp(service));
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const page = await fetch(base).then(res => res.text());
    const urls = [...page.matchAll(/^import[^\n]+from "(\/[^"\n]+)";/gm)].map(match => match[1]!);
    assert.ok(urls.includes("/task-progress.js"));
    assert.ok(urls.includes("/answer-evidence.js"));
    const workbench = await fetch(base + "/workbench.js").then(res => res.text());
    // Three top-level rails stay: catalog, evidence, knowledge; the knowledge library keeps its panes.
    assert.match(workbench, /\["catalog", "目录"\][\s\S]*\["evidence", "证据"\][\s\S]*\["business", "知识"\]/);
    assert.match(workbench, /业务资料[\s\S]*术语库[\s\S]*SQL 库/);
    for (const url of [...urls, "/glossary.js", "/sql-library.js", "/library-ui.js"]) {
      const response = await fetch(base + url);
      assert.equal(response.status, 200, url);
      assert.match(response.headers.get("content-type")!, /javascript/, url);
      assert.ok((await response.text()).length > 0);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await service.shutdown(); await cleanup(app);
  }
});

it("library requests become stale after a session switch or reconnect", async () => {
  const source = await readFile(new URL("../web/library-ui.js", import.meta.url), "utf8");
  const context = createContext({ state: { sessionReady: true, sessionId: "sess_first", session: { created_at: "one" } } });
  runInContext(source.replaceAll("export function", "function"), context);
  runInContext('const view = libraryScope(state, "glossary"); view.changed(); const first = view.capture()', context);
  assert.equal(runInContext("first.isCurrent()", context), true);
  runInContext('state.sessionId = "sess_next"; view.changed(); state.sessionId = "sess_first"; view.changed()', context);
  assert.equal(runInContext("first.isCurrent()", context), false, "switching back does not revive an in-flight response");
  runInContext('const reconnected = view.capture(); state.session.created_at = "two"; view.changed()', context);
  assert.equal(runInContext("reconnected.isCurrent()", context), false);
});

it("the command palette exposes model configuration only to administrators and legacy operators", async () => {
  const source = await readFile(new URL("../web/workbench.js", import.meta.url), "utf8");
  const start = source.indexOf('  const command = el("dialog", "command-dialog");');
  const end = source.indexOf('  document.querySelector("#btnTheme")', start);
  assert.ok(start >= 0 && end > start);
  const elements = new Map<string, any>();
  const keyboardHandlers: Array<(event: any) => void> = [];
  let modelOpens = 0;
  function element(tag: string, className = "", textContent = "") {
    const node: any = {
      tag, className, textContent, value: "", open: false, children: [],
      setAttribute() {},
      append(...children: any[]) { this.children.push(...children); },
      replaceChildren() { this.children = []; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      focus() {},
      click() { this.onclick?.(); },
      addEventListener(name: string, handler: () => void) { this["on" + name] = handler; },
      querySelector() { return this.children[0]; },
    };
    if (className) elements.set(className, node);
    return node;
  }
  const trigger = element("button");
  const state: { account: { username: string; role: string } | null; sessions: unknown[] } = {
    account: { username: "bob", role: "user" }, sessions: [],
  };
  const context = createContext({
    state, results: [], el: element,
    document: {
      body: { append() {} },
      querySelector: (selector: string) => selector === "#btnCommands" ? trigger : { click: () => { modelOpens++; } },
      addEventListener: (name: string, handler: (event: any) => void) => {
        if (name === "keydown") keyboardHandlers.push(handler);
      },
    },
  });
  runInContext(source.slice(start, end), context);
  const labels = () => elements.get("command-list").children.map((item: any) => item.textContent) as string[];
  trigger.click();
  assert.deepEqual(labels(), ["聚焦提问", "打开图表工作台", "刷新数据目录"]);
  let prevented = false;
  elements.get("command-dialog").close();
  keyboardHandlers[0]!({ ctrlKey: true, key: "k", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(labels().includes("模型配置"), false);
  state.account = { username: "admin", role: "admin" };
  trigger.click();
  elements.get("command-list").children.find((item: any) => item.textContent === "模型配置").click();
  assert.equal(modelOpens, 1);
  state.account = { username: "bob", role: "user" };
  trigger.click();
  assert.equal(labels().includes("模型配置"), false);
  state.account = null;
  trigger.click();
  assert.equal(labels().includes("模型配置"), true);
});

it("catalog qualifies names using the engine delimiter and escapes embedded delimiters", async () => {
  const source = await readFile(new URL("../web/catalog.js", import.meta.url), "utf8");
  const context = createContext();
  runInContext(source.replaceAll("export function", "function"), context);
  assert.equal(runInContext(`qualifiedTableName("postgres", "Sales Data", 'a"b')`, context), '"Sales Data"."a""b"');
  assert.equal(runInContext('qualifiedTableName("doris", "Sales Data", "a`b")', context), "`Sales Data`.`a``b`");
});

it("uploaded Markdown file names become document names within the library limit", async () => {
  const source = await readFile(new URL("../web/business-context.js", import.meta.url), "utf8");
  const context = createContext();
  runInContext(source.replaceAll("export function", "function"), context);
  assert.equal(runInContext('documentName("GMV 口径.md")', context), "GMV 口径");
  assert.equal(runInContext('documentName("C:\\\\docs\\\\events.MARKDOWN")', context), "events");
  assert.equal(runInContext('documentName("notes.txt")', context), "notes");
  assert.equal(runInContext('documentName(".md")', context), ".md");
  assert.equal(runInContext('documentName("x".repeat(300) + ".md").length', context), 100);
});

it("console and workbench modules parse, and chart downloads retain live authentication state", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  new Script(script.replace(/^import[^\n]*;\s*$/gm, ""));
  for (const file of ["charts.js", "explore.js", "workbench.js", "business-context.js", "catalog.js", "assets.js", "task-activity.js", "task-tools.js", "task-progress.js", "answer-evidence.js", "glossary.js", "sql-library.js", "library-ui.js"]) {
    const source = await readFile(new URL("../web/" + file, import.meta.url), "utf8");
    new Script(source.replace(/^import[^\n]*;\s*$/gm, "").replace(/export (?=(?:async )?function)/g, ""));
  }
  const charts = await readFile(new URL("../web/charts.js", import.meta.url), "utf8");
  const state = { token: "first-token" };
  const requests: Array<{ path: string; token?: string }> = [];
  const downloads: string[] = [];
  let revoked = 0;
  const context = createContext({
    document: {
      createElement: () => ({
        href: "",
        download: "",
        click() {
          downloads.push(this.download);
        },
        remove() {},
      }),
      body: { appendChild() {} },
    },
    URL: {
      createObjectURL: () => "blob:fixture",
      revokeObjectURL: () => {
        revoked++;
      },
    },
    setTimeout: (callback: () => void) => callback(),
    fetch: async (path: string, options: any) => {
      requests.push({ path, token: options.headers.authorization });
      return {
        ok: true,
        headers: { get: () => "attachment; filename*=UTF-8''%E8%AF%81%E6%8D%AE.csv" },
        blob: async () => ({}),
      };
    },
    state,
  });
  runInContext(charts.replaceAll("export function", "function") + "\nvar chartUi = createCharts({ state });", context);
  await runInContext('chartUi.downloadFile("/v1/results/res_fixture/data.csv", "fallback.csv")', context);
  state.token = "rotated-token";
  await runInContext('chartUi.downloadFile("/v1/artifacts/art_fixture/data.csv", "fallback.csv")', context);
  assert.deepEqual(
    requests.map((r) => r.token),
    ["Bearer first-token", "Bearer rotated-token"],
  );
  assert.deepEqual(downloads, ["证据.csv", "证据.csv"]);
  assert.equal(revoked, 2);
});

it("the right rail groups evidence behind one tab, with results, figures and execution as panes", async () => {
  const workbench = await readFile(new URL("../web/workbench.js", import.meta.url), "utf8");
  assert.match(workbench, /\["catalog", "目录"\],\s*\["evidence", "证据"\],\s*\["business", "知识"\]/);
  assert.match(workbench, /\["results", "结果"\], \["charts", "图表"\], \["session", "执行"\]/);
  // Diagrams only load when the figures pane is actually on screen.
  assert.match(workbench, /activeEvidence !== "charts"/);
  // Narrow desktops start folded, but a stored choice wins.
  assert.match(workbench, /const narrowDesktop = matchMedia\("\(width < 1280px\)"\)/);
  assert.match(workbench, /storedCollapsed === null \? narrowDesktop\.matches/);
});

it("chart exports collapse into one menu instead of competing with the evidence actions", async () => {
  const charts = await readFile(new URL("../web/charts.js", import.meta.url), "utf8");
  assert.match(charts, /exportMenu\.append\(csv\)/);
  assert.match(charts, /exportMenu\.append\(svg, png\)/);
  assert.match(charts, /textContent = "导出 ▾"/);
  assert.doesNotMatch(charts, /tools\.appendChild\(svg\)/);
  assert.match(charts, /exportWrap\.addEventListener\("keydown"[\s\S]*?event\.key !== "Escape"[\s\S]*?event\.preventDefault\(\)[\s\S]*?closeExport\(true\)/);
});
