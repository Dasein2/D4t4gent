export function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
export function button(text, action, cls = "ghost") {
  const node = el("button", text, cls);
  node.type = "button";
  node.onclick = action;
  return node;
}
export function field(label, control) {
  const node = el("label", label);
  node.append(control);
  return node;
}
export function status() {
  const node = el("p", "", "library-status");
  node.setAttribute("role", "status");
  return node;
}
export function dialog(title) {
  const node = el("dialog", undefined, "bc-dialog library-dialog");
  node.setAttribute("aria-label", title);
  const head = el("header");
  head.append(el("h2", title), button("关闭", () => node.close()));
  node.append(head);
  node.addEventListener("close", () => node.remove(), { once: true });
  document.body.append(node);
  return node;
}
export function date(value) {
  return new Date(value).toLocaleString();
}
export function libraryScope(state, segment) {
  let key = null, revision = 0;
  const currentKey = () => state.sessionReady && state.sessionId
    ? JSON.stringify([state.sessionId, state.session?.created_at, state.account?.username, state.token]) : null;
  return {
    ready: () => Boolean(currentKey()),
    changed() {
      const next = currentKey();
      if (next === key) return false;
      key = next;
      revision++;
      return true;
    },
    capture() {
      const view = currentKey(), stamp = revision;
      return {
        path: "/v1/sessions/" + encodeURIComponent(state.sessionId) + "/" + segment,
        isCurrent: () => Boolean(view) && stamp === revision && view === currentKey(),
      };
    },
  };
}
export function showError(host, error, reload) {
  host.textContent = error.message;
  if (error.code === "REVISION_CONFLICT" && reload) host.append(" ", button("重新加载", reload));
}
