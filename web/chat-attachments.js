// Drafts retain local File handles only. Bytes are read once the user chooses to send.
const MiB = 1024 * 1024;
const types = new Map([["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["webp", "image/webp"],
  ["csv", "text/csv"], ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]]);
const extension = name => /^.+\.([^.]+)$/.exec(name)?.[1].toLowerCase();
const imageType = file => types.get(extension(file.name))?.startsWith("image/");

export function attachmentError(files) {
  if (files.length > 4) return "每次最多添加 4 个附件。";
  let total = 0;
  for (const file of files) {
    if (!types.has(extension(file.name))) return "仅支持 PNG、JPG、WebP、CSV 和 Excel（.xlsx）。";
    if (file.name.length > 150) return "文件名请控制在 150 个字符以内。";
    if (/[\p{Cc}\p{Bidi_Control}\\/]/u.test(file.name)) return "请移除文件名中的特殊字符。";
    if (!file.size) return "无法添加空文件。";
    if (file.size > 5 * MiB) return "单个附件不能超过 5 MB。";
    total += file.size;
  }
  if (total > 8 * MiB) return "附件合计不能超过 8 MB。";
}

export async function encodeAttachments(files) {
  const error = attachmentError(files);
  if (error) throw new Error(error);
  return Promise.all(files.map(async file => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== file.size) throw new Error("附件已修改，请重新添加。");
    if (bytes.toBase64) return { name: file.name, data: bytes.toBase64() };
    // Older browsers lack Uint8Array.toBase64. Keep arguments below the spread limit.
    let binary = "";
    for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return { name: file.name, data: btoa(binary) };
  }));
}

const element = (tag, cls, text) => {
  const node = document.createElement(tag);
  node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

const formatSize = size => size >= MiB ? (size / MiB).toFixed(1) + " MB" : Math.ceil(size / 1024) + " KB";

export function initAttachments({ state, onChange }) {
  const $ = id => document.getElementById(id);
  const chat = $("chat"), card = $("composerCard"), goal = $("goal");
  const add = $("btnAttach"), picker = $("attachmentInput"), tray = $("attachmentTray"), note = $("attachmentNote");
  const dialog = $("attachmentPreview"), photo = $("attachmentPhoto");
  const urls = [];
  let files = [], error = "";
  function update({ opening, submitting }) {
    const hidden = Boolean(state.pendingQuestion);
    add.disabled = hidden || opening || submitting || files.length >= 4;
    add.hidden = hidden;
    tray.hidden = hidden || !files.length;
    const image = files.some(imageType);
    const blocked = image && state.session?.image_input === false && state.sessionReady;
    const tip = blocked ? "当前模型不支持图片。请切换模型或移除图片。"
      : image && files.some(f => !imageType(f)) ? "图片仅发给本次任务的模型，表格保存在当前会话。"
      : image ? "图片仅发给本次任务的模型，追问原图请重新添加。"
      : files.length ? "表格保存在当前会话，首行用作列名。" : "";
    const message = error || (files.length && !blocked && !goal.value.trim() ? "请写下问题后发送。" + tip : tip);
    note.hidden = hidden || !message;
    note.classList.toggle("warning-text", Boolean(error || blocked));
    if (note.textContent !== message) note.textContent = message;
    return blocked;
  }
  function replace(next) {
    if (dialog.open) dialog.close();
    photo.removeAttribute("src");
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
    files = next;
    error = "";
    tray.replaceChildren();
    files.forEach((file, index) => {
      const item = element("div", "chat-file");
      if (imageType(file)) {
        const preview = element("button", "attachment-thumb");
        preview.type = "button";
        preview.setAttribute("aria-label", "预览 " + file.name);
        const img = element("img", "");
        img.alt = "";
        const url = URL.createObjectURL(file.slice(0, file.size, types.get(extension(file.name))));
        urls.push(url);
        img.src = url;
        img.onerror = () => {
          if (!preview.isConnected) return;
          preview.textContent = "无预览";
          preview.disabled = true;
        };
        preview.append(img);
        preview.onclick = () => {
          $("attachmentName").textContent = file.name;
          photo.src = url;
          dialog.showModal();
        };
        item.append(preview);
      } else {
        item.append(element("span", "attachment-format", extension(file.name).toUpperCase()));
      }
      const info = element("span", "attachment-info");
      info.title = file.name;
      info.append(element("bdi", "", file.name), element("small", "", formatSize(file.size)));
      const remove = element("button", "ghost attachment-remove", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", "移除 " + file.name);
      remove.onclick = () => {
        replace(files.filter((_, i) => i !== index));
        onChange();
        const remaining = tray.querySelectorAll(".attachment-remove");
        (remaining[index] || remaining[index - 1] || goal).focus();
      };
      item.append(info, remove);
      tray.append(item);
    });
  }
  function receive(list) {
    if (!list?.length || state.pendingQuestion) return;
    const next = [...files, ...list];
    error = attachmentError(next) || (add.disabled ? "请稍后再添加附件。" : "");
    if (!error) replace(next);
    onChange();
    goal.focus();
    if (!error) tray.scrollLeft = tray.scrollWidth;
  }
  $("closeAttachment").onclick = () => dialog.close();
  dialog.onclose = () => photo.removeAttribute("src");
  add.onclick = () => picker.click();
  picker.onchange = () => {
    receive(picker.files);
    picker.value = "";
  };
  goal.addEventListener("paste", event => {
    if (!event.clipboardData?.files?.length) return;
    event.preventDefault();
    receive(event.clipboardData.files);
  });
  chat.addEventListener("dragover", event => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = add.disabled ? "none" : "copy";
    card.classList.toggle("file-drag", !add.disabled);
  });
  chat.addEventListener("dragleave", event => {
    if (!chat.contains(event.relatedTarget)) card.classList.remove("file-drag");
  });
  chat.addEventListener("drop", event => {
    card.classList.remove("file-drag");
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    receive(event.dataTransfer.files);
  });
  return {
    update, replace, check: attachmentError, get files() { return files; },
    showSent(body, items) {
      if (!items?.length) return;
      const list = element("div", "sent-attachments");
      for (const item of items) {
        const entry = element("span", "sent-file");
        entry.title = item.name;
        entry.append(element("bdi", "", item.name), element("small", "", formatSize(item.size)));
        list.append(entry);
      }
      body.before(list);
    },
  };
}
