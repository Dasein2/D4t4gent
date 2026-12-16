/** Keep the live rows, page, filter and evidence handlers in their original event and style tree. */
export function initTableDialogs(document) {
  document.addEventListener("click", event => {
    // Trend details live inside an open shadow root.
    const trigger = event.composedPath().find(node => node.dataset?.tableZoom !== undefined);
    if (!trigger || !trigger.isConnected || trigger.closest(".table-dialog")) return;
    const card = trigger.closest(".chart-card");
    const panel = trigger.closest("[data-table-panel]") || card?.querySelector(".cc-table");
    if (!panel || panel.hidden) return;

    const dialog = document.createElement("dialog");
    dialog.className = "table-dialog";
    const head = document.createElement("div");
    head.className = "table-dialog-head";
    const title = document.createElement("strong");
    title.textContent = trigger.dataset.tableZoom || "数据表格";
    dialog.setAttribute("aria-label", title.textContent);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "ghost";
    close.textContent = "关闭";
    close.autofocus = true;
    close.onclick = () => dialog.close();
    head.append(title);
    const csv = card?.querySelector("[data-table-csv]");
    if (csv) {
      const download = document.createElement("button");
      download.type = "button";
      download.className = "ghost";
      download.textContent = "完整数据 CSV";
      download.onclick = () => csv.click();
      head.append(download);
    }
    head.append(close);

    // Reserve the original height so scrolling the transcript doesn't jump on open or close.
    const placeholder = document.createElement("div");
    placeholder.style.height = panel.getBoundingClientRect().height + "px";
    panel.replaceWith(placeholder, dialog);
    dialog.append(head, panel);
    dialog.onclose = () => {
      placeholder.replaceWith(panel);
      dialog.remove();
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
    };
    dialog.showModal();
  });
}
