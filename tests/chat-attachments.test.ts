import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { attachmentError, encodeAttachments } from "../web/chat-attachments.js";

const read = (name: string) => readFile(new URL("../web/" + name, import.meta.url), "utf8");
const [moduleSource, composerSource, html] = await Promise.all([read("chat-attachments.js"), read("chat-composer.js"), read("index.html")]);
const csv = new File(["城市,金额\n上海,123.40\n"], "订单.csv");
const image = new File([new Uint8Array([0, 255, 1])], "截图.PNG");
const MiB = 1024 * 1024;

test("attachment envelope validates names, sizes, count and carries exact base64 bytes", async () => {
  assert.deepEqual(await encodeAttachments([csv, image]), [
    { name: csv.name, data: Buffer.from(await csv.arrayBuffer()).toString("base64") },
    { name: image.name, data: "AP8B" },
  ]);
  for (const name of ["file.exe", "x.svg", "../x.csv", "a\\b.jpg", "x\u202e.csv", ".png", "x".repeat(146) + ".xlsx"]) {
    assert.ok(attachmentError([{ name, size: 1 }]), name);
  }
  for (const name of ["a.JPG", "a.jpeg", "a.WeBp", "a.XLSX"]) assert.equal(attachmentError([{ name, size: 1 }]), undefined);
  const sized = (size: number) => ({ name: "x.csv", size });
  assert.match(attachmentError([sized(0)]), /空文件/);
  assert.match(attachmentError([sized(5 * MiB + 1)]), /5 MB/);
  assert.match(attachmentError([sized(5 * MiB), sized(3 * MiB + 1)]), /8 MB/);
  assert.equal(attachmentError([sized(5 * MiB), sized(3 * MiB)]), undefined);
  await assert.rejects(encodeAttachments(Array(5).fill(csv)), /4 个/);
  await assert.rejects(encodeAttachments([{ ...sized(5), arrayBuffer: async () => new ArrayBuffer(2) }]), /已修改/);
});

function harness() {
  const nodes = new Map<string, any>();
  const urls = new Set<string>();
  let seq = 0;
  const node = (): any => ({
    value: "", dataset: {}, style: {}, scrollHeight: 32, children: [], listeners: {}, classList: { toggle() {}, remove() {}, add() {} },
    append(...items: unknown[]) { this.children.push(...items); },
    before(item: any) { this.previous = item; },
    replaceChildren() { this.children = []; },
    addEventListener(name: string, handler: unknown) { this.listeners[name] = handler; },
    focus() {}, setAttribute() {}, querySelectorAll() { return []; },
    showModal() { this.open = true; }, close() { this.open = false; this.onclose?.(); },
    removeAttribute(key: string) { delete this[key]; },
  });
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  };
  const state: any = { sessionId: "s1", sessionReady: true, account: { username: "a" }, session: { image_input: false } };
  const vm = createContext({
    state, $: get, context: { update() {}, request() {}, restore() { return true; } },
    document: { getElementById: get, createElement: node, addEventListener() {} },
    URL: { createObjectURL() { const url = "blob:" + ++seq; urls.add(url); return url; }, revokeObjectURL(url: string) { urls.delete(url); } },
    btoa,
  });
  runInContext((moduleSource + "\n" + composerSource).replace(/export (?=(?:async )?function)/g, ""), vm);
  const { attachments, composer } = runInContext(
    "const attachments = initAttachments({state, onChange: () => composer.update()});" +
    "const composer = initChatComposer({state, attachments, context}); composer.sessionChanged(); ({ attachments, composer })", vm);
  const open = (id: string) => { state.sessionId = id; state.sessionReady = Boolean(id); composer.sessionChanged(); };
  return { state, vm, node, get, open, urls, attachments, composer };
}

