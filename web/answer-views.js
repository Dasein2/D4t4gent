const resultRef = /\bres_[a-z0-9]{8,40}#row=\d{1,8}&col=\d{1,4}\b/g;
const rowLimit = 100;
const columnLimit = 24;
const formatEstimate = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 12 });

export function parseAnswerView(raw, prose) {
  if (raw.length > 1000) return;
  let view;
  try { view = JSON.parse(raw); } catch { return; }
  if (!view || typeof view !== "object" || Array.isArray(view)) return;
  const cited = new Set(prose.match(resultRef));
  if (view.type === "table") {
    // A table is backed by the cited result, regardless of which cell was cited.
    if (typeof view.source !== "string") return;
    const id = view.source.split("#")[0];
    const valid = view.source === id || view.source.match(resultRef)?.[0] === view.source;
    if (valid && Object.keys(view).length === 2 && [...cited].some(ref => ref.split("#")[0] === id))
      return { type: "table", source: id };
    return;
  }
  if (view.type !== "scenario" || !cited.has(view.base)) return;
  if (!Object.keys(view).every(key => ["type", "base", "mode", "scale", "initial"].includes(key))) return;
  if (view.mode === "points") {
    if (!cited.has(view.scale)) return;
  } else {
    if (view.mode !== "relative" || (Object.hasOwn(view, "scale") && view.scale !== view.base)) return;
    // Some models repeat the base as scale even for a relative change.
    delete view.scale;
  }
  if (Object.hasOwn(view, "initial") && (!Number.isFinite(view.initial) || Math.abs(view.initial) > 100)) return;
  return view;
}

export function scenarioEstimate(base, scale, change) {
  return base + scale * (change / 100);
}

function numericOperand(value) {
  const number = typeof value === "number" ? value
    : typeof value === "string" && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER) throw new Error("来源数值无法用于浏览器测算");
  return number;
}

const element = (tag, text) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};

function action(label, run) {
  const button = element("button", label);
  button.type = "button";
  button.className = "ghost";
  button.onclick = run;
  return button;
}

async function mountTable(host, view, { api, openResult, cell }) {
  const id = view.source;
  const page = await api("/v1/results/" + encodeURIComponent(id) + "?limit=" + rowLimit);
  const columns = page.columns.slice(0, columnLimit);
  const rows = page.rows.map(row => columns.map((_, index) => cell(row[index])));
  const scope = element("p", "已加载 " + rows.length + " / " + page.rowCount + " 行"
    + (page.nextOffset !== null ? "，筛选仅作用于已加载行" : "")
    + (page.columns.length > columns.length ? "，仅显示前 " + columns.length + " 列" : "")
    + (page.truncated && page.truncated !== "none" ? "，源结果已截断" : ""));
  const filter = element("input");
  filter.type = "search";
  filter.placeholder = "搜索表格";
  filter.setAttribute("aria-label", "筛选已加载结果");
  const count = element("p");
  count.setAttribute("role", "status");
  const scroll = element("div");
  scroll.className = "table-pan";
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", "筛选结果");
  const table = element("table");
  const heading = element("tr");
  for (const column of columns) {
    const th = element("th", column.name);
    th.scope = "col";
    heading.append(th);
  }
  const head = element("thead");
  head.append(heading);
  const body = element("tbody");
  table.append(head, body);
  scroll.append(table);
  const searchText = rows.map(row => row.join("\n").toLocaleLowerCase());
  const render = () => {
    const query = filter.value.trim().toLocaleLowerCase();
    const visible = rows.filter((_, index) => searchText[index].includes(query));
    body.replaceChildren(...visible.map(row => {
      const tr = element("tr");
      tr.append(...row.map(value => element("td", value)));
      return tr;
    }));
    count.textContent = visible.length ? "显示 " + visible.length + " 行" : "没有匹配的结果";
  };
  filter.oninput = render;
  const tools = element("div");
  tools.className = "table-actions";
  const zoom = element("button", "放大表格");
  zoom.type = "button";
  zoom.className = "ghost";
  zoom.dataset.tableZoom = "筛选分析结果";
  zoom.setAttribute("aria-haspopup", "dialog");
  tools.append(action("打开完整结果与 SQL", () => openResult(id)), zoom);
  host.dataset.tablePanel = "";
  host.replaceChildren(scope, filter, tools, count, scroll);
  render();
  return rows;
}

