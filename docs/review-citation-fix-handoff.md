# 分析复核失败修复与任务错误分类交接文档

日期：2026-12-04
状态：代码已改完，类型检查通过；测试有 1 条断言需要更新；界面没有在浏览器里验证；没有提交；没有部署。
项目目录：D:/知识库/pi-learning/data-agent

## 1. 现象与根因

现象：任务的五步工具调用（ask_user、analysis_plan、result_transform、result_read、analysis_review）全部成功，界面却显示「分析未完成」，没有答案，只有一行原生报错：ANALYSIS_REVIEW_REQUIRED: The final answer must cite the same saved values checked by analysis_review.

根因有三层：

1. 提示词要求把复核过的 ref 写成 bare result token，模型理解成只写结果 id，漏掉 #row=0&col=0 后缀。
2. analysisAnswerIssue 要求答案引用的 ref 集合与 analysis_review 登记的集合完全相等。只写 res_xxx 匹配不上正则，被当作没有引用。
3. 不一致时 runtime.ts 直接删除答案并把任务记为 incomplete。答案其实已经写完，只是用户看不到。

另一个模型在 39.170.26.156 服务器上做过只读排查，结论是登记了 6 个 ref，答案只带了 5 个完整 ref，缺的一个写成了裸结果 id。这组数字是转述，本地只核对了代码逻辑，没有登录服务器验证。

没有处理的缺口：检查只比对引用集合，不检查答案里没带引用的数字，例如会话数、平均值、状态分布。这是独立改动，不要和本次混在一起。

## 2. 修复设计

1. 预防。提示词和复核工具描述改成要求写完整 ref，给出示例 res_abc12345#row=0&col=1，说明结果 id 单独出现不算引用。
2. 自动补全。答案里只写了结果 id，而且该 id 在复核登记里恰好只剩一个未被引用的单元格时，服务端补成完整 ref。同一个 id 对应多个单元格时不补，避免张冠李戴。
3. 重写兜底。补全后仍不一致，运行时追加一轮修复提示，只允许补引用，不改结论，不重跑查询。剩余轮数不够时不触发。修复轮失败时保留第一轮的完整答案。
4. 保留答案。两轮后仍不通过，不再删除答案。任务状态仍是 incomplete，答案保留，界面标成「未通过数值核对」。只有口径未确认这一类才清空答案。
5. 错误分类。任务结束时统一把错误码映射成类别、中文标题和处理建议。前端先显示标题和建议，原始错误码折叠进「技术详情」。

类别共七种：evidence、scope、budget、model、source、interrupted、internal。未知错误码归为 internal，所以不会再出现裸报错。

## 3. 改动清单

src/agent/analysis-workflow.ts
- 新增 completeAnswerRefs、checkAnalysisAnswer、answerRepairPrompt。
- analysisAnswerIssue 保留，内部转调 checkAnalysisAnswer，旧调用方不受影响。
- 复核工具描述和 descriptiveGuide 里的 bare token 措辞改成完整 ref 并带示例。

src/agent/prompts.ts
- Evidence 一节改成必须写完整 ref，带 #row 和 &col 后缀。

src/agent/runtime.ts
- TaskRecord.error 的类型改为 TaskErrorInfo。
- runTask 把 prompt 调用抽成 runPrompt。新增 citationRepair，首轮结束后判断是否追加修复轮，并发布 CITATION_REPAIR 通知事件。
- 终态判定改用 checkAnalysisAnswer。scope 类清空答案；其余类保留补全后的答案，错误码为 ANALYSIS_REVIEW_REQUIRED，message 里列出缺失和未核对的 ref。
- message_end 里保存的答案和 answer_ready 广播的都是补全后的文本。
- finishTask 统一调用 describeTaskError。

src/agent/task-errors.ts（新文件）
- describeTaskError 先查精确码表，再按前缀规则匹配，最后归为 internal。前缀规则覆盖 SQL_、RESULT_、DATASET_、WORKSPACE_、CHART_、ARTIFACT_、DIAGRAM_、SESSION_、CONNECTION_、SSH_、RECONNECT_。

src/agent/history.ts
- 服务重启恢复任务时的 SERVICE_RESTARTED 也经过 describeTaskError。

web/answer-evidence.js
- renderAnswer 增加 error 参数。错误码是 ANALYSIS_REVIEW_REQUIRED 时，顶部标签改为「未通过数值核对」。

web/index.html
- 新增 taskErrorNote 和 .task-error 样式，显示标题、建议和折叠的技术详情。实时事件和历史回放两处都已接入。

## 4. 当前状态与验证结果

