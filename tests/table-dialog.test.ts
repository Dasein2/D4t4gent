import assert from "node:assert/strict";
import { test } from "node:test";
import { initTableDialogs } from "../web/table-dialog.js";

test("enlarging a table reuses the live panel, keeps CSV and restores focus on close", () => {
  let downloads = 0, focus = 0;
  class Element {
    children: Element[] = [];
    style: Record<string, string> = {};
    attrs: Record<string, string> = {};
    open = false;
    textContent = "";
    onclick!: () => void;
    onclose!: () => void;
    setAttribute(name: string, value: string) { this.attrs[name] = value; }
    append(...nodes: Element[]) { this.children.push(...nodes); }
    replaceWith(...nodes: Element[]) { frame.children.splice(frame.children.indexOf(this), 1, ...nodes); }
    remove() { this.replaceWith(); }
    showModal() { this.open = true; }
    close() { this.open = false; this.onclose(); }
  }
  const frame = new Element();
  const panel = Object.assign(new Element(), {
    getBoundingClientRect: () => ({ height: 280 }), page: 1, filter: "东",
  });
  const tail = new Element();
  frame.append(panel, tail);
  const card = {
    querySelector: (selector: string) => selector === ".cc-table" ? panel :
      selector === "[data-table-csv]" ? { click() { downloads++; } } : null,
  };
  let click!: (event: { composedPath: () => unknown[] }) => void;
  initTableDialogs({
    addEventListener(name: string, handler: typeof click) { assert.equal(name, "click"); click = handler; },
    createElement() { return new Element(); },
  });
  for (const inline of [false, true]) {
    const trigger = {
      dataset: { tableZoom: "<明细>" }, isConnected: true,
      closest: (selector: string) => inline ? (selector === "[data-table-panel]" ? panel : null)
        : (selector === ".chart-card" ? card : null),
      focus: ({ preventScroll }: { preventScroll: boolean }) => { assert.ok(preventScroll); focus++; },
    };
    click({ composedPath: () => [{}, trigger, {}] });
    const [space, dialog] = frame.children;
    assert.equal(space!.style.height, "280px");
    assert.ok(dialog!.open);
    assert.equal(dialog!.attrs["aria-label"], "<明细>");
    assert.equal(dialog!.children[1], panel);
    const tools = dialog!.children[0]!.children;
    assert.equal(tools.length, inline ? 2 : 3);
    if (!inline) tools[1]!.onclick();
    panel.page++;
    if (inline) dialog!.close(); // Esc and the explicit close button share the native close event.
    else tools.at(-1)!.onclick();
    assert.equal(frame.children[0], panel);
    assert.equal(frame.children[1], tail);
  }
  assert.equal(downloads, 1);
  assert.equal(panel.page, 3);
  assert.equal(panel.filter, "东");
  assert.equal(focus, 2);
});