async function mountScenario(host, view, { api, openRef, cell }) {
  const read = ref => api("/v1/result-evidence?ref=" + encodeURIComponent(ref));
  const [baseSource, scaleSource] = await Promise.all([read(view.base), view.scale && read(view.scale)]);
  const base = numericOperand(baseSource.value);
  const scale = scaleSource ? numericOperand(scaleSource.value) : base;
  const unit = scaleSource ? " 个百分点" : "%";
  const initial = Math.round((view.initial ?? 0) * 100) / 100;
  const range = Math.max(scaleSource ? 10 : 20, Math.ceil(Math.abs(initial)));
  const input = element("input");
  Object.assign(input, { type: "range", min: String(-range), max: String(range), step: "0.01", value: String(initial) });
  input.setAttribute("aria-label", "调整模拟变化量");
  const label = element("span");
  const output = element("output");
  const update = () => {
    const change = Number(input.value);
    label.textContent = "变化量 " + (change > 0 ? "+" : "") + change + unit;
    input.setAttribute("aria-valuetext", change + unit);
    const estimate = scenarioEstimate(base, scale, change);
    output.textContent = Math.abs(estimate) <= Number.MAX_SAFE_INTEGER
      ? "模拟值约 " + formatEstimate.format(estimate) : "模拟值超出展示范围";
  };
  input.oninput = update;
  const sources = element("div");
  sources.append(action("基准值 " + cell(baseSource.value), () => openRef(view.base)));
  if (scaleSource) sources.append(action("每 100 个百分点对应 " + cell(scaleSource.value), () => openRef(view.scale)));
  const formula = scaleSource ? "模拟值 = 基准值 + 折算基数 × 变化百分点 / 100" : "模拟值 = 基准值 × (1 + 相对变化 / 100)";
  host.replaceChildren(sources, element("p", formula), label, input, output);
  update();
}

export function createAnswerViews(options) {
  return (raw, prose) => {
    const view = parseAnswerView(raw, prose);
    if (!view) return;
    const details = element("details");
    details.className = "answer-view";
    const body = element("div");
    const table = view.type === "table";
    details.append(element("summary", table ? "筛选分析结果" : "调整假设并测算"), body);
    let syncDuplicate;
    details.ontoggle = async () => {
      syncDuplicate?.();
      if (!details.open || body.children.length) return;
      body.replaceChildren(element("p", "正在读取已保存的结果…"));
      try {
        if (table) {
          const rows = await mountTable(body, view, options);
          // A secondary widget may live outside the prose's parent, in this turn's "其他视图".
          const turn = details.closest?.(".msg.assistant .body") || details.parentElement;
          const tables = turn?.querySelectorAll(".answer-prose .table-scroll");
          const duplicate = Array.from(tables ?? []).find(candidate => {
            const existing = Array.from(candidate.querySelectorAll("tbody tr"));
            return existing.length === rows.length && rows.every((row, index) => {
              const cells = Array.from(existing[index].cells);
              return cells.length === row.length && row.every((value, col) => cells[col].textContent.trim() === value.trim());
            });
          });
          if (duplicate) {
            const target = duplicate.closest?.(".answer-prose .answer-more") || duplicate;
            const more = details.closest?.(".answer-more");
            syncDuplicate = () => { target.hidden = details.open && (!more || more.open); };
            more?.addEventListener("toggle", syncDuplicate);
            syncDuplicate();
          }
        } else {
          await mountScenario(body, view, options);
        }
      }
      catch {
        const note = element("p", "无法加载交互视图，可继续查看上方的分析和数据引用。");
        note.setAttribute("role", "status");
        body.replaceChildren(note);
      }
    };
    details.open = !table;
    return details;
  };
}
