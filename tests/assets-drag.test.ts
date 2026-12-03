import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const source = await readFile(new URL("../web/assets.js", import.meta.url), "utf8");
const start = source.indexOf("  let dragging = null;");
const end = source.indexOf("  function render()", start);
const renderEnd = source.indexOf('  search.addEventListener("input", render);', end);
assert.ok(start >= 0 && end > start && renderEnd > end);
const dragSource = source.slice(start, end);
const renderSource = source.slice(end, renderEnd);

type Profile = { name: string; group?: string };

class DragNode {
  readonly children: DragNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly handlers = new Map<string, (event: DragEventFixture) => void>();
  readonly classes: Set<string>;
  parent: DragNode | null = null;
  draggable = false;
  replacementCount = 0;
  readonly classList: { add: (name: string) => void; remove: (name: string) => void; contains: (name: string) => boolean };

  constructor(readonly tag: string, readonly className = "", readonly textContent = "") {
    this.classes = new Set(className.split(/\s+/).filter(Boolean));
    this.classList = {
      add: (name) => { this.classes.add(name); },
      remove: (name) => { this.classes.delete(name); },
      contains: (name) => this.classes.has(name),
    };
  }

  append(...nodes: DragNode[]) {
    for (const node of nodes) {
      node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }

  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }

