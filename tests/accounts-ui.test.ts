import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script, createContext, runInContext } from "node:vm";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

const html = await readFile(new URL("../web/accounts.html", import.meta.url), "utf8");
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(match => match[1]).find(source => source?.includes('const API_BASE = "/v1/auth"'));
assert.ok(script);

function sourceBetween(start: string, end: string) {
  const begin = script!.indexOf(start);
  const finish = script!.indexOf(end, begin);
  assert.ok(begin >= 0 && finish > begin);
  return script!.slice(begin, finish);
}

test("account management calls the action 修改密码 and explains that the existing data stays", () => {
  new Script(script!);
  assert.match(html, /<h2 id="resetHeading">修改密码<\/h2>/);
  assert.match(script!, /reset\.append\(icon\("key"\), text\("修改密码"\)\)/);
  assert.match(html, />确认修改<\/button>/);
  assert.doesNotMatch(html, /重置密码|确认重置|密码已重置/);
  assert.match(html, /现有密码只存为不可逆哈希，无法查看/);
  assert.match(html, /分析历史和连接配置不受影响/);
  // Only new input is unmasked. No endpoint or extra recoverable credential store is introduced.
  assert.match(script!, /\/reset-password`, \{ method: "POST", body: JSON\.stringify\(\{ password \}\)/);
  assert.doesNotMatch(script!, /reveal-password|current-password|localStorage\.setItem/);
});

test("admin documents load without a workbench session and ignore a previous asset's response", async () => {
  class Element {
    children: Element[] = [];
    textContent = "";
    className = "";
    get firstChild() { return this.children[0]; }
    append(...nodes: Element[]) { this.children.push(...nodes); }
    replaceChildren(...nodes: Element[]) { this.children = nodes; }
    setAttribute() {}
    addEventListener() {}
    close() {}
  }
  const document = { body: new Element(), createElement: () => new Element() };
  const panel = new Element(), trigger = new Element();
  const source = await readFile(new URL("../web/business-context.js", import.meta.url), "utf8");
  const init = runInContext(source.replaceAll("export function", "function") + "\ninitBusinessContext", createContext({ document }));
  let route = "/assets/first/contexts";
  const first = Promise.withResolvers<unknown>(), second = Promise.withResolvers<unknown>();
  const library = init({ panel, trigger, adminRoute: () => route, api: (path: string) =>
    path === "/assets/first/contexts" ? first.promise : second.promise });
  assert.equal(trigger.textContent, "设置资产默认文档");
  route = "/assets/second/contexts";
  library.sessionChanged();
  const response = (name: string) => ({ files: [{ id: "doc", name, estimatedTokens: 10 }], default_ids: [],
    limits: { documentTokens: 100, documentChars: 400, selectionTokens: 200 } });
  second.resolve(response("第二个资产的文档"));
  await nextTurn();
  first.resolve(response("第一个资产的文档"));
  await nextTurn();
  const names = panel.children.flatMap(list => list.children.filter(row => row.className === "bc-row")
    .map(row => row.firstChild?.firstChild?.textContent));
  assert.deepEqual(names, ["第二个资产的文档"]);
  assert.equal(document.body.children.length, 2, "the picker and editor are reused after switching assets");
});

test("the new-password eye toggles input visibility, and closing the dialog clears and remasks it", () => {
  const attributes: Record<string, string> = {};
  const useAttributes: Record<string, string> = {};
  const input = { type: "password", value: "test-new-password" };
  const button = {
    title: "显示密码",
    setAttribute: (name: string, value: string) => { attributes[name] = value; },
    querySelector: () => ({ setAttribute: (name: string, value: string) => { useAttributes[name] = value; } }),
  };
  const nodes: Record<string, any> = {
    resetPassword: input,
    toggleResetPassword: button,
    resetForm: { reset: () => { input.value = ""; } },
  };
  const context = createContext({
    $: (id: string) => nodes[id],
    updatePasswordMeter: () => {},
    setStatus: () => {},
  });
  runInContext("let pendingUsername = 'review-user';\n" +
    sourceBetween("    function setPasswordVisible(", "    function openModal(") +
    sourceBetween("    function resetModalState(", "    function openResetModal("), context);
  runInContext('togglePassword("resetPassword", "toggleResetPassword")', context);
  assert.equal(input.type, "text");
  assert.equal(input.value, "test-new-password");
  assert.equal(attributes["aria-label"], "隐藏密码");
  assert.equal(useAttributes.href, "#i-eye-off");
  runInContext('resetModalState("resetModal")', context);
  assert.equal(input.value, "");
  assert.equal(input.type, "password");
  assert.equal(attributes["aria-label"], "显示密码");
  assert.equal(useAttributes.href, "#i-eye");
  assert.equal(runInContext("pendingUsername", context), "");
  assert.match(html, /<dialog class="modal" id="resetModal"/);
  assert.match(html, /id="resetPassword" type="password" autofocus/);
  assert.match(html, /data-close-modal="deleteModal" autofocus>取消/);
});

test("the account directory leads the page; creating an account opens on demand", () => {
  // Search and browsing are the daily task, so the form no longer splits attention by default.
  assert.match(html, /\.create-panel \{ display: none; \}/);
  assert.match(html, /\.workspace\[data-creating\] \.create-panel \{ display: block; \}/);
  assert.match(html, /\.workspace\[data-creating\] \{ grid-template-columns: minmax\(300px, 350px\) minmax\(0, 1fr\); \}/);
  assert.match(html, /id="accountSearch"/);
  assert.match(html, /id="toggleCreatePanel"[^>]*aria-expanded="false"/);
  const styles = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
  assert.doesNotMatch(styles, /[^{}]*#(?:toggle|cancel)CreatePanel[^{}]*\{[^{}]*display:\s*none\b/);
});

test("the narrow account workspace keeps one column when the create form is visible", () => {
  assert.match(html, /@media \(max-width: 900px\) \{\s*\.workspace, \.workspace\[data-creating\] \{\s*grid-template-columns: minmax\(0, 1fr\)/);
});
