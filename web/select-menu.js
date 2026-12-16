// Both pages use the original form controls for validation, events and submission.
// One listbox lives in the current dialog (or the page) outside scrolling panels.
const menu = document.createElement("div");
menu.className = "select-menu";
menu.id = "console-select-options";
menu.setAttribute("role", "listbox");
menu.hidden = true;
const enhanced = new WeakMap();
let opened, active = -1, hideTimer;

function closeMenu(immediate = false) {
  if (!opened) return;
  const { trigger } = opened;
  trigger.setAttribute("aria-expanded", "false");
  trigger.removeAttribute("aria-controls");
  trigger.removeAttribute("aria-activedescendant");
  if (immediate) trigger.dataset.keyboard = "";
  opened = undefined;
  active = -1;
  menu.classList.remove("open");
  menu.setAttribute("aria-hidden", "true");
  const clear = () => {
    menu.hidden = true;
    menu.replaceChildren();
    menu.remove();
  };
  if (immediate || !menu.hasAttribute("data-pointer") || matchMedia("(prefers-reduced-motion: reduce)").matches) clear();
  else hideTimer = setTimeout(clear, 100);
}

function placeMenu(trigger) {
  const rect = trigger.getBoundingClientRect();
  const width = document.documentElement.clientWidth;
  menu.style.minWidth = Math.min(rect.width, width - 16) + "px";
  menu.style.maxHeight = "none";
  const below = innerHeight - rect.bottom - 12, above = rect.top - 12;
  const up = menu.offsetHeight > below && above > below;
  menu.style.maxHeight = Math.max(0, Math.min(320, up ? above : below)) + "px";
  menu.style.left = Math.max(8, Math.min(rect.left, width - menu.offsetWidth - 8)) + "px";
  menu.style.top = (up ? rect.top - menu.offsetHeight - 4 : rect.bottom + 4) + "px";
  menu.style.setProperty("--menu-origin", up ? "bottom center" : "top center");
}

function setActive(index, step = 1) {
  if (!opened) return;
  const { options, trigger } = opened;
  while (options[index]?.matches(":disabled")) index += step;
  if (!options[index]) return;
  menu.children[active]?.classList.remove("active");
  active = index;
  const current = menu.children[index];
  current.classList.add("active");
  trigger.setAttribute("aria-activedescendant", current.id);
  // Scroll only the menu so focus and reading position stay anchored.
  const top = current.offsetTop, bottom = top + current.offsetHeight;
  if (top < menu.scrollTop) menu.scrollTop = top;
  else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
}

function openMenu(field, pointer = false, filter = "") {
  const { control, trigger, list, editable } = field;
  if (control.matches(":disabled")) return;
  closeMenu(true);
  const options = [...list.options].filter(o => !o.hidden && (!filter || o.value.toLowerCase().includes(filter)));
  if (!options.length) return;
  clearTimeout(hideTimer);
  opened = { ...field, options };
  menu.toggleAttribute("data-pointer", pointer);
  trigger.toggleAttribute("data-keyboard", !pointer);
  trigger.setAttribute("aria-expanded", "true");
  trigger.setAttribute("aria-controls", menu.id);
  menu.removeAttribute("aria-hidden");
  menu.setAttribute("aria-label", trigger.getAttribute("aria-label") || "可选项");
  const selected = options.findIndex(o => editable ? o.value === control.value : o.selected);
  menu.replaceChildren(...options.map((option, i) => {
    const row = document.createElement("div");
    row.id = "select-opt-" + i;
    row.className = "select-option";
    row.dataset.index = i;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(i === selected));
    row.classList.toggle("selected", i === selected);
    if (option.matches(":disabled")) {
      row.classList.add("disabled");
      row.setAttribute("aria-disabled", "true");
    }
    // Labels and tooltips can originate in SQL or account data.
    row.innerHTML = '<svg class="icon check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 13 4 4 10-10" /></svg><span class="opt-label"></span>';
    const text = editable ? option.value : option.label;
    row.lastElementChild.textContent = text;
    row.title = option.title || text;
    return row;
  }));
  (trigger.closest("dialog") || document.body).append(menu);
  menu.hidden = false;
  menu.scrollTop = 0;
  placeMenu(trigger);
  if (!editable) {
    setActive(selected);
    if (active < 0) setActive(0);
  }
  menu.classList.add("open");
}

