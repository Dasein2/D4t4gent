function categoryAxis(option, axis) {
  const config = Array.isArray(option[axis]) ? option[axis][0] : option[axis];
  return config?.type === "category" && Array.isArray(config.data) ? config : null;
}

// Discovery hint only. The explorer checks the full authorized result again and
// requires explicit confirmation that daily measures can be added together.
function trendPreset(spec, option) {
  if (!spec.result_id || !spec.x?.field || !spec.value?.field || spec.series || !["line", "area", "bar"].includes(spec.type)) return;
  const days = categoryAxis(option, "xAxis")?.data;
  if (!days || days.length < 2 || days.length > 500) return;
  const first = Date.parse(days[0]);
  if (!days.every((day, i) => typeof day === "string" && /^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.000)?Z)?$/.test(day)
    && Date.parse(day) === first + i * 86400000 && new Date(day).toISOString().startsWith(day.slice(0, 10)))) return;
  return { date: spec.x.field, total: spec.value.field };
}

const chartPalette = ["#3b82f6", "#0ea5e9", "#8b5cf6", "#14b8a6", "#f59e0b", "#ec4899"];

/** Apply the current UI palette without changing stored data or axis geometry. */
export function chartAppearance(option, dark) {
  const text = dark ? "#cbd5e1" : "#475569";
  const muted = dark ? "#94a3b8" : "#64748b";
  const border = dark ? "#3b4b63" : "#cbd5e1";
  const grid = dark ? "#263244" : "#e2e8f0";
  const next = { ...option, color: option.color ?? chartPalette, textStyle: { ...option.textStyle, color: text } };
  const themeComponent = (key, patch) => {
    const component = option[key];
    if (!component) return;
    next[key] = Array.isArray(component) ? component.map(patch) : patch(component);
  };
  for (const key of ["xAxis", "yAxis"]) {
    themeComponent(key, (axis) => ({
      ...axis,
      axisLabel: { ...axis.axisLabel, color: muted },
      axisLine: { ...axis.axisLine, lineStyle: { ...axis.axisLine?.lineStyle, color: border } },
      splitLine: { ...axis.splitLine, lineStyle: { ...axis.splitLine?.lineStyle, color: grid } },
    }));
  }
  themeComponent("title", (title) => ({ ...title, textStyle: { ...title.textStyle, color: text } }));
  themeComponent("legend", (legend) => ({ ...legend, textStyle: { ...legend.textStyle, color: text }, inactiveColor: muted }));
  themeComponent("tooltip", (tooltip) => ({
    ...tooltip,
    backgroundColor: dark ? "#1a2234" : "#ffffff",
    borderColor: border,
    textStyle: { ...tooltip.textStyle, color: text },
  }));
  themeComponent("visualMap", (visualMap) => ({ ...visualMap, textStyle: { ...visualMap.textStyle, color: text } }));
  return next;
}

/** Add a viewport to a stored figure, without changing its data, scales or category order. */
export function chartViewport(option, width, height, dark = false, { compact = false } = {}) {
  const grid = option.grid;
  if (!grid || Array.isArray(grid) || option.dataZoom) return option;
  const x = categoryAxis(option, "xAxis");
  const y = categoryAxis(option, "yAxis");
  const denseScatter = option.series?.some((series) => series.type === "scatter" && series.data?.length > 80);
  const xSlot = (x?.data ?? []).reduce(
    (slot, label) => Math.min(108, Math.max(slot, String(label).length * 9 + 8)),
    44,
  );
  const sliderBottomSpace = 30;
  const sliderRightSpace = 26;
  const yLabelWidth = y ? 88 : 42;
  const ySlot = 22;
  const xCapacity = (hasYSlider) => Math.max(2, Math.floor(
    (width - grid.left - grid.right - yLabelWidth - (hasYSlider ? sliderRightSpace : 0)) / xSlot,
  ));
  const yCapacity = (hasXSlider) => Math.max(2, Math.floor(
    (height - grid.top - grid.bottom - ySlot - (hasXSlider ? sliderBottomSpace : 0)) / ySlot,
  ));
  const xCount = x?.data.length ?? 0;
  const yCount = y?.data.length ?? 0;
  // A phone should show the whole time range: for a short categorical series, thin the tick
  // labels instead of adding a pan slider the reader has to discover before seeing the end.
  const compactFit = Boolean(compact && !denseScatter && x &&
    xCount > xCapacity(yCount > yCapacity(false)) && xCount <= 26);
  const hasY = denseScatter || yCount > yCapacity(compactFit ? false : xCount > xCapacity(false));
  const hasX = !compactFit && (denseScatter || xCount > xCapacity(hasY));
  if (!hasX && !hasY && !compactFit) return option;

  const bottom = option.visualMap ? 48 : option.legend ? 32 : 8;
  const view = {
    ...option,
    grid: {
      ...grid,
      bottom: grid.bottom + (hasX ? sliderBottomSpace : 0),
      right: grid.right + (hasY ? sliderRightSpace : 0),
    },
  };
  const zooms = [];
  for (const [axis, category, active, capacity] of [
    ["xAxis", x, hasX, xCapacity(hasY)],
    ["yAxis", y, hasY, yCapacity(hasX)],
  ]) {
    if (!active) continue;
    const horizontal = axis === "xAxis";
    zooms.push({
      id: "viewport-" + axis,
      type: "slider",
      [axis + "Index"]: 0,
      orient: horizontal ? "horizontal" : "vertical",
      ...(horizontal ? { bottom, height: 18 } : { right: 8, width: 18 }),
      // Clip in the renderer, not by filtering series; panning must not rescale the opposite axis.
      filterMode: "none",
      showDataShadow: false,
      showDetail: false,
      brushSelect: false,
      borderColor: dark ? "#3b4b63" : "#cbd5e1",
      backgroundColor: dark ? "#1a2234" : "#f0f3f7",
      fillerColor: dark ? "rgba(59, 130, 246, 0.45)" : "rgba(37, 99, 235, 0.28)",
      ...(category
        ? { startValue: 0, endValue: Math.min(category.data.length, capacity) - 1, minValueSpan: 1 }
        : { start: 0, end: 100 }),
    });
  }
  // Only sliders are `dataZoom`; a compact view thins labels instead and keeps the option lean.
  if (zooms.length) view.dataZoom = zooms;
  // A thinned categorical axis keeps "every other label" readable without hiding any data point.
  const tickStep = compactFit ? Math.max(0, Math.ceil(xCount / xCapacity(hasY)) - 1) : 0;
  for (const [key, axis, labelWidth] of [["xAxis", x, xSlot - 8], ["yAxis", y, yLabelWidth]]) {
    if (!axis) continue;
    const config = { ...axis, axisLabel: { ...axis.axisLabel, width: labelWidth, overflow: "truncate" } };
    if (key === "xAxis" && tickStep > 0) {
      config.axisLabel.interval = tickStep;
      config.axisLabel.hideOverlap = true;
    }
    view[key] = Array.isArray(option[key]) ? [config, ...option[key].slice(1)] : config;
  }
  // Keep the reserved legend row bounded even with many series.
  if (hasX && option.legend && !Array.isArray(option.legend)) view.legend = { ...option.legend, type: "scroll" };
  return view;
}

