import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script, createContext, runInContext } from "node:vm";
import { test } from "node:test";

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

test("the new-password eye toggles input visibility, and closing the dialog clears and remasks it", () => {
  const attributes: Record<string, string> = {};
  const useAttributes: Record<string, string> = {};
  const input = { type: "password", value: "test-new-password" };
  const button = {
    title: "显示密码",
    setAttribute: (name: string, value: string) => { attributes[name] = value; },
    querySelector: () => ({ setAttribute: (name: string, value: string) => { useAttributes[name] = value; } }),
  };
  const removed: string[] = [];
  const nodes: Record<string, any> = {
    resetPassword: input,
    toggleResetPassword: button,
    resetForm: { reset: () => { input.value = ""; } },
    resetModal: { hidden: false },
    deleteModal: { hidden: true },
  };
  const context = createContext({
    $: (id: string) => nodes[id],
    document: { body: { classList: { remove: (name: string) => removed.push(name) } } },
    updatePasswordMeter: () => {},
    setStatus: () => {},
  });
  runInContext("let pendingUsername = 'review-user';\n" +
    sourceBetween("    function setPasswordVisible(", "    function openModal(") +
    sourceBetween("    function closeModal(", "    function openResetModal("), context);
  runInContext('togglePassword("resetPassword", "toggleResetPassword")', context);
  assert.equal(input.type, "text");
  assert.equal(input.value, "test-new-password");
  assert.equal(attributes["aria-label"], "隐藏密码");
  assert.equal(useAttributes.href, "#i-eye-off");
  runInContext('closeModal("resetModal")', context);
  assert.equal(input.value, "");
  assert.equal(input.type, "password");
  assert.equal(attributes["aria-label"], "显示密码");
  assert.equal(useAttributes.href, "#i-eye");
  assert.equal(nodes.resetModal.hidden, true);
  assert.equal(runInContext("pendingUsername", context), "");
  assert.deepEqual(removed, ["modal-open"]);
});
