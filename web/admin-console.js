import { mountConnectionUI, connectionProof, connectionError } from "./connection-ui.js";
import { initBusinessContext } from "./business-context.js";

const engines = { postgres: "PostgreSQL", mysql: "MySQL", doris: "Apache Doris", starrocks: "StarRocks" };
const ports = { postgres: 5432, mysql: 3306, doris: 9030, starrocks: 9030 };
const node = (tag, content, className) => {
  const element = document.createElement(tag);
  if (content !== undefined) element.textContent = content;
  if (className) element.className = className;
  return element;
};
const button = (label, callback, style = "") => {
  const element = node("button", label, `button ${style}`);
  element.type = "button";
  element.onclick = callback;
  return element;
};
const card = () => node("div", undefined, "panel admin-card");
const status = () => {
  const message = node("p", undefined, "admin-status");
  message.setAttribute("role", "status");
  return message;
};
function report(message, text, error = false) {
  message.textContent = text;
  message.dataset.error = String(error);
}
const encoded = encodeURIComponent;

function formField(label, opts = {}) {
  const wrapper = node("label", undefined, "admin-field");
  const input = node(opts.options ? "select" : opts.multiline ? "textarea" : "input");
  if (opts.options) {
    for (const [value, text] of Object.entries(opts.options)) {
      const option = node("option", text);
      option.value = value;
      input.append(option);
    }
  } else if (!opts.multiline) input.type = opts.type || "text";
  input.value = opts.value ?? "";
  if (opts.required) input.required = true;
  if (opts.maxLength) input.maxLength = opts.maxLength;
  if (opts.placeholder) input.placeholder = opts.placeholder;
  if (opts.type === "password") input.autocomplete = "new-password";
  wrapper.append(node("span", label), input);
  return { wrapper, input, value: () => input.value.trim() };
}

function choiceList(title, entries, selected, labelOf) {
  const group = node("fieldset");
  group.append(node("legend", title));
  const checks = [];
  for (const entry of entries) {
    const label = node("label");
    const check = node("input");
    check.type = "checkbox";
    check.value = entry.id;
    check.checked = selected.includes(entry.id);
    label.append(check, node("span", labelOf(entry)));
    group.append(label);
    checks.push(check);
  }
  if (!checks.length) group.append(node("p", "暂无可选项", "admin-hint"));
  return { group, values: () => checks.filter(check => check.checked).map(check => check.value) };
}

function listItem(title, summary, selected, onClick) {
  const entry = button("", onClick, "ghost");
  const caption = node("span");
  caption.append(node("strong", title), node("small", summary));
  entry.append(caption);
  entry.setAttribute("aria-current", String(selected));
  return entry;
}