function commit(immediate) {
  if (!opened || active < 0) return;
  const { control, trigger, editable, list, options } = opened;
  const option = options[active];
  if (control.matches(":disabled") || option.matches(":disabled") || !list.contains(option)) return;
  closeMenu(immediate);
  trigger.focus({ preventScroll: true });
  if (editable ? control.value === option.value : option.selected) return;
  if (editable) control.value = option.value;
  else control.selectedIndex = option.index;
  control.dispatchEvent(new Event("input", { bubbles: true }));
  control.dispatchEvent(new Event("change", { bubbles: true }));
}

function bindKeys(field) {
  const { trigger, editable } = field;
  let prefix = "", last = 0;
  trigger.addEventListener("keydown", event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    const open = opened?.trigger === trigger;
    const key = event.key;
    if (key === "Tab") {
      if (open) closeMenu(true);
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
      if (!open) openMenu(field);
      const dir = key === "ArrowDown" ? 1 : -1;
      if (opened) setActive(active < 0 && dir < 0 ? opened.options.length - 1 : active + dir, dir);
    } else if (key === "Enter" || (!editable && key === " ")) {
      if (editable && (!open || active < 0)) return;
      if (open) commit(true);
      else openMenu(field);
    } else if (!editable && open && (key === "Home" || key === "End")) {
      if (key === "Home") setActive(0);
      else setActive(opened.options.length - 1, -1);
    } else if (!editable && key.length === 1) {
      if (!open) openMenu(field);
      prefix = (event.timeStamp - last > 700 ? "" : prefix) + key.toLowerCase();
      last = event.timeStamp;
      if (opened) setActive(opened.options.findIndex(o => !o.matches(":disabled") && o.label.toLowerCase().startsWith(prefix)));
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });
}

function selectTrigger(select) {
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "select-trigger";
  trigger.innerHTML = '<span class="select-value"></span><svg class="icon chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>';
  const wrap = document.createElement("span");
  wrap.className = "select-wrap";
  select.replaceWith(wrap);
  wrap.append(select, trigger);
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");
  select.addEventListener("focus", () => trigger.focus());
  select.addEventListener("click", event => event.preventDefault());

  function sync() {
    const option = select.selectedOptions[0];
    const text = option?.label ?? "";
    if (trigger.firstElementChild.textContent !== text) trigger.firstElementChild.textContent = text;
    trigger.title = option?.title || text;
    trigger.disabled = select.disabled || !select.options.length;
    wrap.hidden = select.hidden;
    trigger.setAttribute("aria-required", String(select.required));
    const invalid = select.getAttribute("aria-invalid") === "true" ||
      (trigger.getAttribute("aria-invalid") === "true" && !select.validity.valid);
    trigger.setAttribute("aria-invalid", String(invalid));
  }
  // Property writes do not emit events or mutations. Scope the hooks to these
  // controls only, including chart-driven date changes via selectedIndex.
  for (const key of ["value", "selectedIndex"]) {
    const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, key);
    Object.defineProperty(select, key, { ...desc, set(value) {
      const previous = this.selectedIndex;
      desc.set.call(this, value);
      if (opened?.control === select && previous !== this.selectedIndex) closeMenu(true);
      sync();
    } });
  }
  new MutationObserver(() => {
    if (opened?.control === select) closeMenu(true);
    sync();
  }).observe(select, { childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ["selected", "label", "value", "disabled", "hidden", "title", "required", "aria-invalid"] });
  select.addEventListener("change", sync);
  select.addEventListener("invalid", () => trigger.setAttribute("aria-invalid", "true"));
  sync();
  enhanced.set(select, sync);
  return trigger;
}

