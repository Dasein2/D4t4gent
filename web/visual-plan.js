// These small, fixed line drawings are controls, never a preview of measured values.
const views = {
  line: ["每日趋势", "按时间查看变化", "M4 36 24 31 43 14 64 7 86 22 109 13 132 30", "M4 36 24 31 43 14 64 7 86 22 109 13 132 30V40H4Z"],
  contribution: ["增减来源", "按分项比较变化", "M66 3V41", "M66 5H127V11H66ZM66 15H97V21H66ZM66 25H22V31H66ZM66 35H46V41H66Z"],
  table: ["明细表", "核对原始数值", "M9 17H29M78 17H88M102 17H124M9 27H37M74 27H88M106 27H124M9 37H25M80 37H88M99 37H124", "M5 2H131V11H5ZM5 22H131V23H5ZM5 32H131V33H5ZM5 42H131V43H5Z"],
  bar: ["柱状图", "比较不同分组", "M4 40H132", "M12 40V23H26V40ZM36 40V13H50V40ZM60 40V27H74V40ZM84 40V5H98V40ZM108 40V18H122V40Z"],
  heatmap: ["热力图", "比较两个维度", "M15 17H121M15 28H121M33 6V39M51 6V39M69 6V39M87 6V39M105 6V39", "M15 6H33V17H15ZM51 17H69V28H51ZM87 28H105V39H87ZM105 6H121V17H105Z"],
  funnel: ["漏斗图", "查看各阶段转化", "M13 6H123M27 18H109M39 30H97", "M13 6H123L113 14H23ZM27 18H109L100 26H36ZM39 30H97L88 38H48Z"],
  scatter: ["散点图", "查看指标间的关系", "M18 32h1M32 26h1M53 31h1M57 16h1M73 23h1M87 9h1M98 18h1M116 8h1"],
  kpi: ["指标卡", "突出关键数值", "M16 11H49M16 23H24M31 23H39M46 23H54M16 32H43M76 32 91 20 101 25 120 8", "M6 3H130V41H6Z"],
};
const aggregations = { sum: "可逐日相加", distinct: "去重计数", rate: "比率", other: "其他" };
let serial = 0;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(kind) {
  const make = tag => document.createElementNS("http://www.w3.org/2000/svg", tag);
  const svg = make("svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", "0 0 136 44");
  const [, , stroke, fill] = views[kind];
  if (fill) {
    const area = make("path");
    area.setAttribute("d", fill);
    area.setAttribute("fill", "currentColor");
    area.setAttribute("opacity", ["line", "table", "kpi"].includes(kind) ? ".15" : ".8");
    svg.append(area);
  }
  const path = make("path");
  path.setAttribute("d", stroke);
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  path.setAttribute("stroke-width", kind === "scatter" ? "6" : "2");
  path.setAttribute("fill", "none");
  svg.append(path);
  return svg;
}

function input(name, type, value, checked = false) {
  return Object.assign(el("input"), { name, type, value, checked });
}