  replaceChildren(...nodes: DragNode[]) {
    this.replacementCount++;
    while (this.children.length) this.children[0]!.remove();
    this.append(...nodes);
  }

  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  contains(node: DragNode): boolean { return node === this || this.children.some((child) => child.contains(node)); }
  querySelectorAll(selector: string): DragNode[] {
    return this.children.flatMap((child) => [
      ...(child.classList.contains(selector.slice(1)) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  addEventListener(name: string, handler: (event: DragEventFixture) => void) { this.handlers.set(name, handler); }
  dispatch(name: string, event: DragEventFixture) { this.handlers.get(name)?.(event); return event; }
}

class DragTransfer {
  effectAllowed = "uninitialized";
  dropEffect = "none";
  readonly values = new Map<string, string>();
  readonly images: Array<{ node: DragNode; offsetX: number; offsetY: number }> = [];
  setData(format: string, value: string) { this.values.set(format, value); }
  setDragImage(node: DragNode, offsetX: number, offsetY: number) { this.images.push({ node, offsetX, offsetY }); }
}

class DragEventFixture {
  defaultPrevented = false;
  constructor(readonly dataTransfer: DragTransfer, readonly relatedTarget: DragNode | null = null) {}
  preventDefault() { this.defaultPrevented = true; }
}

function dragHarness(withUngrouped = false) {
  const element = (tag: string, className = "", text = "") => new DragNode(tag, className, text);
  const body = element("body");
  const list = element("div", "asset-list");
  const expanded = new Map<string, boolean>();
  const moves: Array<{ profile: Profile; group: string }> = [];
  const names = ["source", "target", "another", ...(withUngrouped ? [""] : [])];
  const groups = names.map((name) => ({ key: "group:" + name }));
  const groupNodes = new Map(names.map((name) => [name, element("div", "asset-group")]));
  list.append(...groupNodes.values());
  const profile = { name: "analytics", group: "source" };
  const row = element("div", "asset-row");
  row.append(element("span", "asset-label", profile.name));
  groupNodes.get("source")!.append(row);
  const context = createContext({
    element, list, groups, expanded, search: { value: "" }, error: "", loading: false,
    document: { body },
    menu: { close() {}, containsFocus: () => false },
    onMoveToGroup: (value: Profile, group: string) => { moves.push({ profile: value, group }); },
  });
  runInContext(dragSource + renderSource, context);
  const handlers = runInContext("({ makeDraggable, acceptDrop, render })", context) as {
    makeDraggable: (node: DragNode, value: Profile) => void;
    acceptDrop: (node: DragNode, group: { key: string }) => void;
    render: () => void;
  };
  handlers.makeDraggable(row, profile);
  for (const [name, node] of groupNodes) handlers.acceptDrop(node, { key: "group:" + name });
  const transfer = new DragTransfer();
  const dispatch = (node: DragNode, name: string, relatedTarget: DragNode | null = null) =>
    node.dispatch(name, new DragEventFixture(transfer, relatedTarget));
  const begin = () => dispatch(row, "dragstart");
  const update = (message: string) => {
    groups.splice(0);
    context.error = message;
    handlers.render();
  };
  const targets = () => list.querySelectorAll(".asset-drop-target");
  const assertClean = () => {
    assert.equal(row.classList.contains("asset-dragging"), false);
    assert.equal(body.querySelectorAll(".asset-drag-preview").length, 0);
    assert.equal(list.querySelectorAll(".asset-drop-ghost").length, 0);
    assert.equal(targets().length, 0);
  };
  return { body, list, groupNodes, profile, row, transfer, expanded, moves, begin, dispatch, targets, assertClean, update };
}

test("a connection rejects its current group and cleans up a same-group drop", () => {
  const fixture = dragHarness();
  fixture.begin();
  const sourceGroup = fixture.groupNodes.get("source")!;
  const event = fixture.dispatch(sourceGroup, "dragover");
  assert.equal(event.defaultPrevented, false);
  assert.equal(fixture.transfer.dropEffect, "none");
  assert.equal(fixture.targets().length, 0);
  fixture.dispatch(sourceGroup, "drop");
  assert.equal(fixture.moves.length, 0);
  fixture.assertClean();
});

test("dragging between groups highlights only the current valid target", () => {
  const fixture = dragHarness();
  fixture.begin();
  const target = fixture.groupNodes.get("target")!;
  const another = fixture.groupNodes.get("another")!;
  const child = new DragNode("span");
  another.append(child);
  assert.equal(fixture.dispatch(target, "dragover").defaultPrevented, true);
  assert.equal(fixture.transfer.dropEffect, "move");
  assert.deepEqual(fixture.targets(), [target]);
  fixture.dispatch(another, "dragover");
  assert.deepEqual(fixture.targets(), [another]);
  fixture.dispatch(another, "dragleave", child);
  assert.deepEqual(fixture.targets(), [another]);
  fixture.dispatch(another, "dragleave");
  assert.equal(fixture.targets().length, 0);
  fixture.dispatch(target, "dragover");
  fixture.dispatch(fixture.groupNodes.get("source")!, "dragover");
  assert.equal(fixture.targets().length, 0);
  fixture.dispatch(fixture.row, "dragend");
  fixture.assertClean();
});

test("the drag image is a separate name preview and cancellation restores the source row", () => {
  const fixture = dragHarness();
  fixture.begin();
  assert.equal(fixture.row.draggable, true);
  assert.equal(fixture.row.classList.contains("asset-dragging"), true);
  assert.equal(fixture.transfer.effectAllowed, "move");
  assert.equal(fixture.transfer.values.get("text/plain"), fixture.profile.name);
  assert.equal(fixture.transfer.images.length, 1);
  const image = fixture.transfer.images[0]!;
  assert.notEqual(image.node, fixture.row);
  assert.equal(image.node.className, "asset-drag-preview");
  assert.equal(image.node.textContent, fixture.profile.name);
  assert.equal(image.node.children.length, 0);
  assert.equal(image.node.parent, fixture.body);
  assert.equal(image.node.attributes.get("aria-hidden"), "true");
  assert.deepEqual([image.offsetX, image.offsetY], [12, 16]);
  assert.equal(fixture.list.querySelectorAll(".asset-drop-ghost").length, 1);
  fixture.dispatch(fixture.groupNodes.get("target")!, "dragover");
  fixture.dispatch(fixture.row, "dragend");
  fixture.assertClean();
  assert.equal(fixture.moves.length, 0);
  fixture.dispatch(fixture.groupNodes.get("target")!, "drop");
  assert.equal(fixture.moves.length, 0);
});

test("dropping into the temporary ungrouped target moves once and clears every drag artifact", () => {
  const fixture = dragHarness();
  fixture.begin();
  const ghost = fixture.list.querySelectorAll(".asset-drop-ghost")[0]!;
  assert.equal(fixture.dispatch(ghost, "dragover").defaultPrevented, true);
  assert.deepEqual(fixture.targets(), [ghost]);
  assert.equal(fixture.dispatch(ghost, "drop").defaultPrevented, true);
  fixture.assertClean();
  assert.deepEqual(fixture.moves, [{ profile: fixture.profile, group: "" }]);
  assert.equal(fixture.expanded.get("group:"), true);
  fixture.dispatch(fixture.row, "dragend");
  fixture.dispatch(ghost, "drop");
  assert.equal(fixture.moves.length, 1);
  fixture.assertClean();
});

test("an existing ungrouped folder receives drops without creating a duplicate temporary target", () => {
  const fixture = dragHarness(true);
  fixture.begin();
  assert.equal(fixture.list.querySelectorAll(".asset-drop-ghost").length, 0);
  const ungrouped = fixture.groupNodes.get("")!;
  fixture.dispatch(ungrouped, "dragover");
  fixture.dispatch(ungrouped, "drop");
  assert.deepEqual(fixture.moves, [{ profile: fixture.profile, group: "" }]);
  assert.equal(ungrouped.parent, fixture.list);
  fixture.assertClean();
});

for (const ending of ["dragend", "drop"]) {
  test(`background renders preserve the dragged DOM until ${ending} flushes the latest update once`, () => {
    const fixture = dragHarness();
    fixture.begin();
    const target = fixture.groupNodes.get("target")!;
    fixture.dispatch(target, "dragover");
    const preview = fixture.transfer.images[0]!.node;
    fixture.update("first background update");
    fixture.update("latest background update");
    assert.equal(fixture.list.replacementCount, 0);
    assert.equal(fixture.list.contains(fixture.row), true);
    assert.equal(fixture.row.classList.contains("asset-dragging"), true);
    assert.equal(preview.parent, fixture.body);
    assert.deepEqual(fixture.targets(), [target]);
    fixture.dispatch(ending === "drop" ? target : fixture.row, ending);
    fixture.assertClean();
    assert.equal(fixture.list.replacementCount, 1);
    assert.equal(fixture.list.contains(fixture.row), false);
    assert.deepEqual(fixture.list.children.map((node) => node.textContent), ["latest background update"]);
    assert.equal(fixture.moves.length, ending === "drop" ? 1 : 0);
    fixture.dispatch(fixture.row, "dragend");
    fixture.dispatch(target, "drop");
    assert.equal(fixture.list.replacementCount, 1);
    assert.equal(fixture.moves.length, ending === "drop" ? 1 : 0);
  });
}
