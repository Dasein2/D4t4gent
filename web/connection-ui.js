// Shared between the workbench dialog and the administrator's asset editor.
// Only static markup goes through innerHTML. All connection data stays in DOM properties.
const engines = {
  mysql: ["MySQL", 3306], postgres: ["PostgreSQL", 5432],
  doris: ["Apache Doris", 9030], starrocks: ["StarRocks", 9030],
};
const palette = { default: "无标记", green: "绿色", amber: "黄色", orange: "橙色", red: "红色", blue: "蓝色", purple: "紫色" };

export function parseDatabaseUrl(input, selected) {
  let url;
  try { url = new URL(input.trim().replace(/^jdbc:/i, "")); }
  catch { throw new Error("无法解析连接地址，请检查协议、主机和端口"); }
  const scheme = url.protocol.slice(0, -1);
  let engine = scheme === "postgresql" ? "postgres" : scheme;
  if (scheme === "mysql" && ["starrocks", "doris"].includes(selected)) engine = selected;
  if (!Object.hasOwn(engines, engine) || !url.hostname || url.hash || url.port === "0")
    throw new Error("请输入完整的 MySQL、PostgreSQL、Doris 或 StarRocks 地址，特殊字符请使用 URL 编码");
  const params = url.searchParams;
  const keys = [...params.keys()];
  if ((url.username && params.has("user")) || (url.password && params.has("password")) ||
      keys.some(k => !["user", "password", "sslmode", "ssl"].includes(k)) ||
      keys.length !== new Set(keys).size || (params.has("sslmode") && params.has("ssl")))
    throw new Error("URL 含不支持或重复的参数，请移除后在相应设置中配置");
  const tls = params.get("sslmode") ?? params.get("ssl");
  const modes = { require: "require", "verify-ca": "verify-ca", "verify-full": "verify-full", true: "verify-full", disable: "", false: "" };
  if (tls !== null && !Object.hasOwn(modes, tls)) throw new Error("无法识别 URL 中的 TLS 模式，请手动配置");
  try {
    const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
    if (database.includes("/")) throw new Error();
    return { engine, host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || engines[engine][1]),
      user: decodeURIComponent(url.username) || params.get("user") || "",
      password: decodeURIComponent(url.password) || params.get("password") || "", database,
      sslMode: tls === null ? undefined : modes[tls] };
  } catch { throw new Error("地址编码有误，请检查数据库名称和特殊字符"); }
}