function connectionEditor(asset, message, send) {
  const saved = asset?.config || {};
  const container = node("div");
  const form = node("form");
  const root = node("div");
  const name = formField("资产名称", { value: asset?.name, required: true, maxLength: 60 });
  const group = formField("资产目录", { value: asset?.group, maxLength: 60 });
  const description = formField("描述", { value: asset?.description, maxLength: 1000 });
  const engine = formField("数据库引擎", { options: engines, value: saved.engine || "postgres" });
  const host = formField("主机", { value: saved.host, required: true });
  const port = formField("端口", { value: saved.port || ports.postgres, type: "number", required: true });
  port.input.min = "1"; port.input.max = "65535";
  engine.input.onchange = () => { port.input.value = ports[engine.value()]; };
  const database = formField("库名", { value: saved.database, required: true });
  const user = formField("只读账号", { value: saved.user, required: true });
  const password = formField("数据库密码", { type: "password", placeholder: asset ? "留空保留原密码" : "" });
  const env = formField("环境", { options: { production: "生产", non_production: "非生产" }, value: saved.environment || "production" });
  const timeout = formField("查询超时（秒）", { value: saved.queryTimeoutMs ? saved.queryTimeoutMs / 1000 : "", type: "number", placeholder: "自动" });
  timeout.input.min = "1"; timeout.input.max = "3600"; timeout.input.step = "0.001";
  const sslMode = formField("TLS 模式", {
    options: { off: "不启用", require: "要求 TLS", "verify-ca": "验证 CA", "verify-full": "验证 CA 和主机名" },
    value: saved.ssl?.mode || "off",
  });
  const ca = formField("CA 证书（PEM）", { multiline: true, value: saved.ssl?.ca });
  const serverName = formField("证书主机名", { value: saved.ssl?.serverName });
  const sslFields = node("div");
  sslMode.input.onchange = () => { sslFields.hidden = sslMode.value() === "off"; };
  sslMode.input.onchange();

  const ssh = node("fieldset");
  const hops = [];
  const hopList = node("div");
  const addHopButton = button("添加 SSH 跳板", () => addHop());
  function addHop(config = {}) {
    const hop = node("fieldset"), columns = node("div", undefined, "admin-fields");
    const hopHost = formField("SSH 主机", { value: config.host, required: true });
    const hopPort = formField("SSH 端口", { type: "number", value: config.port || 22, required: true });
    hopPort.input.min = "1"; hopPort.input.max = "65535";
    const username = formField("SSH 账号", { value: config.username, required: true });
    const auth = formField("认证方式", { options: { password: "密码", privateKey: "私钥" }, value: config.auth?.method || "password" });
    const hopPassword = formField("SSH 密码", { type: "password", placeholder: asset ? "留空保留原密码" : "" });
    const privateKey = formField("SSH 私钥（PEM）", { multiline: true, placeholder: asset ? "留空保留原私钥" : "" });
    const passphrase = formField("私钥口令", { type: "password", placeholder: asset ? "留空保留原口令" : "" });
    const fingerprint = formField("已确认主机指纹", { value: config.hostFingerprint });
    fingerprint.input.readOnly = true;
    const resetFingerprint = () => { fingerprint.input.value = ""; };
    hopHost.input.addEventListener("input", resetFingerprint);
    hopPort.input.addEventListener("input", resetFingerprint);
    auth.input.onchange = () => {
      const key = auth.value() === "privateKey";
      hopPassword.wrapper.hidden = key;
      privateKey.wrapper.hidden = passphrase.wrapper.hidden = !key;
    };
    auth.input.onchange();
    columns.append(...[hopHost, hopPort, username, auth, hopPassword, privateKey, passphrase, fingerprint].map(field => field.wrapper));
    const item = { fingerprint: fingerprint.input, value: () => ({
      host: hopHost.value(), port: Number(hopPort.value()), username: username.value(), hostFingerprint: fingerprint.value() || undefined,
      auth: auth.value() === "password" ? { method: "password", password: hopPassword.input.value || undefined }
        : { method: "privateKey", privateKey: privateKey.value() || undefined, passphrase: passphrase.input.value || undefined },
    }) };
    hop.append(node("legend", "跳板"), columns, button("移除此跳板", () => {
      hops.splice(hops.indexOf(item), 1);
      hop.remove();
      addHopButton.disabled = false;
    }, "ghost"));
    hops.push(item);
    addHopButton.disabled = hops.length >= 4;
    hopList.append(hop);
  }
  for (const hop of saved.ssh?.hops || []) addHop(hop);
  ssh.append(node("legend", "SSH 跳板"), hopList, addHopButton);
  const actions = node("div", undefined, "admin-actions");
  const save = node("button", "验证只读权限并保存", "button primary");
  save.type = "submit";
  actions.append(save);
  form.append(root, actions);
  container.append(form);
  const ui = mountConnectionUI({
    root, shared: true,
    fields: {
      name: name.input, group: group.input, description: description.input, engine: engine.input, host: host.input,
      port: port.input, database: database.input, user: user.input, password: password.input, environment: env.input,
      query: timeout.wrapper, sslMode: sslMode.input, off: "off", sslExtra: sslFields, sslName: serverName.input, sslCa: ca.input, ssh,
    },
    report: (text, error) => report(message, text, error),
    request: (action, databases) => {
      if (action === "scopes" && (!host.input.reportValidity() || !user.input.reportValidity() ||
          (!databases && engine.value() === "postgres" && !database.input.reportValidity()))) return;
      return send(action, { ...value(true), databases, withoutDatabase: !database.value() });
    },
  });
  ui.reset(saved, { edit: !!asset, picker: !asset });
  function value(probe = false) {
    const draft = {
      engine: engine.value(), host: host.value(), port: Number(port.value()), database: database.value() || (probe ? "postgres" : ""), user: user.value() || (probe ? "discovery" : ""),
      password: password.input.value, environment: env.value(),
      queryTimeoutMs: timeout.value() ? Math.round(Number(timeout.value()) * 1000) : null,
      ssl: sslMode.value() === "off" ? null : { mode: sslMode.value(), ca: ca.value() || undefined, serverName: serverName.value() || undefined },
      ssh: hops.length ? { hops: hops.map(hop => hop.value()) } : null,
    };
    return { name: name.value() || undefined, description: description.value(), group: group.value(), connection: ui.extend(draft, probe) };
  }
  return { container, form, actions, hops, value, ui };
}