function enhance(control) {
  if (enhanced.has(control) || control.multiple || (control.size > 1 && control.tagName === "SELECT")) return;
  const editable = control.tagName === "INPUT";
  const list = editable ? control.list : control;
  if (!list) return;
  const label = control.labels[0];
  const name = control.getAttribute("aria-label") || (label && [...label.childNodes]
    .filter(node => !node.contains(control)).map(node => node.textContent.trim()).join(" ").trim());
  const trigger = editable ? control : selectTrigger(control);
  trigger.setAttribute("role", "combobox");
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  if (name) trigger.setAttribute("aria-label", name);
  const field = { control, trigger, list, editable };
  if (editable) {
    // SQL group suggestions must still allow a new name, including IME input.
    enhanced.set(control, () => {});
    control.removeAttribute("list");
    control.autocomplete = "off";
    control.setAttribute("aria-autocomplete", "list");
    if (list.options.length) {
      const wrap = document.createElement("span");
      wrap.className = "select-wrap select-editable";
      control.replaceWith(wrap);
      wrap.append(control);
    }
    control.addEventListener("input", event => {
      if (event.isTrusted && !event.isComposing) openMenu(field, false, control.value.trim().toLowerCase());
    });
    control.addEventListener("compositionend", () => openMenu(field, false, control.value.trim().toLowerCase()));
  }
  trigger.addEventListener("click", event => {
    if (opened?.trigger === trigger) closeMenu(event.detail === 0);
    else openMenu(field, event.detail > 0);
  });
  bindKeys(field);
}

menu.addEventListener("mousedown", event => event.preventDefault());
menu.addEventListener("pointermove", event => {
  const item = event.target.closest(".select-option:not(.disabled)");
  if (item && event.pointerType !== "touch") setActive(Number(item.dataset.index));
});
menu.addEventListener("click", event => {
  const item = event.target.closest(".select-option:not(.disabled)");
  if (item) { setActive(Number(item.dataset.index)); commit(false); }
});
function dismissOutside(event) {
  if (opened && !menu.contains(event.target) && !opened.trigger.contains(event.target)) closeMenu();
}
document.addEventListener("pointerdown", dismissOutside, true);
document.addEventListener("focusin", dismissOutside, true);
document.addEventListener("keydown", event => {
  if (!opened || event.key !== "Escape" || event.isComposing) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const { trigger } = opened;
  closeMenu(true);
  trigger.focus({ preventScroll: true });
}, true);
document.addEventListener("close", event => {
  if (opened && event.target.contains(opened.trigger)) closeMenu(true);
}, true);
document.addEventListener("reset", event => {
  closeMenu(true);
  queueMicrotask(() => event.target.querySelectorAll("select").forEach(control => enhanced.get(control)?.()));
}, true);
window.addEventListener("resize", () => closeMenu(true));
window.addEventListener("scroll", event => {
  if (opened && event.target instanceof Node && event.target.contains(opened.trigger)) closeMenu(true);
}, true);

// A model editor, result dialog or extra SSH hop may be created after startup.
// Inspect only newly attached elements, never rescan the conversation on a stream event.
const controls = "select, input[list]";
document.querySelectorAll(controls).forEach(enhance);
new MutationObserver(changes => {
  if (opened && (!opened.trigger.isConnected || !menu.isConnected)) closeMenu(true);
  for (const change of changes) for (const node of change.addedNodes) {
    if (node.nodeType !== Node.ELEMENT_NODE || !node.isConnected || node === menu) continue;
    if (node.matches(controls)) enhance(node);
    else if (node.childElementCount) node.querySelectorAll(controls).forEach(enhance);
  }
}).observe(document.body, { subtree: true, childList: true });