export function publicDatabaseUrl({ engine, host, port, user, database, sslMode }) {
  if (!host || /[\s@/?#\\]/.test(host) || !Object.hasOwn(engines, engine) || port && (!/^\d+$/.test(port) || +port < 1 || +port > 65535)) return "";
  if (host.includes(":")) {
    try { new URL("http://" + (host.startsWith("[") ? host : "[" + host + "]")); } catch { return ""; }
  }
  const endpoint = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
  const scheme = engine === "postgres" ? "postgresql" : engine;
  return scheme + "://" + (user ? encodeURIComponent(user) + "@" : "") + endpoint + ":" + (port || engines[engine][1])
    + (database ? "/" + encodeURIComponent(database) : "") + (sslMode ? "?sslmode=" + sslMode : "");
}

const svg = (d) => '<svg viewBox="0 0 24 24" aria-hidden="true" class="icon"><path d="' + d + '"/></svg>';
const eye = "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0";
const link = "M10 14l4-4m-6 1-2 2a4.24 4.24 0 0 0 6 6l3-3M9 8l3-3a4.24 4.24 0 0 1 6 6l-2 2";
const pencil = "m4 16 12-12a3 3 0 0 1 4 4L8 20l-5 1ZM14 6l4 4";
const copy = "M8 9h12v12H8zM4 16H3V3h12v2";
const shield = "M12 3l8 3v5q0 7-8 10-8-3-8-10V6ZM8 12l3 3 5-6";

function makeButton(label, handler, icon) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "button";
  if (icon) {
    b.innerHTML = svg(icon);
    b.title = label;
    b.setAttribute("aria-label", label);
  } else b.textContent = label;
  b.onclick = handler;
  return b;
}

function inline(...children) {
  const row = document.createElement("div");
  row.className = "cx-inline";
  row.append(...children);
  return row;
}

function field(panel, name, control, target = control) {
  const row = document.createElement("div");
  row.className = "cx-field";
  const label = document.createElement("label");
  label.textContent = name;
  if (target.id) label.htmlFor = target.id;
  else target.setAttribute("aria-label", name);
  row.append(label, control);
  panel.append(row);
  return row;
}

function hint(panel, message) {
  const el = document.createElement("p");
  el.className = "cx-hint";
  el.textContent = message;
  panel.append(el);
  return el;
}

function pickScope({ names, selected, title, single, onSelect }) {
  const dialog = document.createElement("dialog");
  dialog.className = "cx-choice cx";
  dialog.setAttribute("aria-label", title);
  dialog.innerHTML = `<h2></h2><input type="search" aria-label="搜索范围" placeholder="搜索名称" />
    <div class="cx-list"></div><div class="cx-inline"><span role="status"></span></div>`;
  const list = dialog.querySelector(".cx-list"), search = dialog.querySelector("input");
  const actions = dialog.lastElementChild;
  dialog.querySelector("h2").textContent = title;
  const set = new Set((selected || []).filter(x => names.includes(x)));
  const save = makeButton("确定", () => { onSelect([...set]); dialog.close(); });
  save.classList.add("primary");
  const count = () => {
    actions.firstElementChild.textContent = single ? names.length + " 项" : "已选 " + set.size + " / " + names.length;
    if (set.size > 512) actions.firstElementChild.textContent = "最多选择 512 项，取消限制可用全部";
    save.disabled = !set.size || set.size > 512;
  };
  const render = () => {
    list.replaceChildren();
    for (const name of names.filter(x => x.toLowerCase().includes(search.value.trim().toLowerCase()))) {
      const option = document.createElement("label"), input = document.createElement("input");
      input.type = single ? "radio" : "checkbox";
      input.name = "scope";
      input.checked = set.has(name);
      input.onchange = () => {
        if (single) set.clear();
        if (input.checked) set.add(name); else set.delete(name);
        count();
      };
      option.append(input, document.createTextNode(name));
      list.append(option);
    }
    if (!list.children.length) hint(list, "没有匹配项");
    count();
  };
  if (!single) actions.append(makeButton("全选", () => { names.forEach(name => set.add(name)); render(); }),
    makeButton("清空", () => { set.clear(); render(); }));
  actions.append(makeButton("取消", () => dialog.close()), save);
  search.oninput = render;
  render();
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
}

export function connectionProof(result) {
  const c = result.capabilities || {};
  const proof = { transaction: "只读事务", grants: "已核验账号授权", service_only: "弱只读，仅服务端限制写入" }[c.readOnlyProof];
  const workspace = !c.workspaceName ? "工作区未启用" : c.workspaceAccess === "none" ? "工作区探测失败"
    : c.workspaceAccess === "views_only" ? "工作区仅允许建视图" : "视图探测通过，建表权限未验证";
  const t = result.transport;
  const network = t?.sshHops ? t.sshHops + " 级 SSH" : t?.proxy ? "HTTP 代理" : "";
  const protection = c.productionScopes ? "按库保护" : c.environment === "production" ? "生产保护开启" : "生产保护已关闭";
  return ["连接成功", c.engineLabel || result.engine, result.serverVersion, result.latencyMs + " ms", network,
    t?.tls && "TLS " + t.tls, proof, protection, workspace].filter(Boolean).join(" · ");
}

export function connectionError(error) {
  const text = String(error.message || error);
  const category = /SSH|跳板|指纹/i.test(text) ? "SSH 跳板"
    : /代理|proxy/i.test(text) ? "HTTP 代理"
    : /TLS|SSL|certificate/i.test(text) ? "TLS 证书"
    : /READONLY|只读|grants|read.only/i.test(text) ? "只读权限"
    : /access denied|password|authentication/i.test(text) ? "账号认证"
    : /ECONN|resolve host|timeout|timed out/i.test(text) ? "网络或端口" : "";
  return category ? category + "检查失败 · " + text : text;
}

export function mountConnectionUI({ root, fields: f, report, request, addGroup, shared = false }) {
  root.classList.add("cx");
  root.innerHTML = `<section class="cx-pick">
      <div class="cx-intro"><h3>选择数据库类型</h3></div>
      <div class="cx-engines" role="group" aria-label="数据库类型"></div>
      <div class="cx-next"></div>
    </section>
    <div class="cx-tabs" role="tablist" aria-label="连接设置"></div>
    <div class="cx-body">
      <section role="tabpanel"></section><section role="tabpanel"></section>
      <section role="tabpanel"></section><section role="tabpanel"></section>
    </div>`;
  const picker = root.firstElementChild, tabs = root.querySelector(".cx-tabs"), body = root.querySelector(".cx-body");
  const pages = [...body.children];
  const [basic, tls, transport, advanced] = pages;
  const buttons = [];
  const prefix = shared ? "shared-" : "personal-";
  let revision = 0, editing = false, analysis, production, color, loading = false;
  function invalidate() {
    revision++;
    report("");
  }
  function show(index, focus = false) {
    if (index === -1 && picker.hidden) invalidate();
    picker.hidden = index !== -1;
    tabs.hidden = body.hidden = index === -1;
    root.closest("dialog")?.toggleAttribute("data-picker", index === -1);
    pages.forEach((page, i) => {
      page.hidden = i !== index;
      buttons[i].setAttribute("aria-selected", String(i === index));
      buttons[i].tabIndex = index === i ? 0 : -1;
    });
    body.scrollTop = 0;
    if (focus) (index < 0 ? picker.querySelector('[aria-pressed="true"]') : buttons[index])?.focus();
  }
  ["连接信息", "TLS/SSL", "隧道与代理", "高级设置"].forEach((name, i) => {
    const button = makeButton(name, () => show(i));
    button.id = prefix + "tab-" + i;
    button.setAttribute("role", "tab");
    pages[i].id = prefix + "page-" + i;
    pages[i].setAttribute("aria-labelledby", button.id);
    button.setAttribute("aria-controls", pages[i].id);
    button.onkeydown = e => {
      const target = { ArrowRight: (i + 1) % 4, ArrowLeft: (i + 3) % 4, Home: 0, End: 3 }[e.key];
      if (target != null) { e.preventDefault(); show(target, true); }
    };
    tabs.append(button);
    buttons.push(button);
  });
  const input = (type = "text", placeholder = "") => {
    const el = document.createElement("input");
    el.type = type; el.placeholder = placeholder;
    el.autocomplete = type === "password" ? "new-password" : "off";
    return el;
  };
  const engineButton = makeButton("切换数据库类型", () => show(-1, true));
  engineButton.classList.add("cx-type");
  const cards = root.querySelector(".cx-engines");
  function choose(key) {
    if (f.engine.value !== key) {
      f.engine.value = key;
      f.engine.dispatchEvent(new Event("change", { bubbles: true }));
    }
    sync();
  }
  for (const [key, [label, port]] of Object.entries(engines)) {
    const card = makeButton("", () => choose(key));
    card.dataset.engine = key;
    card.innerHTML = `<img src="/brand/${key}.svg" alt="" /><strong>${label}</strong><span>端口 ${port}</span>` + svg("M5 12l4 4L19 6");
    card.ondblclick = () => { choose(key); show(0); f.host.focus(); };
    cards.append(card);
  }
  const next = makeButton("下一步", () => { show(0); f.host.focus(); });
  next.classList.add("primary");
  next.insertAdjacentHTML("beforeend", svg("M9 6l6 6-6 6"));
  const summary = document.createElement("span");
  picker.lastElementChild.append(summary, next);
  picker.addEventListener("keydown", e => {
    if (e.key === "Enter" && e.target.dataset.engine) { e.preventDefault(); e.target.ondblclick(); }
  });

  if (f.resume) basic.append(f.resume);
  const url = input("password", "粘贴数据库连接地址");
  url.spellcheck = false;
  const importButton = makeButton("导入", importUrl);
  const importRow = field(basic, "连接 URL", inline(url, importButton), url);
  const preview = input("text", "填写主机后生成，不含密码");
  preview.readOnly = true;
  preview.className = "cx-preview";
  const copyButton = makeButton("复制无密码 URL", async () => {
    try { await navigator.clipboard.writeText(preview.value); report("已复制不含密码的连接地址"); }
    catch { preview.select(); report("已选中地址，请手动复制"); }
  }, copy);
  field(basic, "生成的 URL", inline(preview, copyButton), preview);
  const enterUrl = makeButton("从 URL 导入", () => { show(0); url.focus(); });
  enterUrl.insertAdjacentHTML("afterbegin", svg(link));
  picker.firstElementChild.append(enterUrl);
  function importUrl() {
    if (!url.value.trim()) { url.focus(); return false; }
    try {
      const parsed = parseDatabaseUrl(url.value, f.engine.value);
      choose(parsed.engine);
      for (const key of ["host", "port", "database", "user", "password", "sslMode"]) {
        if (parsed[key] === undefined || f[key].value === String(parsed[key])) continue;
        f[key].value = parsed[key] || (key === "sslMode" ? f.off : "");
        f[key].dispatchEvent(new Event(key === "sslMode" ? "change" : "input", { bubbles: true }));
      }
      url.value = "";
      sync();
      report("地址已填入，请核对数据库类型和默认库");
      return true;
    } catch (error) { report(error.message, true); url.focus(); return false; }
  }
  url.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); importUrl(); } };
  f.engine.hidden = true;
  field(basic, "数据库类型", inline(f.engine, engineButton), engineButton);
  f.port.setAttribute("aria-label", "数据库端口");
  f.host.placeholder = "主机名或 IP 地址";
  f.port.classList.add("cx-port");
  field(basic, "主机与端口", inline(f.host, f.port), f.host);
  f.user.placeholder = "建议使用只读账号";
  field(basic, "数据库账号", f.user);
  const reveal = makeButton("显示密码", () => {
    const visible = f.password.type === "password";
    f.password.type = visible ? "text" : "password";
    reveal.title = visible ? "隐藏密码" : "显示密码";
    reveal.setAttribute("aria-label", reveal.title);
    reveal.innerHTML = svg(eye + (visible ? "M3 3l18 18" : ""));
  }, eye);
  const passwordRow = inline(f.password, reveal);
  passwordRow.classList.add("cx-password");
  field(basic, "密码", passwordRow, f.password);
  const fetchDb = makeButton("选择数据库", () => discover("database"));
  f.database.placeholder = "输入库名或从列表选择";
  field(basic, "默认数据库", inline(f.database, fetchDb), f.database);
  const scope = makeButton("", () => discover("analysis"));
  scope.classList.add("cx-chooser");
  const clearScope = makeButton("恢复全部", () => { analysis = undefined; invalidate(); sync(); });
  field(basic, "分析范围", inline(scope, clearScope), scope);
  const limitHelp = hint(basic, "仅允许查询选定范围中的表。SQL 需写明库名或 Schema，数据库工作区将停用。");
  const nameRow = field(basic, shared ? "资产名称" : "连接名称", f.name);
  nameRow.classList.add("cx-divider");
  f.name.placeholder = shared ? "填写共享资产名称" : "留空自动生成";
  const groupWrap = inline(f.group);
  if (addGroup) {
    const newGroup = input("text", "输入分组名称");
    newGroup.maxLength = 60;
    const groupEdit = inline(newGroup, makeButton("确定", async () => {
      if (!newGroup.value.trim()) return newGroup.focus();
      try { await addGroup(newGroup.value.trim()); groupEdit.hidden = true; groupWrap.hidden = false; }
      catch (e) { report(e.message, true); }
    }), makeButton("取消", () => { groupEdit.hidden = true; groupWrap.hidden = false; }));
    newGroup.setAttribute("aria-label", "新分组名称");
    groupEdit.hidden = true;
    groupWrap.append(makeButton("新建分组", () => {
      groupWrap.hidden = true; groupEdit.hidden = false; newGroup.value = ""; newGroup.focus();
    }, "M5 12h14M12 5v14"));
    f.groupEdit = groupEdit;
  }
  const groupBox = document.createElement("div");
  groupBox.append(groupWrap);
  if (f.groupEdit) groupBox.append(f.groupEdit);
  const groupRow = field(basic, shared ? "资产目录" : "连接分组", groupBox, f.group);
  const colors = inline();
  colors.className = "cx-colors";
  for (const [value, title] of Object.entries(palette)) {
    const swatch = makeButton(title, () => { color = value; invalidate(); sync(); });
    swatch.setAttribute("aria-label", title);
    swatch.title = title;
    swatch.dataset.color = value;
    swatch.innerHTML = svg(value === "default" ? "M5 19L19 5" : "M5 12l4 4L19 6");
    colors.append(swatch);
  }
  const colorRow = field(basic, "颜色标记", colors);
  if (f.description) field(basic, "描述", f.description);
  if (f.storage) basic.append(f.storage);
  const proof = hint(basic, "");
  proof.classList.add("cx-proof");

  field(tls, "TLS 加密", f.sslMode);
  const tlsHint = hint(tls, "");
  tls.append(f.sslExtra);
  f.sslExtra.classList.add("cx-tls");
  f.sslExtra.replaceChildren();
  f.sslName.placeholder = "默认使用数据库主机名";
  f.sslCa.placeholder = "可选，粘贴 PEM 格式的 CA 证书";
  f.sslCa.spellcheck = false;
  field(f.sslExtra, "证书校验名", f.sslName);
  field(f.sslExtra, "CA 证书", f.sslCa);
  const cert = document.createElement("textarea"), key = document.createElement("textarea");
  cert.placeholder = "可选，PEM 格式"; key.placeholder = "与证书配套的 PEM 私钥";
  cert.rows = key.rows = 3;
  cert.spellcheck = key.spellcheck = false;
  field(f.sslExtra, "客户端证书", cert);
  field(f.sslExtra, "客户端私钥", key);
  const proxy = input("text", "代理主机"), proxyPort = input("number", "端口");
  proxyPort.min = "1"; proxyPort.max = "65535";
  proxyPort.classList.add("cx-port");
  proxyPort.setAttribute("aria-label", "代理端口");
  const route = document.createElement("select");
  route.append(new Option("直连", "direct"), new Option("SSH 跳板机", "ssh"), new Option("HTTP CONNECT 代理", "proxy"));
  field(transport, "连接方式", route);
  const proxyRow = field(transport, "代理地址", inline(proxy, proxyPort), proxy);
  const proxyHint = hint(transport, "仅支持免认证代理，建议开启 TLS 并验证主机名。");
  transport.append(f.ssh);
  const testSsh = makeButton("测试 SSH 隧道", () => void run("test-ssh", data => report(data.hops + " 级 SSH 已转发到数据库端口 · " + data.latencyMs + " ms，尚未验证数据库账号")));
  const sshActions = f.addHop ? inline(f.addHop, testSsh) : inline(testSsh);
  sshActions.style.flexWrap = "wrap";
  transport.append(sshActions);

  const timeout = input("number", "默认 20 秒");
  timeout.min = "1"; timeout.max = "120";
  field(advanced, "连接超时（秒）", timeout);
  advanced.append(f.query);
  const zone = input("text", "例如 Asia/Shanghai");
  field(advanced, "分析时区", zone);
  hint(advanced, "用于分析时理解时间，不修改数据库会话时区。");
  const keep = input("checkbox");
  field(advanced, "TCP 连接保活", keep);
  field(advanced, "生产环境保护", f.environment).classList.add("cx-divider");
  f.environment.replaceChildren(new Option("整个连接（推荐）", "production"), new Option("指定库或 Schema", "partial"), new Option("关闭 · 仅限开发或测试库", "non_production"));
  const protectedScopes = makeButton("", () => discover("production"));
  const protectedRow = field(advanced, "保护范围", protectedScopes);
  const policy = hint(advanced, "");
  hint(advanced, "源数据始终只读。保护设置不会更改数据库账号的权限。");
  if (f.workspace) advanced.append(f.workspace);
  if (f.weak) advanced.append(f.weak);
  if (f.legacy) advanced.append(f.legacy);

  function sync() {
    const type = f.engine.value, meta = engines[type];
    if (!meta) return;
    summary.textContent = "已选择 " + meta[0];
    for (const card of cards.children) card.setAttribute("aria-pressed", String(card.dataset.engine === type));
    engineButton.innerHTML = `<img src="/brand/${type}.svg" alt="" />${meta[0]}` + svg(pencil);
    preview.value = publicDatabaseUrl({ engine: type, host: f.host.value.trim(), port: f.port.value, user: f.user.value.trim(),
      database: f.database.value.trim(), sslMode: f.sslMode.value === f.off ? "" : f.sslMode.value });
    copyButton.disabled = !preview.value;
    f.database.placeholder = "输入库名或从列表选择";
    scope.textContent = analysis?.join("、") || (type === "postgres" ? "全部可访问的 Schema" : "全部可访问的数据库");
    scope.title = scope.textContent;
    clearScope.hidden = limitHelp.hidden = !analysis;
    protectedRow.hidden = f.environment.value !== "partial";
    protectedScopes.textContent = production?.join("、") || "选择需要保护的范围";
    protectedScopes.title = protectedScopes.textContent;
    policy.textContent = f.environment.value === "production" ? "禁用数据概览随机抽样。已授权的独立工作区只能创建视图。"
      : f.environment.value === "partial" ? "选中的库或 Schema 禁用数据概览随机抽样。此模式不开放数据库工作区。"
      : "允许数据概览随机抽样，可能触发全表扫描。仅可在已授权的独立工作区建表。";
    if (shared || analysis) policy.textContent = policy.textContent.split("。")[0] +
      (shared ? "。共享连接强制核验只读账号，不开放工作区。" : "。已限定分析范围，数据库工作区已停用。");
    if (f.workspace) {
      const disabled = !!analysis || !protectedRow.hidden;
      f.workspace.hidden = disabled;
    }
    for (const b of colors.children) b.setAttribute("aria-pressed", String(b.dataset.color === color));
    proof.innerHTML = svg(shield);
    proof.append(shared ? "保存前将验证数据库账号的只读权限" : "源数据只读 · " + (["mysql", "postgres"].includes(type) ? "使用只读事务" : f.weak?.querySelector("input").checked ? "已允许弱只读，仅服务端限制写入" : "连接时核验账号授权"));
    tlsHint.textContent = ({ require: "仅加密传输，不验证服务器身份。", "verify-ca": type === "postgres" ? "PostgreSQL 会同时校验证书链和主机名。" : "验证服务器证书链。", "verify-full": "验证服务器证书链和主机名。" })[f.sslMode.value] || "当前未开启 TLS，建议在跨网络访问时启用。";
    proxyHint.hidden = proxyRow.hidden = route.value !== "proxy";
    proxy.disabled = proxyPort.disabled = proxyRow.hidden;
    f.ssh.hidden = sshActions.hidden = route.value !== "ssh";
    if (shared) f.ssh.disabled = f.ssh.hidden;
  }

  async function run(action, success, databases = false) {
    if (loading) return;
    loading = true;
    const id = revision;
    report(action === "scopes" ? "正在读取可访问范围…" : "正在测试 SSH 转发…");
    try {
      const data = await request(action, databases);
      if (id === revision && data) { report(""); success(data); }
    } catch (error) { if (id === revision) report(connectionError(error), true); }
    finally { loading = false; }
  }
  function discover(which) {
    const single = which === "database", protect = which === "production";
    return run("scopes", data => {
      const names = data.scopes.filter(name => !protect || !analysis || analysis.includes(name));
      if (!names.length) throw new Error("未发现可用范围，请检查账号授权或手动填写默认库");
      pickScope({ names, single, title: single ? "选择默认数据库" : protect ? "选择生产保护范围" : "选择允许分析的范围",
        selected: single ? [f.database.value] : (protect ? production : analysis) ?? [],
        onSelect(values) {
          if (single) { f.database.value = values[0]; f.database.dispatchEvent(new Event("input", { bubbles: true })); }
          else if (protect) production = values;
          else { analysis = values; production = production?.filter(name => values.includes(name)); }
          invalidate(); sync();
        },
      });
    }, single);
  }
  function reset(config, { edit = shared, resume = false, picker = !edit } = {}) {
    invalidate();
    editing = edit;
    analysis = config.analysisScopes;
    production = config.productionScopes;
    color = config.color || "default";
    f.environment.value = production ? "partial" : config.environment || "production";
    timeout.value = config.connectTimeoutMs ? config.connectTimeoutMs / 1000 : "";
    keep.checked = config.tcpKeepAlive !== false;
    zone.value = config.timezone || "";
    cert.value = config.ssl?.cert || "";
    key.value = url.value = "";
    key.placeholder = config.ssl?.cert && edit && (shared || config.hasSecret) ? "留空沿用已保存的私钥" : "与证书配套的 PEM 私钥";
    route.value = config.proxy ? "proxy" : config.ssh ? "ssh" : "direct";
    proxy.value = config.proxy?.host || "";
    proxyPort.value = config.proxy?.port || 8080;
    if (f.password.type === "text") reveal.click();
    f.password.placeholder = config.hasSecret || shared && edit ? "留空使用已保存的凭据" : "数据库密码";
    nameRow.hidden = groupRow.hidden = colorRow.hidden = resume;
    if (f.groupEdit) { groupWrap.hidden = false; f.groupEdit.hidden = true; }
    show(picker ? -1 : 0);
    sync();
  }
  function revealField(el) {
    const page = pages.findIndex(p => p.contains(el));
    if (page >= 0) show(page);
  }
  function fail(el, reason) { revealField(el); el.focus(); throw new Error(reason); }
  function extend(conn, discovery = false) {
    if (f.workspace?.hidden) delete conn.workspace;
    if (url.value.trim()) fail(url, "请先导入连接 URL 或清空此项");
    if (timeout.value && (!timeout.checkValidity() || +timeout.value < 1)) fail(timeout, "连接超时应为 1–120 秒");
    if (zone.value.trim()) {
      try { new Intl.DateTimeFormat("zh-CN", { timeZone: zone.value.trim() }); }
      catch { fail(zone, "请填写有效时区，例如 Asia/Shanghai"); }
    }
    if (route.value === "proxy") {
      if (!proxy.value.trim() || !proxyPort.value || !proxyPort.checkValidity()) fail(proxy, "请填写代理主机和有效端口");
      conn.proxy = { host: proxy.value.trim(), port: Number(proxyPort.value) };
    } else if (shared) conn.proxy = null;
    if (route.value !== "ssh") conn.ssh = shared ? null : undefined;
    else if (!conn.ssh?.hops.length) fail(route, "请填写 SSH 跳板机");
    if (conn.ssl) {
      if (key.value.trim() && !cert.value.trim()) fail(cert, "请填写配套的客户端证书");
      if (cert.value.trim()) conn.ssl.cert = cert.value.trim();
      if (key.value.trim()) conn.ssl.key = key.value.trim();
    }
    if (!discovery && f.environment.value === "partial" && !production?.length) fail(protectedScopes, "请选择要保护的库或 Schema");
    const empty = shared ? null : undefined;
    return Object.assign(conn, {
      environment: f.environment.value === "production" ? "production" : "non_production",
      productionScopes: f.environment.value === "partial" && production?.length ? production : empty,
      analysisScopes: analysis || empty, color: color !== "default" ? color : empty,
      connectTimeoutMs: timeout.value ? Number(timeout.value) * 1000 : empty,
      tcpKeepAlive: keep.checked, timezone: zone.value.trim() || empty,
    });
  }
  const update = event => {
    const target = event.target;
    if (target.closest(".ssh-trust")) return;
    invalidate();
    if (editing && [f.engine, f.host, f.port, f.user, route, proxy, proxyPort, f.sslMode, f.sslName, f.sslCa, cert].includes(target))
      f.password.placeholder = "目标已更改，请重新输入密码";
    if (f.engine === target && f.port) f.port.value = engines[f.engine.value][1];
    sync();
  };
  root.addEventListener("input", update);
  root.addEventListener("change", update);
  root.addEventListener("invalid", e => revealField(e.target), true);
  return { sshActions, cert, show, reset, sync, revealField, extend, invalidate, get revision() { return revision; },
    get usesSsh() { return route.value === "ssh"; }, get picking() { return !picker.hidden; },
    clear() {
      invalidate();
      if (f.password.type === "text") reveal.click();
      key.value = url.value = f.password.value = "";
    } };
}