export function visualPlanCard(host, question, { submit, cancel }) {
  const initial = question.visualization;
  const saved = Boolean(question.result_id);
  const id = "visual-plan-" + ++serial;
  const card = el("form", "visual-plan");
  card.setAttribute("aria-labelledby", id);
  const head = el("div", "vp-head");
  const title = el("strong");
  const mark = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  mark.setAttribute("class", "icon");
  mark.setAttribute("viewBox", "0 0 24 24");
  mark.setAttribute("aria-hidden", "true");
  const trace = document.createElementNS("http://www.w3.org/2000/svg", "path");
  trace.setAttribute("d", "M3 4v16h18M7 15l4-6 4 3 6-8");
  mark.append(trace);
  title.append(mark, el("span", "", "确认可视化方案"));
  title.id = id;
  head.append(title, el("span", "vp-note", saved ? "已保存的结果" : "只读查询"));

  const body = el("div", "vp-body");
  const fields = el("div", "vp-fields");
  const inputs = {};
  for (const [key, name, hint] of [
    ["metric", "统计指标", "如收入金额"], ["window", "时间范围", "如近 7 天"],
    ["grain", "统计粒度", "如按天"], ["breakdown", "拆分维度", "如市场、渠道（选填）"],
  ]) {
    const label = el("label", "vp-field");
    const field = inputs[key] = input(key, "text", initial[key]);
    field.maxLength = 400;
    field.placeholder = hint;
    field.required = key !== "breakdown";
    label.append(el("span", "", name), field);
    fields.append(label);
  }
  const options = el("div", "vp-options");
  const group = el("div", "vp-switch");
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", "指标类型");
  const radios = Object.entries(aggregations).map(([kind, label]) => {
    const choice = el("label");
    const radio = input("aggregation", "radio", kind, initial.aggregation === kind);
    choice.append(radio, el("span", "", label));
    group.append(choice);
    return radio;
  });
  const compare = input("compare", "checkbox", "compare", initial.compare);
  const comparison = el("label", "vp-check");
  const compareLabel = el("span");
  comparison.append(compare, compareLabel);
  options.append(group, comparison);
  const rule = el("div", "vp-rule");
  const count = el("span", "vp-note");
  count.setAttribute("role", "status");
  const more = el("button", "ghost vp-more", "更多图表");
  more.type = "button";
  more.setAttribute("aria-expanded", "false");
  const primary = el("div", "vp-views");
  const extra = el("div", "vp-views vp-extra");
  extra.hidden = true;
  extra.id = id + "-extra";
  more.setAttribute("aria-controls", extra.id);
  more.onclick = () => {
    extra.hidden = !extra.hidden;
    more.setAttribute("aria-expanded", String(!extra.hidden));
    more.textContent = extra.hidden ? "更多图表" : "收起";
  };
  rule.append(el("strong", "", "想看哪些内容？"), count, more);
  const selected = new Set(initial.charts);
  const common = initial.aggregation === "sum" && initial.compare ? ["line", "contribution", "table"] : ["line", "bar", "table"];
  const order = [...new Set([...initial.charts, ...common, ...Object.keys(views)])].filter(key => Object.hasOwn(views, key));
  more.hidden = selected.size === order.length;
  const choices = order.map((key, i) => {
    const [name, description] = views[key];
    const label = el("label", "vp-choice");
    const check = input("charts", "checkbox", key, selected.has(key));
    const row = el("span", "vp-row");
    const hint = el("span", "vp-note", description);
    hint.id = id + "-" + key;
    check.setAttribute("aria-label", name);
    check.setAttribute("aria-describedby", hint.id);
    row.append(el("span", "", name), check);
    label.append(row, icon(key), hint);
    (i < Math.max(3, selected.size) ? primary : extra).append(label);
    check.onchange = () => {
      if (check.checked) selected.add(key);
      else selected.delete(key);
    };
    return { key, check, hint, description };
  });
  body.append(fields, options, rule, primary, extra);

  const foot = el("div", "vp-foot");
  const allow = input("allow_query", "checkbox", "allow_query");
  if (saved) {
    const permission = el("label", "vp-check");
    permission.append(allow, el("span", "", "结果不足时允许补查"));
    foot.append(permission);
  } else {
    allow.checked = initial.allow_query;
  }
  const status = el("div", "vp-status");
  status.setAttribute("role", "status");
  const stop = el("button", "ghost", "取消");
  stop.type = "button";
  const confirm = el("button", "primary", "确认生成");
  confirm.type = "submit";
  foot.append(stop, confirm);
  card.append(head, body, status, foot);
  host.append(card);

  let busy = false, finished = false;
  function update() {
    const aggregation = radios.find(r => r.checked)?.value;
    const split = inputs.breakdown.value.trim();
    const brush = aggregation === "sum" && compare.checked && selected.has("line");
    compareLabel.textContent = aggregation === "sum" && selected.has("line") ? "圈选日期，与前一等长时段对比" : "与前一等长时段对比";
    const charts = [];
    for (const { key, check, hint, description } of choices) {
      let reason = "";
      if (key === "contribution") {
        if (aggregation !== "sum") reason = "仅支持可逐日相加的指标";
        else if (!compare.checked) reason = "需开启前期对比";
        else if (!selected.has("line")) reason = "需同时选择每日趋势";
        else if (!split) reason = "请填写拆分维度";
      } else if (brush && key !== "line" && key !== "table") {
        reason = "关闭前期对比后可选";
      }
      check.disabled = busy || !!reason;
      check.checked = !reason && selected.has(key);
      if (check.checked) charts.push(key);
      const text = reason || (key === "line" && brush ? "圈选日期，比较前期"
        : key === "line" && aggregation === "distinct" ? "逐日去重，不跨天相加"
        : key === "line" && aggregation === "rate" ? "逐日对比，不汇总比率"
        : key === "contribution" ? "按" + split + "拆分" : description);
      if (hint.textContent !== text) hint.textContent = text;
    }
    const total = "已选 " + charts.length + " 项";
    if (count.textContent !== total) count.textContent = total;
    const missing = Object.values(inputs).find(field => field.required && !field.value.trim());
    const issue = missing ? "请填写完整的统计指标、时间范围和粒度。" : !charts.length ? "请至少选择一种图表。"
      : brush && question.needs_daily_query && !allow.checked ? "圈选对比需要连续日期且每天一行。请允许补查，或关闭前期对比。" : "";
    if (status.textContent !== issue) status.textContent = issue;
    confirm.disabled = busy || Boolean(issue);
    if (issue) return;
    return { metric: inputs.metric.value.trim(), window: inputs.window.value.trim(), grain: inputs.grain.value.trim(),
      breakdown: split, aggregation, compare: compare.checked, charts, allow_query: allow.checked };
  }
  function finish() {
    finished = true;
    card.remove();
  }
  async function send(cancelled) {
    if (busy || finished) return;
    const plan = update();
    if (!cancelled && !plan) return;
    busy = true;
    card.setAttribute("aria-busy", "true");
    for (const field of card.elements) field.disabled = true;
    status.textContent = cancelled ? "正在取消…" : "正在提交…";
    try {
      if (cancelled) await cancel();
      else await submit(plan);
      finish();
    } catch {
      if (finished) return;
      busy = false;
      card.setAttribute("aria-busy", "false");
      for (const field of card.elements) field.disabled = false;
      update();
      status.textContent = cancelled ? "取消失败，请重试。" : "方案未能提交，请重试。";
      (cancelled ? stop : confirm).focus({ preventScroll: true });
    }
  }
  for (const field of Object.values(inputs)) field.oninput = update;
  card.onchange = update;
  card.onsubmit = event => { event.preventDefault(); return send(false); };
  stop.onclick = () => send(true);
  update();
  return { finish, element: card };
}
