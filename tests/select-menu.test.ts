import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../web/select-menu.js", import.meta.url), "utf8");

// Exercise the actual event handlers and both mutation observers without a browser dependency.
class Element extends EventTarget {
  static ELEMENT_NODE = 1;
  nodeType = 1;
  isConnected = true;
  hidden = false;
  disabled = false;
  labels = [];
  dataset = {};
  style = { setProperty() {} };
  classList = { remove() {}, toggle() {}, add() {} };
  attrs = new Map<string, string>();
  children: Element[] = [];
  firstElementChild = { textContent: "" };
  lastElementChild = { textContent: "" };
  parent?: Element;
  innerHTML = "";
  constructor(public tagName: string) { super(); }
  append(...nodes: Element[]) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceWith(node: Element) { this.parent!.children[this.parent!.children.indexOf(this)] = node; node.parent = this.parent; }
  replaceChildren(...nodes: Element[]) { this.children = []; this.append(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); }
  contains(node: Element) { return node === this || this.children.some(n => n.contains(node)); }
  closest(tag: string): Element | undefined { return this.tagName === tag ? this : this.parent?.closest(tag); }
  matches(selector: string) { return selector === ":disabled" ? this.disabled : ["SELECT", "INPUT"].includes(this.tagName); }
  getAttribute(key: string) { return this.attrs.get(key); }
  setAttribute(key: string, value: string) { this.attrs.set(key, value); }
  removeAttribute(key: string) { this.attrs.delete(key); }
  hasAttribute(key: string) { return this.attrs.has(key); }
  toggleAttribute(key: string, on: boolean) { if (on) this.setAttribute(key, ""); else this.removeAttribute(key); }
  getBoundingClientRect() { return { width: 186, left: 130, top: 464, bottom: 498 }; }
  offsetHeight = 108;
  offsetWidth = 186;
  focus() {}
  key(key: string) { this.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key })); }
}
class Select extends Element {
  constructor() {
    super("SELECT");
    this.setAttribute("aria-label", "连接分组");
    this.append(...["未分组", "不可用", "AI Lab", "<img src=x>"].map((label, index) =>
      Object.assign(new Element("option"), { label, value: label, index, disabled: index === 1, selected: !index })));
  }
  get options() { return this.children as (Element & { label: string; index: number; selected: boolean })[]; }
  get selectedOptions() { return this.options.filter(o => o.selected); }
  get selectedIndex() { return this.options.findIndex(o => o.selected); }
  set selectedIndex(index: number) { for (const option of this.options) option.selected = option.index === index; }
  get value() { return this.selectedOptions[0]?.label; }
  set value(text: string | undefined) { this.selectedIndex = this.options.findIndex(o => o.label === text); }
}

function fixture() {
  const body = new Element("body"), dialog = new Element("dialog"), original = new Select();
  body.append(dialog);
  dialog.append(original);
  const document = Object.assign(new Element("document"), {
    body, documentElement: { clientWidth: 320 }, createElement: (tag: string) => new Element(tag),
    querySelectorAll: () => [original],
  });
  const observes = new Map<Element, (changes?: unknown[]) => void>();
  const menu = runInNewContext(script + "\nmenu", {
    document, window: new EventTarget(), innerHeight: 520, Node: Element, HTMLSelectElement: Select,
    clearTimeout, Event, MutationObserver: class {
      constructor(private fn: (changes?: unknown[]) => void) {}
      observe(target: Element) { observes.set(target, this.fn); }
    },
  }) as Element;
  return { document, body, dialog, menu, original, observes };
}

test("connection and newly attached fields share one dialog-local menu with keyboard and disabled option handling", () => {
  const { document, body, dialog, menu, original, observes } = fixture();
  const trigger = original.parent!.children[1]!;
  assert.equal(trigger.getAttribute("aria-label"), "连接分组");
  const events: string[] = [];
  for (const name of ["input", "change"]) original.addEventListener(name, () => events.push(name));
  trigger.key("Enter");
  assert.equal(menu.parent, dialog);
  assert.equal(menu.children[0]!.getAttribute("aria-selected"), "true");
  assert.equal(menu.children[1]!.getAttribute("aria-disabled"), "true");
  assert.equal(menu.children[3]!.lastElementChild.textContent, "<img src=x>");
  assert.doesNotMatch(menu.children[3]!.innerHTML, /<img/);
  assert.equal((menu.style as any).top, "352px");
  assert.equal((menu.style as any).left, "126px");
  trigger.key("ArrowDown");
  assert.equal(trigger.getAttribute("aria-activedescendant"), "select-opt-2");
  trigger.key("Enter");
  assert.deepEqual(events, ["input", "change"]);
  assert.equal(original.value, "AI Lab");
  assert.equal(trigger.firstElementChild.textContent, "AI Lab");
  const extra = new Select();
  body.append(extra);
  observes.get(body)!([{ addedNodes: [extra] }]);
  const other = extra.parent!.children[1]!;
  other.key("ArrowDown");
  assert.equal(menu.parent, body);
  document.key("Escape");
  assert.equal(menu.hidden, true);
  assert.equal(other.getAttribute("aria-expanded"), "false");
  assert.equal(extra.selectedIndex, 0);
  assert.equal(trigger.getAttribute("aria-activedescendant"), undefined);
});

test("chart updates, connection resets and option rebuilds synchronize the label without firing changes", () => {
  const { original, observes, menu } = fixture();
  const trigger = original.parent!.children[1]!;
  original.addEventListener("change", () => assert.fail("programmatic updates do not commit user choices"));
  original.selectedIndex = 2;
  assert.equal(trigger.firstElementChild.textContent, "AI Lab");
  original.value = "未分组";
  assert.equal(trigger.firstElementChild.textContent, "未分组");
  trigger.key("Enter");
  original.options[0]!.label = "新分组";
  original.disabled = true;
  observes.get(original)!();
  assert.equal(trigger.firstElementChild.textContent, "新分组");
  assert.equal(trigger.disabled, true);
  assert.equal(menu.hidden, true);
  assert.ok(!Object.hasOwn(new Select(), "value"));
});

test("SQL group suggestions filter after composition and still permit an arbitrary new name", () => {
  const { body, observes, menu } = fixture();
  const input = Object.assign(new Element("INPUT"), { list: new Select(), value: "新分组", size: 20 });
  input.setAttribute("list", "sql-library-groups");
  body.append(input);
  observes.get(body)!([{ addedNodes: [input] }]);
  assert.equal(input.getAttribute("aria-autocomplete"), "list");
  assert.equal(input.hasAttribute("list"), false);
  input.dispatchEvent(new Event("compositionend"));
  assert.equal(input.value, "新分组");
  assert.equal(menu.hidden, true);
  input.value = "lab";
  input.dispatchEvent(new Event("compositionend"));
  assert.equal(menu.children.length, 1);
  input.key("ArrowDown");
  input.key("Enter");
  assert.equal(input.value, "AI Lab");
  assert.equal(menu.hidden, true);
});