test("picker, paste and drop share validation, image capability checks, preview and URL cleanup", () => {
  const { get, urls, attachments, state, composer, node } = harness();
  const goal = get("goal"), picker = get("attachmentInput"), tray = get("attachmentTray");
  picker.files = [csv]; picker.onchange();
  assert.equal(get("btnSend").disabled, true); // a question is still required
  goal.value = "分析文件"; composer.update();
  assert.equal(get("btnSend").disabled, false);
  let prevented = 0;
  const preventDefault = () => { prevented++; };
  goal.listeners.paste({ clipboardData: { files: [] }, preventDefault });
  goal.listeners.paste({ clipboardData: { files: [image] }, preventDefault });
  assert.equal(prevented, 1);
  assert.equal(get("btnSend").disabled, true);
  assert.match(get("attachmentNote").textContent, /切换模型/);
  state.session.image_input = true; composer.update();
  assert.equal(get("btnSend").disabled, false);
  tray.children[1].children[0].onclick();
  assert.ok(get("attachmentPreview").open && urls.has(get("attachmentPhoto").src));
  get("closeAttachment").onclick();
  assert.equal(get("attachmentPhoto").src, undefined);
  tray.children[1].children.at(-1).onclick();
  assert.equal(urls.size, 0);
  get("chat").listeners.drop({ dataTransfer: { files: [new File(["x"], "x.exe")] }, preventDefault });
  assert.match(get("attachmentNote").textContent, /仅支持/);
  assert.equal(attachments.files.length, 1);
  get("chat").listeners.drop({ dataTransfer: { files: [image] }, preventDefault });
  assert.equal(attachments.files.length, 2);
  const message = node();
  attachments.showSent(message, [{ name: "<图>.png", kind: "image", size: 14 }]);
  assert.equal(message.previous.children[0].children[0].textContent, "<图>.png");
  assert.equal(urls.size, 1); // history only contains metadata
  state.pendingQuestion = state.clarificationInput = "q"; state.taskId = "t"; composer.update();
  assert.ok(tray.hidden && get("btnAttach").hidden);
  goal.listeners.paste({ clipboardData: { files: [csv] }, preventDefault });
  assert.equal(attachments.files.length, 2);
});

test("local files survive late failures within one session and are dropped on account switch", () => {
  const { state, get, urls, open, attachments, composer } = harness();
  open("");
  attachments.replace([image]); get("goal").value = "读图";
  open("s1");
  assert.equal(attachments.files[0], image);
  const fail = composer.sent({});
  assert.equal(urls.size, 0);
  open("s2"); attachments.replace([csv]); fail(true);
  assert.equal(attachments.files[0], csv);
  open("s1");
  assert.equal(attachments.files[0], image);
  assert.equal(get("goal").value, "读图");
  const later = composer.sent({});
  attachments.replace([csv, csv, csv, csv]); later(true);
  assert.equal(get("appendSubmission").hidden, false);
  get("appendSubmission").onclick();
  assert.match(get("submissionMessage").textContent, /4 个/);
  assert.equal(attachments.files.length, 4);
  attachments.replace([csv]); get("appendSubmission").onclick();
  assert.equal(attachments.files[1], image);
  const old = composer.sent({});
  composer.discardDraft("s2");
  open("s2");
  assert.equal(attachments.files.length, 0);
  attachments.replace([csv]);
  state.account.username = "b"; open("s1"); old();
  open("s2");
  assert.equal(attachments.files.length, 0);
  assert.equal(urls.size, 0);
});

test("submission uses a single upload request with context, retains failed files and preserves the text endpoint", async () => {
  const { get, vm, attachments, composer, node } = harness();
  const requests: any[] = [];
  const wrap = node();
  Object.assign(vm, {
    pendingSessionId: null, submittingTask: false,
    composerContext: { request: () => ({ reply_to: "previous" }), take: () => ({}) },
    addMessage() { return { ...node(), closest: () => wrap }; },
    ensureAssistant() { vm.state.assistantEl = node(); vm.state.activity = { root: node() }; },
    latestTurn: { start() {}, finish() {} }, statusNote() {},
    async api(path: string, request: any) { requests.push({ path, ...request }); throw Object.assign(new Error("bad"), { status: 400 }); },
  });
  runInContext(html.slice(html.indexOf("async function sendAnalysis("), html.indexOf("function streamTask(")), vm);
  get("goal").value = "问题";
  attachments.replace([csv]); composer.update();
  await vm.sendAnalysis("问题");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/v1/sessions/s1/tasks/attachments");
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].body.context.reply_to, "previous");
  assert.equal(requests[0].body.attachments[0].data, Buffer.from(await csv.arrayBuffer()).toString("base64"));
  assert.equal(get("goal").value, "问题");
  assert.equal(attachments.files[0], csv);
  attachments.replace([]); composer.update();
  await vm.sendAnalysis("问题");
  assert.equal(requests[1].path, "/v1/sessions/s1/tasks");
  assert.equal(Object.hasOwn(requests[1].body, "attachments"), false);
});