/** Turn point-value labels on or off without touching the immutable saved option or its data. */
export function chartPointValueLabels(option, showValues, dark = false) {
  if (!Array.isArray(option.series)) return option;
  const color = dark ? "#e2e8f0" : "#334155";
  const series = option.series.map((item) => {
    if (!["line", "bar", "scatter"].includes(item.type)) return item;
    return {
      ...item,
      // Line labels belong to symbols in ECharts; dense saved charts hide symbols by default.
      ...(item.type === "line" && showValues ? { showSymbol: true, showAllSymbol: true } : {}),
      label: {
        ...item.label,
        show: Boolean(showValues),
        position: item.type === "bar" ? "outside" : "top",
        color,
        fontSize: 11,
        // ECharts string templates keep the option structured-cloneable for viewport updates
        // and PNG export. Scatter labels show y, rather than the full [x, y] coordinate.
        formatter: item.type === "scatter" ? "{@[1]}" : "{c}",
      },
      labelLayout: { ...item.labelLayout, hideOverlap: true },
    };
  });
  return { ...option, series };
}

/** Change presentation only: keep saved cell coordinates, values and colour scale intact. */
export function heatmapDisplay(option, { full = false, showValues } = {}) {
  const x = categoryAxis(option, "xAxis"), y = categoryAxis(option, "yAxis");
  if (!x || !y || !option.series?.some(s => s.type === "heatmap")) return { option };
  const series = option.series.map(s => s.type !== "heatmap" ? s : {
    ...s,
    label: {
      ...s.label,
      show: showValues ?? s.label?.show ?? false,
      position: "inside",
      fontSize: 11,
      color: "#111827",
      textBorderColor: "#fff",
      textBorderWidth: 2,
    },
  });
  if (!full) return { option: { ...option, series } };

  const labelWidth = (data, min, max) => data.reduce((width, label) => {
    const text = String(label);
    const wide = text.replace(/[\x00-\x7F]/g, "").length;
    return Math.max(width, Math.min(max, (text.length - wide) * 7 + wide * 12 + 12));
  }, min);
  const xSlot = labelWidth(x.data, 48, 152);
  const yWidth = labelWidth(y.data, 72, 220);
  const grid = { left: yWidth + 38, right: 24, top: option.title ? 56 : 32, bottom: 88, containLabel: false };
  const axisWithLabels = (axis, saved, width) => {
    const config = { ...axis, axisLabel: { ...axis.axisLabel, interval: 0, width, overflow: "truncate" } };
    return Array.isArray(saved) ? [config, ...saved.slice(1)] : config;
  };
  const { dataZoom: _zoom, ...base } = option;
  return {
    option: { ...base, grid, series,
      xAxis: axisWithLabels({ ...x, nameGap: 32 }, option.xAxis, xSlot - 8),
      yAxis: axisWithLabels({ ...y, nameGap: yWidth + 16 }, option.yAxis, yWidth),
    },
    width: grid.left + grid.right + x.data.length * xSlot,
    height: Math.max(300, grid.top + grid.bottom + y.data.length * 24),
  };
}

export function chartPointRef(artifact, { componentType, seriesIndex, dataIndex }) {
  if (componentType !== "series" || !Number.isInteger(seriesIndex) || !Number.isInteger(dataIndex)) return null;
  const row = artifact.compiled?.point_rows?.[seriesIndex]?.[dataIndex];
  return Number.isInteger(row) && artifact.data?.rows?.[row] ? artifact.id + "#row=" + row : null;
}

/**
 * Capsule switch for one display option. `setOn` applies the change to the figure; the switch
 * only reflects the state, so bar/line points and heatmap cells share one control.
 */
