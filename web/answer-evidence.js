// Recognise SQL fences only. Ordinary prose and its important caveats always stay visible.
const sqlLanguages = new Set(["sql", "mysql", "postgres", "postgresql", "sqlite", "doris", "starrocks", "hive", "spark"]);
export function splitAnswerEvidence(source) {
  const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
  const prose = [], sql = [], views = [], copy = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})([^`~]*)$/.exec(lines[i]);
    if (!open) { prose.push(lines[i]); copy.push(lines[i]); continue; }
    const block = [lines[i]], code = [], lang = open[2].trim().toLowerCase().split(/\s+/)[0];
    const close = new RegExp("^ {0,3}" + open[1][0] + "{" + open[1].length + ",}\\s*$");
    for (i++; i < lines.length; i++) {
      block.push(lines[i]);
      if (close.test(lines[i])) break;
      code.push(lines[i]);
    }
    const isSql = sqlLanguages.has(lang) || (!lang && /^\s*(select|with|show|describe|desc|explain)\b/i.test(code.join("\n")));
    if (lang === "d4t4-view") {
      if (i < lines.length) views.push(code.join("\n"));
    } else {
      const content = block.join("\n");
      (isSql ? sql : prose).push(content);
      copy.push(content);
    }
  }
  return { answer: prose.join("\n").trim(), sql, copy: copy.join("\n").trim(), view: views.length === 1 ? views[0] : undefined };
}

/** No model HTML is trusted; renderMarkdown must escape its inputs. Original text remains copyable. */
export function renderAnswer(node, source, { renderMarkdown, renderView, status = "succeeded", saveSql, error }) {
  const parts = splitAnswerEvidence(source);
  node.replaceChildren();
  node.className = "text final";
  if (status !== "succeeded") {
    const label = document.createElement("p"); label.className = "answer-partial";
    label.textContent = error?.code === "ANALYSIS_REVIEW_REQUIRED" ? "以下数值尚未核实，请查看回答末尾的核对说明。" : "未完成的分析 · 以下内容可能不完整"; node.append(label);
  }
  if (parts.answer) {
    const prose = document.createElement("div"); prose.className = "answer-prose";
    prose.innerHTML = renderMarkdown(parts.answer);
    // Preserve the opening paragraph marker independently of the answer's typography.
    const lead = prose.querySelector("p");
    if (lead) lead.classList.add("answer-lead");
    node.append(prose);
  }
  const skip = document.createElement("button");
  skip.type = "button";
  skip.className = "skip-compose";
  skip.textContent = "跳到追问";
  skip.onclick = () => document.getElementById("goal").focus();
  node.append(skip);
  if (status === "succeeded" && parts.view && renderView) {
    const view = renderView(parts.view, parts.answer);
    if (view) node.append(view);
  }
  if (parts.sql.length) {
    const details = document.createElement("details"); details.className = "answer-sql";
    const summary = document.createElement("summary"); summary.textContent = "查看 SQL 依据";
    const content = document.createElement("div"); content.innerHTML = renderMarkdown(parts.sql.join("\n\n"));
    details.append(summary, content);
    if (saveSql) for (const fence of parts.sql) {
      const lines = fence.split("\n");
      const opening = lines.shift().trimStart().match(/^(`{3,}|~{3,})/)[0];
      if (new RegExp("^ {0,3}" + opening[0] + "{" + opening.length + ",}\\s*$").test(lines.at(-1))) lines.pop();
      const sql = lines.join("\n").trim();
      if (sql) details.append(saveSqlButton(() => saveSql(sql)));
    }
    node.append(details);
  }
  return node;
}

function saveSqlButton(action) {
  const button = document.createElement("button"); button.type = "button"; button.className = "ghost";
  button.textContent = "保存到 SQL 库"; button.onclick = action;
  return button;
}

/** Use the same display name in the answer, evidence list and command palette. */
export function resultCatalog(results, turns, viewLabels = new Map()) {
  const byTask = new Map(turns.map(({ id, goal }, index) => [id, "第 " + (index + 1) + " 问 · " + goal.trim().replace(/\s+/g, " ").slice(0, 60)]));
  const groups = new Map(), names = new Map();
  for (const result of results) {
    const group = byTask.get(result.taskId) || "其他查询";
    if (!groups.has(group)) groups.set(group, []);
    const list = groups.get(group);
    const fields = result.columns?.slice(0, 3).map(column => column.name).join("、");
    const name = result.label?.trim() || viewLabels.get(result.taskId)?.get(result.id) || fields || "查询结果";
    list.push(result);
    names.set(result.id, { group, name: list.length + " · " + name, uploaded: Boolean(result.upload) });
  }
  return { groups, names };
}

