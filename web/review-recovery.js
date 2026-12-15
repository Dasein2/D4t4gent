// The final evidence gate has already compared the references. No numerical inference in the client.
const repairs = {
  answer_changed: "自动补引时正文也被改动了，为避免改变结论，保留了原回答。",
  citation_placement_changed: "自动补引改变了引用和结论的对应位置，未采用修改。",
  refs_mismatch: "自动补引后仍有引用对不上，保留了原回答。",
  no_final_answer: "自动复核未返回完整回答，保留了原回答。",
  turn_limit: "本轮剩余步骤不足，未能自动补全引用。",
};

export function describeCell(ref, task, problem) {
  const [id, address] = ref.split("#");
  const at = /^row=(\d+)(?:&col=(\d+))?$/.exec(address);
  const chart = id.startsWith("art_");
  const index = (chart ? task.artifacts : task.results)?.indexOf(id) ?? -1;
  const label = (chart ? "图表" : "结果") + (index < 0 ? " …" + id.slice(-6) : " " + (index + 1));
  const column = problem.fields?.[ref] || (at?.[2] != null ? "第 " + (Number(at[2]) + 1) + " 列" : "");
  return [label, at ? `第 ${Number(at[1]) + 1} 行` : "数据点", column].filter(Boolean).join(" · ");
}

function el(tag, css, text) {
  const node = document.createElement(tag);
  node.className = css;
  node.textContent = text ?? "";
  return node;
}
function action(label, css, run) {
  const button = el("button", css, label);
  button.type = "button";
  button.onclick = run;
  return button;
}

export function attachTaskRecovery(box, task, { openResult, recover, switchModel }) {
  const { error } = task;
  const results = task.recovery_results ?? task.results ?? [];
  if (error.retryable === false || !["incomplete", "failed"].includes(task.status)) return;
  const choices = el("div", "review-choices");
  const note = el("div", "review-feedback");
  note.setAttribute("role", "status");
  function add(label, run) {
    choices.append(action(label, "ghost", async event => {
      if (run === switchModel) event.stopPropagation();
      try { note.textContent = await run(event.currentTarget) || ""; }
      catch { note.textContent = "操作未完成，请检查会话和数据是否仍然可用。"; }
    }));
  }
  if (results.length && task.context?.recovery !== "verify") {
    const label = error.code === "VIEW_INCOMPLETE" ? "重新生成图表"
      : error.code === "COMPUTATION_INCOMPLETE" ? "重试计算" : "从已存结果继续";
    add(label, () => recover(task, "continue"));
    add("查看结果表", async () => { await openResult(results.at(-1)); });
    box.append(el("div", "review-scope", "已保存 " + results.length + " 份结果。继续时会调用模型，仅使用会话中已存的数据。"));
  }
  if (error.category === "model") add("切换模型", switchModel);
  add(error.category === "source" ? "修改查询条件" : "编辑原问题", () => recover(task, "draft"));
  box.append(choices, note);
}

export function attachReviewRecovery(box, task, { openRef, recover }) {
  const problem = task.error.review;
  const plan = task.analysis_plan;
  const scope = [plan?.metric, plan?.population, plan?.window, plan?.grain, plan?.baseline && "基线：" + plan.baseline].filter(Boolean).join(" · ");
  box.classList.add("review-recovery");
  if (scope) box.append(el("div", "review-scope", "原口径：" + scope));
  for (const [title, refs] of [["已核对，正文漏引", problem?.missing], ["正文引用，未核对", problem?.extra]]) {
    if (!refs?.length) continue;
    const row = el("div", "review-diff");
    row.append(el("span", "review-diff-label", title));
    const links = el("div", "review-cells");
    const more = el("details", "review-more");
    if (refs.length > 3) more.append(el("summary", "", "另有 " + (refs.length - 3) + " 处"));
    refs.forEach((ref, i) => {
      const link = action(describeCell(ref, task, problem), "ghost review-cell", () => openRef(ref));
      link.title = "查看数值来源 · " + ref;
      (i < 3 ? links : more).append(link);
    });
    if (refs.length > 3) links.append(more);
    row.append(links); box.append(row);
  }
  if (problem?.extra_count > problem?.extra?.length) box.append(el("div", "review-scope", "仅列出部分引用，其余见技术详情。"));
  if (repairs[problem?.repair]) box.append(el("div", "review-scope", repairs[problem.repair]));
  if (!task.id || !task.answer || plan?.scope_status !== "ready") return;
  const choices = el("div", "review-choices");
  const note = el("div", "review-feedback");
  note.setAttribute("role", "status");
  const canVerify = Boolean(task.results?.length || task.artifacts?.length || task.analysis_review?.refs?.length);
  const confirm = el("div", "review-confirm");
  confirm.hidden = true;
  const start = mode => {
    const issue = recover(task, mode);
    note.textContent = issue || "";
    if (!issue) { confirm.hidden = true; recalculate.setAttribute("aria-expanded", "false"); }
  };
  if (canVerify) {
    const verify = action("仅核对已存结果", "primary", () => start("verify"));
    verify.title = "使用模型核对原回答的证据，不查询源数据库";
    choices.append(verify);
  }
  const recalculate = action("按原口径重算", canVerify ? "ghost" : "primary", () => {
    confirm.hidden = !confirm.hidden;
    recalculate.setAttribute("aria-expanded", String(!confirm.hidden));
    if (!confirm.hidden) confirm.querySelector("button").focus({ preventScroll: true });
  });
  recalculate.setAttribute("aria-expanded", "false");
  choices.append(recalculate, action("修改口径再问", "ghost", () => {
    note.textContent = recover(task, "edit") || "原问题已放入输入框，请补充新口径后发送。";
  }));
  confirm.append(el("span", "", "重算会新建一轮分析，可能重新查询数据库并消耗查询额度。"),
    action("确认重算", "primary", () => start("recalculate")),
    action("取消", "ghost", () => { confirm.hidden = true; recalculate.setAttribute("aria-expanded", "false"); recalculate.focus(); }));
  box.append(choices, confirm, note);
}