function valueSwitch({ label, hint, name, isOn, setOn }) {
  const control = document.createElement("button");
  control.type = "button";
  control.className = "cc-switch";
  control.setAttribute("role", "switch");
  control.setAttribute("aria-label", name);
  control.title = hint;
  const text = document.createElement("span");
  text.className = "cc-switch-label";
  text.textContent = label;
  const track = document.createElement("span");
  track.className = "cc-switch-track";
  track.setAttribute("aria-hidden", "true");
  const knob = document.createElement("span");
  knob.className = "cc-switch-knob";
  track.append(knob);
  control.append(text, track);
  const reflect = () => {
    control.classList.toggle("on", isOn());
    control.setAttribute("aria-checked", String(isOn()));
  };
  control.onclick = () => {
    setOn(!isOn());
    reflect();
  };
  reflect();
  return control;
}

/** Restore saved figures close to the reading position. Live output bypasses this queue. */
export function createHistoryFigures(root, onSettle) {
  const controller = new AbortController();
  const { signal } = controller;
  const loaders = new Map();
  const ready = new Set();
  let active = 0;
  const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
    // Most recent turns come last in the transcript. Load those first on initial restore.
    for (const { target, isIntersecting } of entries.reverse()) {
      if (!loaders.has(target)) continue;
      if (isIntersecting) ready.add(target);
      else ready.delete(target);
    }
    drain();
  }, { root, rootMargin: "480px 0px" });

  function drain() {
    while (!signal.aborted && active < 3 && ready.size) {
      const slot = ready.values().next().value;
      ready.delete(slot);
      const load = loaders.get(slot);
      loaders.delete(slot);
      observer?.unobserve(slot);
      slot.onfocus = null;
      if (slot.isConnected) void run(slot, load);
    }
  }

  async function run(slot, load) {
    active++;
    slot.tabIndex = -1;
    slot.setAttribute("aria-busy", "true");
    slot.replaceChildren();
    try {
      await load(slot, signal);
    } catch {
      if (!signal.aborted) slot.textContent = "暂时无法加载，请查看正文与证据。";
    } finally {
      active--;
      if (!signal.aborted) {
        slot.style.minHeight = "";
        slot.removeAttribute("aria-busy");
        onSettle();
        drain();
      }
    }
  }

  function add(host, label, load, { prepend = false } = {}) {
    const slot = document.createElement("div");
    slot.style.minHeight = "360px";
    slot.tabIndex = 0;
    slot.setAttribute("role", "group");
    slot.setAttribute("aria-label", label);
    const hint = document.createElement("span");
    hint.className = "muted";
    hint.textContent = label + "…";
    slot.append(hint);
    if (prepend) host.prepend(slot);
    else host.append(slot);
    loaders.set(slot, load);
    slot.onfocus = () => { ready.add(slot); drain(); };
    if (observer) observer.observe(slot);
    else slot.onfocus();
  }

  function dispose() {
    controller.abort();
    observer?.disconnect();
    for (const slot of loaders.keys()) slot.onfocus = null;
    loaders.clear();
    ready.clear();
  }
  return { add, dispose };
}

/** The live turn and restored history share a single display order. Keep all
 * evidence available, but don't fetch the secondary figures until requested. */
export function answerFigures(host, task, { load, showPresentation, renderArtifactInto, renderBusinessReport, draftCanvas }) {
  const published = task.surface_id && ["running", "succeeded"].includes(task.status);
  const reports = [...new Set(task.business_results ?? [])].map(id => ({
    label: "分析结果", render: (slot, signal) => renderBusinessReport(slot, id, { signal }),
  }));
  const charts = [...new Set(task.artifacts ?? [])].map(id => ({
    label: "图表", render: (slot, signal) => renderArtifactInto(slot, id, { followBottom: false, signal }),
  }));
  const widget = host.querySelector(".answer-view");
  const figures = [...reports, ...charts];
  if (!published && !figures.length && !widget) return;

  const section = document.createElement("div");
  section.className = "answer-figures";
  host.insertBefore(section, host.querySelector(".task-process"));
  if (published) {
    // A live preview is already mounted. Promote it in place to preserve interaction state.
    if (host.querySelector("d4-analysis")) void showPresentation(host, task);
    else load(section, "交互视图", (slot, signal) => showPresentation(slot, task, null, signal));
  } else if (figures.length && (task.status === "succeeded" || !task.status)) {
    const primary = figures.shift();
    load(section, primary.label, primary.render);
  }

  const extraWidget = widget && (published || reports.length || charts.length);
  if (extraWidget) widget.open = false;
  if (figures.length || extraWidget) {
    const more = document.createElement("details");
    more.className = "answer-more";
    const label = document.createElement("summary");
    label.textContent = "其他视图 · " + (figures.length + (extraWidget ? 1 : 0));
    more.append(label);
    if (extraWidget) more.append(widget);
    more.ontoggle = () => {
      if (!more.open) return;
      more.ontoggle = null;
      for (const item of figures) load(more, item.label, item.render);
    };
    section.append(more);
  }
  // Keep citations and the complete original text, including all prose limitations.
  if (task.status !== "succeeded") return;
  for (const table of host.querySelectorAll(".answer-prose .table-scroll")) {
    const count = table.querySelectorAll("tbody tr").length;
    if (count < 5) continue;
    const fold = document.createElement("details");
    fold.className = "answer-more";
    const label = document.createElement("summary");
    label.textContent = "查看正文表格 · " + count + " 行";
    table.replaceWith(fold);
    fold.append(label, table);
  }
  if (!published && (charts.length || widget)) draftCanvas?.(section, task);
}