export function initAdminConsole({ username, icon }) {
  const nav = document.querySelector("#adminNav");
  const panels = [...nav.querySelectorAll("[data-admin-panel]")];
  const roots = Object.fromEntries(panels.map(tab => [tab.dataset.adminPanel, document.getElementById(tab.dataset.adminPanel)]));
  nav.hidden = false;
  async function api(path, options = {}) {
    const headers = { "x-data-agent-account": username };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch("/api/admin" + path, { method: options.method || "GET", headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body), credentials: "same-origin" });
    const data = response.status === 204 ? null : await response.json();
    if (!response.ok) throw new Error(data?.error?.message || `请求失败（${response.status}）`);
    return data;
  }
  function run(message, work) {
    if (message.dataset.busy) return;
    message.dataset.busy = "true";
    report(message, "处理中…");
    void Promise.resolve().then(work).catch(error => report(message, error.message, true))
      .finally(() => { delete message.dataset.busy; });
  }
  function master(root, label, onCreate) {
    const listCard = card(), list = node("div", undefined, "admin-list"), details = card();
    const toolbar = node("div", undefined, "admin-toolbar"), loadStatus = status();
    toolbar.append(node("h2", label), button("新建", onCreate, "primary"));
    listCard.append(toolbar, loadStatus, list);
    root.append(listCard, details);
    return { list, details, loadStatus };
  }

  let groups = [], accounts = [], currentGroup = null;
  const groupUI = master(roots.groupSection, "账号组", () => renderGroups(null));
  async function loadGroups(id = currentGroup?.id) {
    const [groupData, accountData] = await Promise.all([api("/groups"), api("/accounts")]);
    groups = groupData.groups;
    accounts = accountData.accounts;
    renderGroups(groups.find(group => group.id === id) || groups[0] || null);
    report(groupUI.loadStatus, "");
  }
  function renderGroups(group) {
    currentGroup = group;
    const { list, details } = groupUI;
    list.replaceChildren(...groups.map(item => listItem(item.name,
      item.is_system ? `系统组 · ${accounts.length} 个账号` : `${item.accountIds.length} 个成员`, item.id === group?.id, () => renderGroups(item))));
    if (group?.is_system) {
      details.replaceChildren(node("h2", group.name), node("p", `系统组 · 当前 ${accounts.length} 个账号。新增账号自动加入。`));
      return;
    }
    const form = node("form"), message = status(), fields = node("div", undefined, "admin-fields");
    const name = formField("名称", { value: group?.name, required: true, maxLength: 60 });
    const description = formField("描述", { value: group?.description, maxLength: 500 });
    fields.append(name.wrapper, description.wrapper);
    const members = choiceList("组成员", accounts, group?.accountIds || [], account => account.username);
    const actions = node("div", undefined, "admin-actions");
    const save = node("button", "保存账号组", "button primary");
    save.type = "submit";
    if (group) actions.append(button("删除账号组", () => {
      if (window.confirm(`删除「${group.name}」及该组的授权？`)) run(message, async () => { await api("/groups/" + encoded(group.id), { method: "DELETE" }); await loadGroups(); });
    }, "danger"));
    actions.prepend(save);
    form.append(fields, members.group, message, actions);
    form.onsubmit = event => {
      event.preventDefault();
      run(message, async () => {
        const response = await api(group ? "/groups/" + encoded(group.id) : "/groups", {
          method: group ? "PATCH" : "POST", body: { name: name.value(), description: description.value() },
        });
        await api(`/groups/${encoded(response.group.id)}/members`, { method: "PUT", body: { accountIds: members.values() } });
        await loadGroups(response.group.id);
        report(groupUI.loadStatus, "账号组已保存");
      });
    };
    details.replaceChildren(node("h2", group ? group.name : "新建账号组"), form);
  }

  let assets = [], personalProfiles = [], currentAsset = null, assetTab = "connection";
  let assetDetail = null, assetTabs = null;
  const assetUI = master(roots.assetSection, "数据库资产", () => openAsset(null));
  const contextRoot = node("section", undefined, "admin-context");
  const defaults = button("设置资产默认文档", null, "ghost");
  defaults.setAttribute("aria-haspopup", "dialog");
  const contextLibrary = initBusinessContext({ api, icon, panel: contextRoot, trigger: defaults,
    adminRoute: () => assetTab === "contexts" && currentAsset ? `/assets/${encoded(currentAsset.id)}/contexts` : null });
  const footer = node("div", undefined, "admin-context-footer");
  footer.append(defaults);
  contextRoot.append(footer);
  async function loadAssets(id = currentAsset?.id) {
    const [assetData, groupData, accountData, profileData] = await Promise.all([api("/assets"), api("/groups"), api("/accounts"),
      fetch("/api/profiles", { headers: { "x-data-agent-account": username } }).then(response => response.ok ? response.json() : { personal: [] })]);
    assets = assetData.assets;
    groups = groupData.groups;
    accounts = accountData.accounts;
    personalProfiles = profileData.personal;
    openAsset(assets.find(asset => asset.id === id) || assets[0] || null, assetTab);
    report(assetUI.loadStatus, "");
  }
  function openAsset(asset, tab = "connection") {
    currentAsset = asset;
    assetUI.list.replaceChildren(...assets.map(item => {
      const titles = [...item.grants.groups.map(id => groups.find(group => group.id === id)?.name),
        ...item.grants.accounts.map(id => accounts.find(account => account.id === id)?.username)].filter(Boolean);
      return listItem(item.name, [engines[item.config.engine], item.config.database, item.config.productionScopes ? "按库保护" : item.config.environment === "production" ? "生产" : "非生产",
        item.enabled ? "启用" : "停用", titles.length ? titles.join("、") : "管理员可用"].join(" · "), item.id === asset?.id, () => openAsset(item));
    }));
    assetTabs = node("div", undefined, "admin-tabs");
    assetDetail = node("div");
    assetUI.details.replaceChildren(node("h2", asset ? asset.name : "新建共享资产"), assetTabs, assetDetail);
    showAssetTab(asset ? tab : "connection");
  }
  function showAssetTab(tab) {
    assetTab = tab;
    const asset = currentAsset;
    assetTabs.replaceChildren();
    if (asset) {
      for (const [value, label] of [["connection", "连接配置"], ["grants", "授权"], ["contexts", "业务上下文"]]) {
        const trigger = button(label, () => showAssetTab(value), "ghost");
        trigger.setAttribute("aria-pressed", String(value === tab));
        assetTabs.append(trigger);
      }
    }
    assetDetail.replaceChildren();
    if (tab === "connection") renderConnection(asset);
    else if (tab === "grants") renderGrants(asset);
    else assetDetail.append(contextRoot);
    contextLibrary.sessionChanged();
  }
  function renderConnection(asset) {
    const message = status();
    const editor = connectionEditor(asset, message, (action, body) => api(path + "/" + action, { method: "POST", body }));
    assetDetail.append(node("p", "分发共享资产前会检查数据库账号的只读权限。可在数据库账号授权范围内进一步限定分析范围。", "admin-hint"), message, editor.container);
    const path = asset ? "/assets/" + encoded(asset.id) : "/assets";
    if (!asset && personalProfiles.length) {
      const tools = node("div", undefined, "admin-actions");
      const profiles = formField("我的个人连接", { options: Object.fromEntries(personalProfiles.map(profile => [profile.id, profile.name])),
        value: personalProfiles[0].id });
      tools.append(profiles.wrapper, button("提升为共享资产", () => {
        const profile = personalProfiles.find(item => item.id === profiles.value());
        if (!profile || !window.confirm(`将「${profile.name}」和它的业务文档复制到共享资产？保存前会验证数据库账号权限。`)) return;
        run(message, async () => {
          const { asset: promoted } = await api("/assets/promote", { method: "POST", body: { profileId: profile.id } });
          await loadAssets(promoted.id);
          report(assetUI.loadStatus, "共享资产已创建，可继续设置授权");
        });
      }));
      assetDetail.prepend(tools);
    }
    editor.form.onsubmit = event => {
      event.preventDefault();
      run(message, async () => {
        const { asset: saved } = await api(path, { method: asset ? "PATCH" : "POST", body: editor.value() });
        await loadAssets(saved.id);
        report(assetUI.loadStatus, "共享资产已保存");
      });
    };
    editor.actions.append(button("测试连接", () => {
      if (!editor.form.reportValidity()) return;
      run(message, async () => {
        const revision = editor.ui.revision;
        const data = await api(path + "/test", { method: "POST", body: editor.value() }).catch(e => { throw new Error(connectionError(e)); });
        if (revision === editor.ui.revision) report(message, connectionProof(data) + " · 已核验只读账号");
      });
    }));
    editor.ui.sshActions.prepend(button("读取并确认 SSH 指纹", () => {
      if (!editor.ui.usesSsh) return report(message, "请先在「隧道与代理」中添加 SSH 跳板。", true);
      run(message, async () => {
        const body = editor.value(true);
        const unpinned = editor.hops.findIndex(hop => !hop.fingerprint.value);
        const index = unpinned === -1 ? 0 : unpinned;
        const result = await api(path + "/host-key", { method: "POST", body: { ...body, index } });
        if (!result.hop) { report(message, result.status === "direct" ? "此连接未配置 SSH 跳板。" : "SSH 指纹已验证。"); return; }
        if (!window.confirm(`请与管理员提供的指纹核对。确认信任 ${result.hop.host} 的 ${result.hop.fingerprint}？`)) { report(message, "已取消确认指纹。"); return; }
        const pinned = await api(path + "/host-key", { method: "POST", body: { ...body, index: result.hop.index, fingerprint: result.hop.fingerprint } });
        if (pinned.hop && editor.hops[pinned.hop.index]) editor.hops[pinned.hop.index].fingerprint.value = pinned.hop.fingerprint;
        report(message, "指纹已确认，保存资产后生效。");
      });
    }));
    if (!asset) return;
    editor.actions.append(button(asset.enabled ? "停用" : "启用", () => run(message, async () => {
      await api(path, { method: "PATCH", body: { enabled: !asset.enabled } });
      await loadAssets(asset.id);
    })), button("删除资产", () => {
      if (!window.confirm(`删除「${asset.name}」及授权、管理员文档和所有个人文档？`)) return;
      run(message, async () => { await api(path, { method: "DELETE" }); await loadAssets(); });
    }, "danger"));
  }
  function renderGrants(asset) {
    const path = "/assets/" + encoded(asset.id);
    const groupChoices = choiceList("账号组", groups, asset.grants.groups, group => group.name);
    const accountChoices = choiceList("单独授权账号", accounts, asset.grants.accounts, account => account.username);
    const picks = node("div", undefined, "admin-picks");
    picks.append(groupChoices.group, accountChoices.group);
    const message = status(), effective = node("p", "正在读取…");
    const showEffective = async () => {
      const data = await api(path + "/effective-accounts");
      effective.textContent = data.label || (data.count ? data.accounts.map(account => account.username).join("、") : "当前无可用账号");
    };
    assetDetail.append(picks, message, button("保存授权", () => run(message, async () => {
      await api(path + "/grants", { method: "PUT", body: { accounts: accountChoices.values(), groups: groupChoices.values() } });
      await loadAssets(asset.id);
      report(assetUI.loadStatus, "授权已保存");
    }), "primary"), node("h3", "实际可用账号"), effective);
    void showEffective().catch(error => { effective.textContent = error.message; });
  }
  async function loadAudit() {
    const root = roots.auditSection, message = status();
    root.replaceChildren(node("h2", "审计日志"), message);
    run(message, async () => {
      const [{ events }, { accounts: users }, { assets: records }] = await Promise.all([api("/audit"), api("/accounts"), api("/assets")]);
      report(message, events.length ? "" : "暂无记录");
      if (!events.length) return;
      const table = node("table", undefined, "admin-table");
      const head = table.createTHead().insertRow();
      for (const label of ["时间", "操作人", "动作", "资产", "摘要"]) head.append(node("th", label));
      for (const { at, actor, action, asset_id: assetId, summary } of events) {
        const row = table.insertRow();
        const actorName = users.find(account => actor === `account/${account.id}`)?.username || actor;
        const name = records.find(asset => asset.id === assetId)?.name || summary.name || assetId;
        row.append(...[new Date(at).toLocaleString("zh-CN"), actorName, action, name, JSON.stringify(summary)].map(value => node("td", value)));
      }
      const wrapper = node("div", undefined, "admin-table-wrap");
      wrapper.append(table);
      root.append(wrapper);
    });
  }
  for (const tab of panels) {
    tab.onclick = () => {
      for (const other of panels) {
        const active = other === tab;
        other.setAttribute("aria-pressed", String(active));
        roots[other.dataset.adminPanel].hidden = !active;
      }
      if (tab.dataset.adminPanel === "groupSection") run(groupUI.loadStatus, () => loadGroups());
      if (tab.dataset.adminPanel === "assetSection") run(assetUI.loadStatus, () => loadAssets());
      if (tab.dataset.adminPanel === "auditSection") void loadAudit();
    };
  }
}