- npm run check（tsc）通过。
- node --check web/answer-evidence.js 通过。
- tests/grounded-clarification.test.ts 共 4 条，3 条通过，postgres 一条失败。mysql、doris、starrocks 没有走到复核分支，所以通过。
- 失败位置是该文件第 191 行，断言复核失败任务的 answer 为 undefined。新行为会保留答案，实际值是「已收到。」。这是旧行为的断言，不是新代码的缺陷。
- 完整测试集 npm test 没有跑过。
- 界面没有在浏览器里看过。ego-browser 在这台机器上起不来：PATH 里的 ego-browser 是指向 WSL 路径的包装脚本，Windows 侧找不到 ego-browser.exe。需要先安装 ego lite（安装包见 https://lite.ego.app/ ），或改用别的浏览器验证。
- 本地服务没有成功启动过，8787 端口没有监听。npm run dev 启动过一次，被中断。

## 5. 待办（按顺序）

1. 更新旧断言。tests/grounded-clarification.test.ts 第 187 到 193 行的 skipped 任务，改为检查：status 是 incomplete；error.code 是 ANALYSIS_REVIEW_REQUIRED；error.category 是 evidence；error.title 非空；answer 保留且非空。后面两条不要改：不应出现 answer_ready，也不应出现 message_delta。修复轮会让这个任务多一次模型调用，模拟模型对修复提示仍回答「已收到。」，所以仍然不通过。如果测试里有对 providerCalls 数量的断言，要同步调整。
2. 补单元测试。
   - completeAnswerRefs：唯一对应时补全；同一个 id 对应多个未引用单元格时不补；已写完整的不动；同一个 id 出现多次只补第一处。
   - checkAnalysisAnswer：scope、no_review、refs_mismatch（分别覆盖 missing 和 extra）、ok 四种结果。
   - describeTaskError：精确码、前缀规则、未知码归为 internal。
3. 补端到端测试。
   - 首轮答案只写裸结果 id，应自动补全，任务 succeeded。
   - 首轮漏引用，修复轮补上后 succeeded，并发布 CITATION_REPAIR 通知。
   - 两轮都不对，任务 incomplete，答案保留。
   - 剩余轮数不足时不触发修复轮。
4. 浏览器验证。构造一个 incomplete 且错误码为 ANALYSIS_REVIEW_REQUIRED 的任务，分别看实时流和历史回放：答案顶部的「未通过数值核对」标签、.task-error 卡片、技术详情折叠、暗色主题。同时确认前端对 CITATION_REPAIR 通知事件没有专门处理，不会弹出原生提示。
5. 历史任务兼容。旧任务记录里的 error 没有 category 和 title，taskErrorNote 会退回通用标题。可选改进：读取历史任务时，对缺字段的 error 调用 describeTaskError 补齐。
6. 图表卡片布局，这是更早的一次改动，同样没有提交。
   - web/charts.js 和 web/index.html：删掉了图表工具栏里重复的「计算链路」，「数值」改成卡片右上角的胶囊开关，柱状和折线改成靠左的分段按钮。只检查过 charts.js 语法，没有看过实际效果。
   - 图表工作台里的单图卡片因此没有了单图计算链路入口。可以在卡片标题旁加一个小图标。charts.js 的 openLineage 参数现在没有用处，web/index.html 约第 1011 行还在传入，可以一并清理。
7. 提交与部署。当前分支是 main，本次改动全部未提交。工作区在本次之前就有未提交的 web/chat-composer.js、web/diagrams.js、web/index.html 改动，另有 #2.txt 和一份 docs 下的规范文档。提交前先用 git diff 分清哪些属于本次，不要整体 add。部署到 39.170.26.156 需要用户确认，不要擅自操作。

## 6. 已知风险与未处理项

- 修复轮复用了 settledResolve 机制，首轮结束时的 finally 会把它清掉，修复轮里重新赋值。取消或超时发生在修复轮时，应按原有分支判为 cancelled 或 failed，这条路径没有专门测过。
- 修复轮最多多一次模型调用，用量会计入该任务。
- 复核未通过而保留的答案可能含有未核对的数值。界面顶部标签已提示，但复制按钮和导出没有额外提示。
- 答案里没带引用的数字仍然不会被检查，这是第 1 节说的独立缺口，另立任务。
- 服务器上的任务 task_3da1c23013d746a6a182 由旧代码产生，答案没有进任务记录。修复上线后它不会自动恢复，需要重新提问。
- analysisAnswerIssue 仍然导出，但运行时已经不再调用。确认没有外部引用后可以删除。

## 7. 给接手者的约束

- 自动补全只在一个结果 id 恰好对应一个未引用单元格时执行，不要放宽。
- 修复轮只允许补引用，不要让它重新查询或改结论。
- 两轮之后仍不通过，保留答案并标注，不要再回到删除答案的做法。口径未确认这一类除外。
- 验证顺序：先 npm run check，再 node --import tsx --test tests/grounded-clarification.test.ts，最后 npm test。