/** Chart UI is a rendering of immutable server artifacts. No client aggregation. */
export function createCharts({ api, state, authHeaders, escapeHtml, cellToString, openRef, openResult, refreshContext, openLineage }) {
  let activeExport = null;
  const $ = (id) => document.getElementById(id);
  const echartsLoader = { promise: null };
  function ensureEcharts() {
    if (window.echarts) return Promise.resolve(window.echarts);
    if (echartsLoader.promise) return echartsLoader.promise;
    echartsLoader.promise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/vendor/echarts.min.js";
      script.onload = () => resolve(window.echarts);
      script.onerror = () => {
        echartsLoader.promise = null;
        script.remove();
        reject(new Error("ECharts 加载失败（/vendor/echarts.min.js）"));
      };
      document.head.appendChild(script);
    });
    return echartsLoader.promise;
  }

  async function downloadFile(path, fallbackName) {
    const headers = authHeaders?.() ?? (state.token ? { authorization: "Bearer " + state.token } : {});
    const res = await fetch(path, { headers });
    if (!res.ok) throw new Error("HTTP " + res.status);
    // The server names the file (it carries the artifact id and title); fall back to our guess.
    const disposition = res.headers.get("content-disposition") || "";
    const match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    const name = match ? decodeURIComponent(match[1]) : fallbackName;
    const blob = await res.blob();
    saveBlob(blob, name);
  }

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function artifactTitle(artifact) {
    const spec = artifact.spec || {};
    if (spec.title) return spec.title;
    const summary = artifact.summary || {};
    return (summary.type || spec.type || "chart") + " · " + String((spec.result_id || "").slice(0, 12));
  }

  async function renderArtifactInto(host, artifactId, { followBottom = true, signal } = {}) {
    if (host.querySelector('[data-artifact="' + artifactId + '"]')) return;
    const holder = document.createElement("div");
    holder.className = "cc-note";
    holder.dataset.artifact = artifactId;
    holder.textContent = "加载图表 " + artifactId + "…";
    host.appendChild(holder);
    try {
      const { artifact } = await api("/v1/artifacts/" + artifactId, { signal });
      if (!host.isConnected || signal?.aborted) return;
      const messages = host.closest("#messages");
      const follow = followBottom && messages && messages.scrollHeight - messages.clientHeight - messages.scrollTop < 80;
      holder.replaceWith(buildChartCard(artifact, { animate: followBottom }));
      // History charts arrive asynchronously: stay at the newest turn only if the user
      // is still at the bottom, rather than pulling them away from earlier messages.
      if (follow) messages.scrollTop = messages.scrollHeight;
    } catch (error) {
      if (!signal?.aborted) holder.textContent = "图表加载失败: " + (error.message || String(error));
    }
  }

  function artifactTable(artifact, start = 0, limit = Infinity) {
    const data = artifact.data || { columns: [], rows: [] };
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    // Right-align numeric *types* but always display the exact value from the snapshot.
    const align = data.columns.map(column =>
      /^(?:(?:tiny|small|medium|big)?int(?:eger|[248])?|short|long(?:long)?|float[48]?|double|real|(?:new)?decimal|numeric)\b/i.test(column.type)
        ? ' class="numeric-cell"' : "");
    thead.innerHTML =
      "<tr>" + data.columns.map((column, i) => '<th scope="col"' + align[i] + ">" + escapeHtml(column.name) + "</th>").join("") + "</tr>";
    if (artifact.id) {
      const evidenceHead = document.createElement("th");
      evidenceHead.textContent = "证据";
      thead.firstElementChild.appendChild(evidenceHead);
    }
    table.appendChild(thead);
    const tbody = document.createElement("tbody");
    const rows = data.rows || [];
    const end = Math.min(rows.length, start + limit);
    // Evidence references must keep the zero-based row index in the original snapshot.
    for (let index = start; index < end; index++) {
      const row = rows[index];
      const tr = document.createElement("tr");
      tr.innerHTML = row.map((cell, i) => "<td" + (align[i] || "") + ">" + escapeHtml(cellToString(cell)) + "</td>").join("");
      if (artifact.id) {
        const cell = document.createElement("td");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ghost";
        button.textContent = "查看";
        button.setAttribute("aria-label", "查看第 " + (index + 1) + " 行的证据");
        button.onclick = () => openRef(artifact.id + "#row=" + index);
        cell.appendChild(button);
        tr.appendChild(cell);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    return table;
  }

  function populateChartTable(panel, artifact) {
    const pageSize = 50;
    const count = artifact.data?.rows?.length ?? 0;
    const pane = document.createElement("div");
    pane.className = "table-pan";
    pane.tabIndex = 0;
    pane.setAttribute("role", "region");
    pane.setAttribute("aria-label", artifactTitle(artifact));
    if (count <= pageSize) {
      pane.appendChild(artifactTable(artifact));
      panel.appendChild(pane);
      return;
    }
    const controls = document.createElement("div");
    controls.className = "table-pager";
    const range = document.createElement("span");
    range.className = "muted";
    range.setAttribute("role", "status");
    const previous = document.createElement("button");
    const next = document.createElement("button");
    previous.type = next.type = "button";
    previous.className = next.className = "ghost";
    previous.textContent = "上一页";
    next.textContent = "下一页";
    controls.append(previous, range, next);
    panel.append(controls, pane);
    let start = 0;
    let table;
    function renderPage() {
      const fresh = artifactTable(artifact, start, pageSize);
      if (table) table.replaceWith(fresh);
      else pane.appendChild(fresh);
      table = fresh;
      pane.scrollTop = 0;
      const end = Math.min(count, start + pageSize);
      range.textContent = (start + 1) + "–" + end + " / " + count + " 行";
      const focused = document.activeElement;
      previous.disabled = start === 0;
      next.disabled = end === count;
      if (previous.disabled && focused === previous) next.focus({ preventScroll: true });
      if (next.disabled && focused === next) previous.focus({ preventScroll: true });
    }
    previous.onclick = () => { start -= pageSize; renderPage(); };
    next.onclick = () => { start += pageSize; renderPage(); };
    renderPage();
  }

  function chartSources(artifact) {
    const source = artifact.source || {};
    const scope = artifact.spec?.scope || {};
    const panel = document.createElement("details");
    panel.className = "cc-sources";
    const label = document.createElement("summary");
    label.textContent = "口径与来源";
    panel.appendChild(label);

    const fields = document.createElement("dl");
    for (const [name, value] of [
      ["指标", scope.metric], ["统计对象", scope.population],
      ["时段", scope.window], ["基线", scope.baseline], ["粒度", scope.grain], ["口径依据", scope.definition_basis],
      ["时区", source.timezone], ["结果", source.result_id], [source.upload ? "导入时间" : "查询执行时间", source.executed_at],
      ["上传文件", source.upload?.filename], ["工作表", source.upload?.sheet],
      ["上游结果", source.lineage_v2?.parents.map(parent => parent.result_id).join("、") ?? source.lineage?.parent_result_id],
      ["数据性质", source.synthetic ? "含模拟数据" : ""],
    ]) {
      if (!value) continue;
      const term = document.createElement("dt");
      const detail = document.createElement("dd");
      term.textContent = name;
      detail.textContent = value;
      fields.append(term, detail);
    }
    panel.appendChild(fields);
    if (source.sql) {
      const query = document.createElement("pre");
      query.className = "sql-code";
      query.textContent = source.sql;
      panel.appendChild(query);
    }
    return panel;
  }

  function buildChartCard(artifact, { showLineage = false, animate = true } = {}) {
    const spec = artifact.spec || {};
    const summary = artifact.summary || {};
    const compiled = artifact.compiled || {};
    const card = document.createElement("div");
    card.className = "chart-card";
    card.dataset.artifact = artifact.id;

    const head = document.createElement("div");
    head.className = "cc-head";
    const period = spec.scope?.window;
    // The complete period definition, including SQL predicates, is in 口径与来源.
    const shortPeriod = period && period.length <= 40 && !/确认|[<>=]|\b(?:where|between)\b/i.test(period) ? period : "";
    const count = compiled.renderer === "table" && artifact.data?.rows
      ? artifact.data.rows.length + " 行" : summary.cells != null ? summary.cells + " 个数据点" : null;
    const meta = [shortPeriod, spec.unit, count]
      .filter(Boolean)
      .join(" · ");
    const heading = document.createElement("div");
    heading.className = "cc-heading";
    const title = document.createElement("span");
    title.className = "cc-title";
    title.textContent = artifactTitle(artifact);
    if (showLineage && openLineage) {
      const lineage = document.createElement("button");
      lineage.type = "button";
      lineage.className = "ghost cc-lineage";
      lineage.title = "查看此图的计算链路";
      lineage.setAttribute("aria-label", "查看「" + title.textContent + "」的计算链路");
      lineage.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M6 8.5v7m0 0c0-5 12 0 12-7"/></svg>';
      lineage.onclick = () => openLineage(artifact);
      title.append(lineage);
    }
    const metadata = document.createElement("span");
    metadata.className = "cc-meta";
    metadata.textContent = meta;
    heading.append(title);
    // The summary line always sits under the title, so cards in a two-column grid scan the same way.
    if (meta) heading.append(metadata);
    head.append(heading);
    card.appendChild(head);

    const option = compiled.option || {};
    const isHeatmap = spec.type === "heatmap" && Boolean(categoryAxis(option, "xAxis") && categoryAxis(option, "yAxis"));
    const plot = document.createElement("div");
    plot.className = "cc-plot";
    plot.setAttribute("role", "img");
    plot.setAttribute("aria-label", artifactTitle(artifact) + (meta ? "，" + meta : ""));
    const plotHost = isHeatmap ? document.createElement("div") : card;
    if (isHeatmap) {
      plotHost.className = "cc-heatmap-scroll";
      card.appendChild(plotHost);
    }
    plotHost.appendChild(plot);

    const actions = document.createElement("div");
    actions.className = "cc-actions";
    // Figure-specific controls (chart type, heatmap expansion) stay left; shared actions group right.
    const tools = document.createElement("div");
    tools.className = "cc-tools";
    actions.append(tools);
    card.appendChild(actions);
    const notes = [];
    if (summary.missing > 0) notes.push(summary.missing + " 个空格未画（缺失不是 0）");
    if (summary.clip) notes.push("颜色截断 " + summary.clip.kind + " = " + summary.clip.at);
    for (const warning of compiled.warnings || []) notes.push(warning);
    if (notes.length) {
      const note = document.createElement("div");
      note.className = "cc-note";
      note.textContent = notes.join(" · ");
      card.appendChild(note);
    }

    const csv = document.createElement("button");
    csv.type = "button";
    csv.className = "ghost";
    csv.textContent = "完整数据 CSV";
    csv.title = "下载此图表的数据快照，包含视口外的点";
    csv.onclick = () =>
      downloadFile("/v1/artifacts/" + artifact.id + "/data.csv", artifact.id + ".csv").catch((error) =>
        alert(error.message),
      );

    const tablePane = document.createElement("div");
    tablePane.className = "cc-table";
    tablePane.dataset.tablePanel = "";
    const zoom = document.createElement("button");
    zoom.type = "button";
    zoom.className = "ghost";
    zoom.textContent = "放大表格";
    zoom.setAttribute("aria-haspopup", "dialog");
    zoom.dataset.tableZoom = artifactTitle(artifact);
    csv.dataset.tableCsv = "";
    if (compiled.renderer === "table") {
      plot.style.display = "none";
      populateChartTable(tablePane, artifact);
      card.appendChild(tablePane);
      tools.append(zoom, csv);
      card.appendChild(chartSources(artifact));
      return card;
    }

    const trendFields = openResult && trendPreset(spec, option);
    if (trendFields) {
      const trend = document.createElement("button");
      trend.type = "button";
      trend.className = "ghost";
      trend.textContent = "圈选趋势";
      trend.title = "在完整结果中选择可加总的指标，比较相邻时段和分项变化";
      trend.onclick = () => openResult(spec.result_id, { trendFields });
      tools.append(trend);
    }

    // One export entry keeps the action row scannable: the format is picked inside the menu.
    const exportWrap = document.createElement("div");
    exportWrap.className = "cc-export";
    const exportButton = document.createElement("button");
    exportButton.type = "button";
    exportButton.className = "ghost";
    exportButton.textContent = "导出 ▾";
    exportButton.setAttribute("aria-expanded", "false");
    exportButton.title = "下载图表数据或图片";
    const exportMenu = document.createElement("div");
    exportMenu.className = "cc-export-menu";
    exportMenu.setAttribute("role", "group");
    exportMenu.setAttribute("aria-label", "导出图表");
    exportMenu.hidden = true;
    const closeExport = (restoreFocus = false) => {
      exportMenu.hidden = true;
      exportButton.setAttribute("aria-expanded", "false");
      if (activeExport === closeExport) activeExport = null;
      if (restoreFocus) exportButton.focus({ preventScroll: true });
    };
    exportButton.onclick = () => {
      if (!exportMenu.hidden) { closeExport(true); return; }
      activeExport?.();
      activeExport = closeExport;
      exportMenu.hidden = false;
      exportButton.setAttribute("aria-expanded", "true");
      exportButton.focus({ preventScroll: true });
    };
    exportMenu.addEventListener("click", (event) => {
      if (event.target.closest("button")) closeExport(true);
    });
    exportWrap.addEventListener("focusout", (event) => {
      if (!exportWrap.contains(event.relatedTarget)) closeExport();
    });
    exportWrap.addEventListener("keydown", (event) => {
      if (exportMenu.hidden || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeExport(true);
    });
    exportWrap.append(exportButton, exportMenu);
    exportMenu.append(csv);

    const tableButton = document.createElement("button");
    tableButton.type = "button";
    tableButton.className = "ghost";
    tableButton.textContent = "数据";
    tableButton.setAttribute("aria-expanded", "false");
    zoom.hidden = tablePane.hidden = true;
    tableButton.onclick = () => {
      if (!tablePane.firstChild) populateChartTable(tablePane, artifact);
      zoom.hidden = tablePane.hidden = !tablePane.hidden;
      tableButton.setAttribute("aria-expanded", String(!tablePane.hidden));
    };
    card.appendChild(tablePane);
    card.appendChild(chartSources(artifact));
    tools.append(tableButton, zoom);
    tools.appendChild(exportWrap);

    const refs = document.createElement("div");
    for (const item of summary.top || []) {
      const chip = document.createElement("button");
      chip.className = "ref-chip";
      chip.textContent = item.label;
      chip.title = item.ref;
      chip.onclick = () => openRef(item.ref);
      chip.dataset.ref = item.ref;
      refs.appendChild(chip);
    }
    card.appendChild(refs);
    const archive = document.createElement("button");
    archive.className = "ghost";
    archive.textContent = "归档";
    archive.title = "仅从工作清单隐藏，不删除数值证据或重置预算";
    archive.onclick = async () => {
      try {
        await api("/v1/artifacts/" + artifact.id + "/archive", {
          method: "POST",
          body: { archived: true },
        });
        archive.textContent = "已归档";
        archive.disabled = true;
        void refreshContext();
      } catch (error) {
        alert(error.message);
      }
    };
    tools.appendChild(archive);
    const yCount = categoryAxis(option, "yAxis")?.data.length ?? 0;
    const compactHeight = yCount > 6 ? Math.max(320, Math.min(460, yCount * 26 + 110)) : 300;
    plot.style.height = compactHeight + "px";
    const scrollHint = document.createElement("div");
    scrollHint.className = "cc-note";
    scrollHint.hidden = true;
    card.insertBefore(scrollHint, isHeatmap ? plotHost : actions);

    ensureEcharts()
      .then((echarts) => {
        if (!card.isConnected) return;
        let currentOption = option;
        let fullHeatmap = false;
        let showHeatmapValues = Boolean(option.series?.find(s => s.type === "heatmap")?.label?.show);
        let showPointValues = Boolean(option.series?.some((item) => ["line", "bar", "scatter"].includes(item.type) && item.label?.show));
        let heatmapView = isHeatmap ? heatmapDisplay(option, { showValues: showHeatmapValues }) : null;
        const motionPreference = matchMedia("(prefers-reduced-motion: reduce)");
        const chart = echarts.init(plot, null, { renderer: "svg" });
        chart.on("click", (event) => {
          const ref = chartPointRef(artifact, event);
          if (ref) void openRef(ref);
        });
        let viewportKey;
        const chosenRanges = new Map();
        chart.on("datazoom", (event) => {
          for (const { dataZoomId, start, end } of event.batch ?? [event]) {
            if (dataZoomId && Number.isFinite(start) && Number.isFinite(end)) {
              chosenRanges.set(dataZoomId, { start, end });
            }
          }
        });
        function applyViewport(force = false, entering = false) {
          const dark = document.documentElement.classList.contains("dark");
          const display = heatmapView?.option ?? currentOption;
          const labelled = isHeatmap ? display : chartPointValueLabels(display, showPointValues, dark);
          // A phone-width figure fits its whole range and thins ticks instead of hiding points.
          const compact = !isHeatmap && chart.getWidth() < 480;
          const view = fullHeatmap ? labelled : chartViewport(labelled, chart.getWidth(), chart.getHeight(), dark, { compact });
          const sliders = view.dataZoom?.filter((slider) => slider.id?.startsWith("viewport-")) ?? [];
          const key = JSON.stringify(sliders);
          if (!force && key === viewportKey) return;
          viewportKey = key;

          const next = chartAppearance(structuredClone(view), dark);
          next.animation = entering && animate && !motionPreference.matches && next.animation !== false;
          next.animationDuration = Math.min(next.animationDuration ?? 220, 220);
          for (const slider of next.dataZoom ?? []) {
            const range = chosenRanges.get(slider.id);
            if (!range) continue;
            delete slider.startValue;
            delete slider.endValue;
            Object.assign(slider, range);
          }
          chart.setOption(next, true);
          scrollHint.hidden = !fullHeatmap && sliders.length === 0;
          if (fullHeatmap) {
            scrollHint.textContent = `已展开全部 ${categoryAxis(display, "xAxis").data.length} 列 × ${yCount} 行；可上下左右滚动；下载 SVG 可保存整张图。`;
          } else if (sliders.length) {
            const direction = sliders.length === 2 ? "下方和右侧" : sliders[0].orient === "vertical" ? "右侧" : "下方";
            scrollHint.textContent = `拖动${direction}滑条浏览数据，拖动滑条两端可调整显示范围。`;
          }
        }
        applyViewport(true, true);
        if (isHeatmap) {
          const heatmapTools = document.createElement("div");
          heatmapTools.className = "cc-actions cc-heatmap-actions";
          const expand = document.createElement("button");
          expand.type = "button";
          expand.className = "ghost";
          expand.textContent = "展开全图";
          const reflect = () => expand.setAttribute("aria-pressed", String(fullHeatmap));
          const updateHeatmap = () => {
            heatmapView = heatmapDisplay(option, { full: fullHeatmap, showValues: showHeatmapValues });
            plot.style.minWidth = fullHeatmap ? heatmapView.width + "px" : "";
            plot.style.height = (fullHeatmap ? heatmapView.height : compactHeight) + "px";
            plotHost.classList.toggle("expanded", fullHeatmap);
            plotHost.tabIndex = fullHeatmap ? 0 : -1;
            if (fullHeatmap) {
              plotHost.setAttribute("role", "region");
              plotHost.setAttribute("aria-label", "完整热力图，可滚动查看");
            } else {
              plotHost.removeAttribute("role");
              plotHost.removeAttribute("aria-label");
              plotHost.scrollLeft = plotHost.scrollTop = 0;
            }
            chart.resize();
            applyViewport(true);
            reflect();
          };
          expand.onclick = () => { fullHeatmap = !fullHeatmap; updateHeatmap(); };
          reflect();
          heatmapTools.append(expand);
          card.insertBefore(heatmapTools, scrollHint);
          head.append(valueSwitch({
            label: "数值",
            hint: "显示或隐藏格内数值",
            name: "格内数值",
            isOn: () => showHeatmapValues,
            setOn: (on) => { showHeatmapValues = on; updateHeatmap(); },
          }));
        } else if (option.series?.some((item) => ["line", "bar", "scatter"].includes(item.type))) {
          head.append(valueSwitch({
            label: "数值",
            hint: "显示或隐藏数据点数值；密集标签会自动避让",
            name: "数据点数值",
            isOn: () => showPointValues,
            setOn: (on) => { showPointValues = on; applyViewport(true); },
          }));
        }
        for (const chip of refs.children) {
          chip.onmouseenter = () => {
            const match = chip.dataset.ref.match(/#cell\[(.*)\]/);
            if (!match) return;
            const pairs = Object.fromEntries(
              match[1].split(",").map((p) => {
                const at = p.indexOf("=");
                return [decodeURIComponent(p.slice(0, at)), decodeURIComponent(p.slice(at + 1))];
              }),
            );
            const option = chart.getOption();
            const xIndex = option.xAxis?.[0]?.data?.indexOf(pairs[spec.x?.field]) ?? -1;
            const yIndex = option.yAxis?.[0]?.data?.indexOf(pairs[spec.y?.field]) ?? -1;
            const outsideWindow = (axis, index) => option.dataZoom?.some(({ id, startValue, endValue }) =>
              id === "viewport-" + axis && (index < startValue || index > endValue),
            );
            if (xIndex < 0 || outsideWindow("xAxis", xIndex) || (yIndex >= 0 && outsideWindow("yAxis", yIndex))) return;
            const seriesNames = option.series?.map((s) => s.name) ?? [];
            const seriesIndex = spec.series ? seriesNames.indexOf(pairs[spec.series.field]) : 0;
            const dataIndex = spec.type === "heatmap"
              ? option.series[0].data.findIndex(([x, y]) => x === xIndex && y === yIndex)
              : xIndex;
            if (dataIndex >= 0 && seriesIndex >= 0) {
              chart.dispatchAction({
                type: "highlight",
                seriesIndex,
                dataIndex,
              });
              chart.dispatchAction({ type: "showTip", seriesIndex, dataIndex });
            }
          };
          chip.onmouseleave = () => {
            chart.dispatchAction({ type: "downplay" });
            chart.dispatchAction({ type: "hideTip" });
          };
        }
        const resize = new ResizeObserver(() => {
          chart.resize();
          applyViewport();
        });
        resize.observe(plot);
        const refreshAppearance = () => {
          const zoomBefore = chart.getOption().dataZoom ?? [];
          applyViewport(true);
          // The normal viewport ranges already survive via chosenRanges.
          const savedRanges = zoomBefore.flatMap(({ id, start, end }, dataZoomIndex) =>
            id?.startsWith("viewport-") ? [] : [{ dataZoomIndex, start, end }],
          );
          if (savedRanges.length) chart.dispatchAction({ type: "dataZoom", batch: savedRanges });
        };
        const theme = new MutationObserver(refreshAppearance);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
        motionPreference.addEventListener("change", refreshAppearance);
        const removal = new MutationObserver(() => {
          if (card.isConnected) return;
          closeExport();
          resize.disconnect();
          theme.disconnect();
          motionPreference.removeEventListener("change", refreshAppearance);
          removal.disconnect();
          chart.dispose();
        });
        removal.observe(document.body, { childList: true, subtree: true });

        const svg = document.createElement("button");
        svg.type = "button";
        svg.className = "ghost";
        svg.textContent = "下载 SVG";
        svg.onclick = async () => {
          try {
            await api("/v1/artifacts/" + artifact.id + "/export-action", { method: "POST", body: { format: "svg" } });
            // Finish animations before copying the displayed labels and zoom window.
            chart.getDataURL({ type: "svg" });
            const svgRoot = plot.querySelector("svg")?.cloneNode(true);
            if (!svgRoot) throw new Error("图表尚未渲染完成，请稍后重试");
            // SVG rendering ignores getDataURL's canvas backgroundColor option. Add a real
            // background so light labels remain readable in a downloaded dark-mode chart.
            const background = document.createElementNS("http://www.w3.org/2000/svg", "rect");
            background.setAttribute("width", "100%");
            background.setAttribute("height", "100%");
            background.setAttribute("fill", document.documentElement.classList.contains("dark") ? "#111827" : "#ffffff");
            svgRoot.prepend(background);
            const svgText = new XMLSerializer().serializeToString(svgRoot);
            saveBlob(new Blob([svgText], { type: "image/svg+xml;charset=utf-8" }), artifact.id + ".svg");
          } catch (error) {
            alert(error.message);
          }
        };
        const png = document.createElement("button");
        png.type = "button";
        png.className = "ghost";
        png.textContent = "下载 PNG";
        png.onclick = () => {
          const snapshot = chart.getOption();
          const width = chart.getWidth();
          const height = chart.getHeight();
          // Expanded figures can be much larger than the visible card. Keep canvas allocation bounded.
          const ratio = Math.min(2, 8192 / width, 8192 / height, Math.sqrt(16_000_000 / (width * height)));
          if (ratio < 1) {
            alert("全图尺寸过大，无法导出 PNG。请下载 SVG，或关闭「展开全图」后再导出当前视图。");
            return;
          }
          return api("/v1/artifacts/" + artifact.id + "/export-action", { method: "POST", body: { format: "png" } })
            .then(() => pngFromOption(snapshot, artifact.id, width, height, ratio, document.documentElement.classList.contains("dark")))
            .catch((error) => alert(error.message));
        };
        exportMenu.append(svg, png);

        // Stored alternates: switching figure type is a UI action, not another model/tool call.
        const usable = [{ type: spec.type, option }].concat(artifact.alternates || []);
        const toggle = document.createElement("span");
        toggle.className = "cc-seg";
        toggle.setAttribute("role", "group");
        toggle.setAttribute("aria-label", "图表类型");
        for (const alternate of usable) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "ghost";
          button.setAttribute("aria-pressed", String(alternate.type === spec.type));
          button.textContent = alternate.type === "bar" ? "柱状" : alternate.type === "line" ? "折线" : alternate.type;
          button.onclick = () => {
            currentOption = alternate.option ?? {};
            applyViewport(true);
            for (const other of toggle.children) other.setAttribute("aria-pressed", String(other === button));
          };
          toggle.appendChild(button);
        }
        if (toggle.childElementCount > 1) actions.insertBefore(toggle, tools);
      })
      .catch((error) => {
        plot.innerHTML = '<div class="cc-note">' + escapeHtml(error.message) + "</div>";
      });

    return card;
  }

  /** Draw the current figure and its visible range with the canvas renderer for PNG. */
  async function pngFromOption(option, id, width, height, ratio, dark = false) {
    const echarts = await ensureEcharts();
    const holder = document.createElement("div");
    holder.style.cssText = "position:absolute;left:-99999px;top:0";
    document.body.appendChild(holder);
    let chart;
    try {
      chart = echarts.init(holder, null, { renderer: "canvas", width, height });
      chart.setOption({ ...structuredClone(option), animation: false }, true);
      const url = chart.getDataURL({
        type: "png",
        pixelRatio: ratio,
        backgroundColor: dark ? "#111827" : "#ffffff",
      });
      const blob = await (await fetch(url)).blob();
      saveBlob(blob, id + ".png");
    } finally {
      chart?.dispose();
      holder.remove();
    }
  }

  return { downloadFile, artifactTable, buildChartCard, renderArtifactInto, ensureEcharts };
}