export function labelEvidence(root, names) {
  for (const row of root.querySelectorAll(".evidence-result[data-result-id]")) {
    const entry = names.get(row.dataset.resultId);
    if (!entry) continue;
    const caption = row.querySelector(".evidence-result-name");
    caption.textContent = entry.name;
    caption.title = entry.group + " · " + entry.name;
    // A later turn may cite a table imported by an earlier turn.
    if (entry.uploaded) row.querySelector(".save-result-sql")?.remove();
    for (const button of row.querySelectorAll("button")) {
      button.setAttribute("aria-label", button.textContent + " · " + entry.name);
    }
  }
}

export function attachResultEvidence(host, resultIds, openResult, { glossaryHits, saveResult, plan, review, files, download, attachments } = {}) {
  if (files?.length && download && !host.querySelector(".calculation-files")) {
    const group = document.createElement("div"); group.className = "calculation-files evidence-results";
    for (const file of files) {
      const button = document.createElement("button"); button.type = "button"; button.className = "evidence-action";
      const label = (file.synthetic ? "下载模拟结果 · " : "下载计算结果 · ") + file.filename;
      button.textContent = label;
      button.onclick = async () => {
        button.disabled = true;
        try { await download(file); button.textContent = label; }
        catch { button.textContent = "下载失败，请检查会话授权后重试 · " + file.filename; }
        finally { button.disabled = false; }
      };
      group.append(button);
    }
    host.append(group);
  }
  if ((!resultIds?.length && !glossaryHits?.length && !plan) || host.querySelector(".task-result-evidence")) return;
  const details = document.createElement("details"); details.className = "task-result-evidence";
  const summary = document.createElement("summary");
  summary.textContent = plan ? "查看分析口径与依据" : "查看数据依据 · " + new Set(resultIds ?? []).size + " 份结果";
  details.append(summary);
  if (plan) {
    const scope = document.createElement("p");
    scope.textContent = plan.scope_status === "ready"
      ? [plan.metric, plan.population, plan.window, plan.baseline && "基线 " + plan.baseline, plan.grain].filter(Boolean).join(" · ")
      : "统计口径待确认。";
    details.append(scope);
  }
  for (const limitation of review?.limitations ?? []) {
    const line = document.createElement("p");
    line.textContent = "结论限制 · " + limitation;
    details.append(line);
  }
  if (resultIds?.length) {
    const note = document.createElement("p"); note.textContent = "可查看已保存的数据和来源详情，包括上传文件或实际执行的 SQL。";
    details.append(note);
  }
  for (const hit of glossaryHits ?? []) {
    const line = document.createElement("p"); line.className = "glossary-hit";
    line.textContent = `命中术语：${hit.matched} → ${hit.definition}${hit.expression ? " · " + hit.expression : ""}`;
    details.append(line);
  }
  const list = document.createElement("div"); list.className = "evidence-results";
  const uploaded = new Set(attachments?.flatMap(file => file.results ?? []));
  [...new Set(resultIds ?? [])].forEach((id, index) => {
    const row = document.createElement("div"); row.className = "evidence-result";
    row.setAttribute("data-result-id", id);
    const name = document.createElement("span"); name.className = "evidence-result-name"; name.textContent = "结果 " + (index + 1); name.title = id;
    const open = document.createElement("button"); open.type = "button"; open.className = "evidence-action"; open.textContent = "查看数据";
    open.setAttribute("aria-label", "查看结果 " + (index + 1) + " 的数据"); open.onclick = () => openResult(id);
    row.append(name, open);
    if (saveResult && !uploaded.has(id)) {
      const save = saveSqlButton(() => saveResult(id)); save.className = "evidence-action save-result-sql";
      save.setAttribute("aria-label", "保存结果 " + (index + 1) + " 的 SQL 到 SQL 库"); row.append(save);
    }
    list.append(row);
  });
  if (list.children.length) details.append(list);
  host.append(details);
}
