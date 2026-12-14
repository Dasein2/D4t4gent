# D4t4gent 2.0 重构进展

本地分支 `codex/d4t4gent-v2` 从 `63e1f55` 创建。Phase 0 交付源码现状、目标架构、工具合同、工作空间、沙箱、Skills、展示协议、迁移、评测和回环 [baseline.ts](baseline.ts)。导航起点为 [现状](current-state.md) 和 [目标架构](architecture.md)。

## 7C 独立画布首版（本地，未发布）

- 新增 src/presentation/canvases.ts、web/canvases.js、web/canvases.css 和 tests/canvases.test.ts。保存已复核视图、列表、命名、收藏、恢复、跨任务采用新版本、主题、布局、组件显隐、图表缩放和双参数模拟。保留原任务、图表和证据，未废弃工具。
- 全量串行 481/481 通过。随后补充前端已投影字段逐层筛选与面包屑；再跑画布、展示、安全专项 14/14、类型检查、前端构建通过，PGlite 11 通过、真实 PG 取消跳过，MySQL 未跑。浏览器合成会话验证创建、改色、收藏，390px 下无横向溢出；下钻最后改动尚未做浏览器回归。
- 未结项：7A 未取得隔离节点；7B 未做新一轮多供应商、缓存、长会话及成本对照；7C 的继续分析是草稿和确认采用，不是 Agent 自动改写。未实现自由增删节点、跨数据源层级钻取、地理/树图/统计区间、完整利润模拟。需完成上述验收后再决定是否推广。未提交或部署。

## 7B 增量：工具生命周期、重复提示和方法库

主动请求的组在三个闲置模型轮次后过期，使用时续期。精简模式对相同任务的重复成功调用作提示，不跳过授权或强制刷新。Worker 不可用时不再推荐同一进程族。支持精确比例转百分比，并增补八份按需方法资源。专项 27/27 通过。未删除原工具；真实多模型、长会话和计费报告仍待 7D。

## 7A 增量：运行监控与可复跑验收

已补管理员运行计数、按授权展示的执行耗时/行文件量、私有输入版本与有效超时记录。新增 npm run accept:science，顺序校验隔离、Arrow/DuckDB 双表、空值、推断、幂等输出、Pi 真实调用和双父真值。缺少配置时退出 2，未发送作业。类型检查通过；首次专项 20/21，监控鉴权按已有管理员接口应为 403 而非 401，修正新增断言后 science-workspace 3/3。PGlite 集成 11 通过，真实取消跳过。Docker 与 runsc 不可用，不能开启真实计算；7B、7C 可独立推进。

## Phase 7B 按任务提供工具与真实模型小样本对照

- 新增 [工具声明策略](../../src/agent/tool-profile.ts) 和 [专项测试](../../tests/tool-profile.test.ts)。Pi 只在现有授权目录里筛选声明，按任务状态和 Agent 请求提供计算、展示、管理组。保留所有旧工具和 HTTP 入口，默认不切换。只复核仍仅开放读结果与复核。
- [Analytics SDK](../../src/analysis/analytics-sdk.ts) 统一摘要、结构化计算与 SQL 转换。HTTP、会话工具和快照可复用同一完整结果上的简单本地聚合；明确重算不命中旧结果。无新增源库执行路径。
- [真实模型小样本](evaluation-plan.md#phase-7b-真实模型小样本)：首轮 27→12 个声明，参数 22,784→6,234 字节。完整组和精简组均有 HTTP 400，未提供有效计价，不能据此推广或下线旧工具。计量只保存工具数量、字节和输出上限，不保存提供商请求体。
- 验证：应用与评测/runner 脚本类型检查、独立目录构建通过。首次回归两个测试文件异常退出，原因未定；单独复跑 17/17，再串行全量 473/473 通过。本地 PGlite 集成 11 通过、1 跳过，MySQL 未运行。参考驱动 legacy 与 v2 各 11 项通过，v2 科学计算跳过；显式要求科学环境时验证了缺少 runner 会非零退出。
- 当前可在测试环境单独试用 LEAN_TOOLS。生产启用仍需 7A 目标机隔离和资源验收、7B 多轮模型稳定性和计价对照。没有推送或生产部署。下方早期记录按阶段保留。

## Phase 7A 科学计算与结果附件

- 保留 minimal 和 workspace.load/save。新增 [science 镜像与运行说明](../../sandbox/README.md)、锁文件、独立探针环境校验、DataFrame 接口和统计分析 Skill 1.1.0。虚拟附件只引用本批已保存数据，在工作空间按权限重新绑定并下载，不复制原始行到事件。新增 --science 回环双输入对照路径，不可用时明确失败或标记跳过。
- 通过：npm run check、独立严格检查评测脚本/runner 验收脚本、runner 语法检查、Python 语法编译、Linux 3.12 的 17 项锁文件解析（仅 dry-run）。已有 42 项相关测试和新增 3 项科学计算测试均通过。PGlite 11 通过，真实 PG 取消跳过，未配置 MySQL。模拟 runner 验证双父血缘、导出审计、原子发布、恢复与权限，不能代表真实运行器验收。
- 环境限制：Docker daemon 不可用，无已配置的 runsc 服务。未构建科学镜像，未在宿主机执行模型生成的 Python；真实统计、资源和隔离实测仍是发布前置条件。可继续 7B 的工具与 SDK 验证，不能开启生产科学计算。

## 2026-12-14 引用核对、会话导航与 Phase 7B 首轮

- 沿用 Pi、Express、原生工作台及 Lit，没有迁移 React。新增 [核对诊断](../../src/agent/review-recovery.ts)、[行动卡片](../../web/review-recovery.js)、[对话导航](../../web/chat-history.js)。终态和历史都展示漏引/未核对的行列、口径、可用的源证据和自动修复失败原因。旧任务可用原计划、复核和正文重新推导差异；不根据引用差异断言数字错误。
- 本地复核只允许读取和复核原回答已保存的依据；确认重算继承原口径、强制新查询或新计算结果才能给出 supported 复核；修改口径只创建草稿。旧回答不覆盖，仍保留 incomplete。详见 [合同](tool-contracts.md)。
- 初步工具减负：新增默认关闭的 DATA_AGENT_V2_COMPACT_TOOLS。复用现有工具，未删除或废弃任何入口。回环 Pi 实际请求（Workspace + Presentation，无 Python、无 Skills）：计划就绪前 24 个工具、14,481 B，就绪后 26 个、22,468 B。只核对时仅 2 个。未测真实模型 token。
- 验证：类型检查、独立输出目录 TypeScript 编译和展示打包通过。串行回归 467/467，含 [恢复与工具契约](../../tests/review-recovery.test.ts)、跨账户、历史恢复及 [真实 Pi 回环](../../tests/grounded-clarification.test.ts)。PGlite 集成 11 通过，真实 PG 取消 1 跳过，MySQL 组未运行。参考驱动开精简模式 legacy 和 v2 各 11 项通过，v2 多数据集未运行。浏览器合成数据验证预览、点击定位、查看原始行、复核、确认重算、修改口径草稿和 390px 窄屏。
- 未结项：7A 科学计算镜像、DataFrame、文件产物及真实隔离验收；7B 正式模型成本和旧工具迁移；7C 独立持久 Surface、跨轮编辑、下钻及多参数模拟；7D 真实模型全矩阵、首绘、真实数据库、目标机及恢复演练。本轮未部署。

## 遗留脚本路径修复与回归

- 将原放在 `docs/scripts/`、但 package scripts、Docker Compose、测试和文档均按仓库根目录 `scripts/` 引用的脚本整体迁回 `scripts/`，保持 `seed/` 与 `doris-pilot/` 等目录结构和脚本相对导入。
- 修复 `package.json` 的账户、HTTP smoke、本地 PGlite 集成和答案体验评测入口；统一测试 fixture、Doris 测试/手册、README、验收文档与 Docker 测试卷挂载路径。
- 新增 `tests/scripts-paths.test.ts` 锁定 CLI 入口、fixture 与容器挂载的路径，避免再次出现文档目录与运行目录漂移。
- 重写 `scripts/smoke-http.sh` 去除 `/mnt/c/.../curl.exe`、固定 `node.exe` 和固定等待时间。现在使用 PATH 中的 Node/curl、可覆写端口、临时数据目录与空环境文件，主动等待健康检查，并逐项断言 HTTP 状态和 ECharts 静态资源；退出时清理服务和临时文件。
- 验证：`npm run check`、`npm run build`、`npm run test:integration:local` 与兼容入口 `bash scripts/test-integration-local.sh`（各 11 通过、PGlite 限制导致 1 跳过）、离线 Doris manifest 检查、源码与 dist HTTP smoke（所有断言通过）、Doris/业务专项（11/11）均通过。完整回归在串行运行 `npm test -- --test-concurrency=1` 时 464/464 通过。曾并行构建时有 1 秒限时用例超时；串行全量复跑确认不是功能回归。

## 2026-12-14 分组仪表板与引用复核

- [简写协议](presentation-protocol.md)把分组仪表板的复核、布局和暂存合为一次调用。兼容自定义视图，保留有限结论、会话隔离和最终答案检查。精确摘要在服务端绑定原始行列，筛选只更新图表和表格。
- 本地 deepseek-v4.1-flash-1017 配合合成订单数据。旧版两次分别因引用遗漏、轮次耗尽而未完成。迭代中发现模型会在摘要指令后附带额外数字，保留拒绝规则并明确停止条件。最终同题 5 次均发布成功，每次调用一次 presentation_publish，金额和引用均覆盖 3/3。总工具调用为 7、7、10、8、7 次，中位执行耗时 10.749 秒。其中第三次出现上游 SQL 分组错误，模型自行重试。样本只覆盖此问题和模型。
- 类型检查、构建通过。在临时快照内将 docs/scripts 复制回测试依赖的 scripts 路径，461/461 通过，原工作区的三处旧脚本断引用未改。浏览器验证 1440 和 390 像素宽度、键盘切换、减弱动效、筛选恢复和证据跳转。未推送或切换生产。

## Phase 5 流式与交互

- `DATA_AGENT_V2_UI_EVENTS` 在工作空间和展示之上启用 `dataset_ready`、`artifact_ready`、`ui_message`、`ui_ready`、`ui_error` 和 `POST /v1/tasks/:id/interaction`。`ui_message` 只在在线帧中携带 A2UI 消息，持久日志和重放日志只留字节数和摘要。 [事件与交互合同](presentation-protocol.md)
- 运行中的暂存视图可以预览，只显示已复核的单元格且不保存筛选。复核失效、取消或最终答案未通过时发布 `ui_error`，客户端移除预览；成功时先提交再发布 `ui_ready`。
- 交互只接受 `filter`、`clear`、`simulate`、`restyle`，带版本和幂等键，逐 surface 串行；只读已保存结果，不回源、不调用模型。局部更新使用 A2UI `updateDataModel`。
- 新增 `link`（按声明字段的跨结果联动）和 `WhatIf`（有界百分比情景）。`DateRange` 只接受明确的 ISO 日期文本或 UTC 午夜时间戳：驱动把 `date` 解析为本地午夜再以时间戳入库，非 UTC 宿主上会整体偏移一天，这类列必须以文本重取。
- 修复：会话清除后，重放的幂等键仍从内存缓存返回旧响应。现在先复核任务和视图是否仍存在。

### Phase 5 验证

| 检查 | 结果 |
| --- | --- |
| 类型检查与构建 | `tsc --noEmit` 通过，展示包重新构建通过。 |
| 专项测试 | `tests/streaming-ui.test.ts` 5 项通过：事件顺序、预览与晋升、撤回、交互合同、纯函数与官方处理器上的补丁收敛。 |
| 真实浏览器 | 用 [browser-fixture.ts](browser-fixture.ts)（脚本化回环模型、PGlite、真实控制台）验证：发布态视图、筛选与联动、情景滑块、换图补丁、重载后状态恢复、预览只读、预览晋升、复核失效后预览移除、390 px 无横向溢出、追问草稿、无外部请求、交互期间无新任务。 |
| 回归 | 见 Phase 6 验证。 |

## Phase 6 评测、安全与发布准备

- [评测脚手架](evaluate-v2.ts) 覆盖 12 个场景、新旧两套开关和完整指标合同，支持真实模型与脚本化参考驱动。参考驱动只验证脚手架、真值和两套架构的接线，不衡量模型路由、真实 token 或生产延迟。
- [安全测试](../../tests/security-phase6.test.ts) 9 项：跨账户与清除后的访问、越权 Result ID、沙箱信封与 runner 隔离参数、资源上限、取消、惰性数据、渲染器静态约束、部署文件约束、runner 故障时的健康报告。
- [发布手册](release-runbook.md) 记录开关、配额、健康检查、迁移、备份恢复、降级与回滚。

### Phase 6 验证

| 检查 | 结果 |
| --- | --- |
| 类型检查、构建、回归 | `tsc --noEmit` 与展示构建通过。除三个引用已搬移脚本的既有失败文件外，447 项回归全部通过。 |
| 参考驱动评测 | legacy 11 次、v2 11 次全部通过；v2 的多数据集本地计算因没有隔离 runner 而跳过。完成率、准确率、证据覆盖均为 100%；工具调用中位数 4，源 SELECT 中位数 1；第二轮复用 0 回源；情景交互 0 模型调用、0 回源。 |
| 只读集成 | 按项目本地集成入口的环境变量运行 `tests/integration`：PGlite 11 通过、1 跳过，MySQL 整组跳过。这些用例涉及的 `src/db`、`src/results` 与 HEAD 逐字节一致。 |
| 未运行 | 真实模型 A/B（需要已配置的模型渠道）、真实 gVisor runner 验收（本环境无法连接 Docker）、雨云宿主容量探测。 |

## Phase 4 生成式界面

- [展示运行时](../../src/presentation/runtime.ts)、[数据绑定](../../src/presentation/bindings.ts)、[Lit 目录](../../web/presentation/index.js) 已接入。启用时 Pi 可提交 A2UI v1.0 组件树，复用 ResultStore、Workspace 授权、既有 Artifact 和答案复核。支持组合仪表板、双轴、箱线、桑基、瀑布、分布、Vega-Lite 分面、Mermaid、筛选与证据跳转。 [协议与限制](presentation-protocol.md)
- `npm run check`、`npm run build` 通过。Phase 2–4 专项 9/9。保留提交中原 scripts 的独立快照叠加本地改动，445/445 回归通过，PGlite 只读集成 11 通过、1 跳过。MySQL 未配置测试 DSN。当前工作区原有脚本搬移三处断引用，全量为 433 通过、3 失败。
- 回环 provider 驱动真实 Pi，验证任务完成门、旧图表、未授权读取、精确小数、重启与关闭旗标。真实 Chromium 验证历史恢复、图形、下拉、滑块、日期联动、键盘与精确证据跳转。390 px 宽、减少动态效果模式下无页面横向溢出，合成视图未发起外部资源请求。
- 已具备 Phase 5 继续开发条件。当前固定每任务一份成功态快照，跨任务 UI 回传、局部流式更新、多 revision、真实模型 A/B 和发布环境验收留到后续。Phase 4 默认关闭。本轮没有提交、推送或部署。

## Phase 2 工作空间与工具

- [AnalysisWorkspace](../../src/analysis/workspace.ts) 新增元数据目录与授权分页，供 [HTTP API](../../src/api/http.ts) 与 Pi 的 `workspace_list` 使用。恢复已有数据集、快照、产物、任务状态和已提交的计算，继续使用固定 Result ID。共享资产列表逐条检查现行授权和来源版本。
- [Analytics SDK](../../src/analysis/analytics-sdk.ts) 用原本地 SQL Worker 执行结构化计算。确定性计算与符合准入条件的源 SQL 可在 TTL 内跨重连复用，源 SQL 仍要显式指定 `reuse=true`。源侧 workspace、任意 Python、本地 SQL transform 及普通源库查询保留现有调用入口。
- 工作空间启动回收遗留的暂存结果和快照，清除会话沿用原证据存储和历史保留策略。 [实现细节](workspace-design.md)

## Phase 3 专业 Skills

- [注册表](../../src/skills/registry.ts) 与 [manifest](../../skills/manifest.json) 随应用发布六个专业 Skill，每个含主文档和参考或示例。注册表校验版本、哈希及路径并固定会话版本。正文按需投影到当前 Pi 请求，审计与历史持有回执。
- 单个资源 12 KiB，每任务 3 个不同资源及 24 KiB 正文。SDK 白名单保留项目工具与现有运行时验证。启用时，统计和诊断细节可按需加载；旗标关闭、打包校验失败或会话版本不匹配时使用旧指南。 [Skills 设计](skills-design.md)

## Phase 2–3 验证与后续

专项验证覆盖工作空间重启恢复、跨账号和共享资产版本、授权血缘、跨重连缓存、过期/截断结果准入、回收及 Pi 的按需内容注入。类型检查与应用构建通过，编译版成功加载全部六个 Skill。在保留已提交脚本目录的独立快照上叠加本地 Phase 1–3 改动后，442 项回归全过；PGlite 只读集成 11 项通过，真实 PostgreSQL 取消用例 1 项跳过，MySQL 测试组缺少测试 DSN。

真实供应商模型的路由与 token 对照仍列入发布评测。两个新旗标均默认关闭，原工作区的脚本迁移和部署改动保持原状。当前阶段未提交、推送或发布。Phase 4 可使用现有 Result ID、会话授权和证据复核合同实施展示适配器。

## Phase 1 实现

- [AnalysisRuntime](../../src/analysis/execution/runtime.ts) 和 [DatasetAdapter](../../src/analysis/execution/dataset-adapter.ts) 只读取同会话下经授权的完整 Result ID。保留已存的数值精度和类型，记录多父版本和代码哈希，并在执行、数据导入和提交时校验任务、授权和限额。
- [ResultStore](../../src/results/store.ts) 使用同卷原子目录发布多个 Python 结果，复用原结果 ID、分页、引用、CSV、图表与溯源入口。旧格式继续可读。代码与有界输出分别存放在每次执行的私有记录，常规任务事件只保留代码哈希和数据集引用。
- [独立 runner](../../sandbox/runner.mjs) 固定使用 cgroup v2 上的 Docker `runsc`。应用只连接经 TLS 认证的私有 HTTP 控制面。Python 不接触源库、应用数据目录、Docker socket 和控制面凭证。
- 模型通过现有 Pi 工具体系调用 `execute_code`。默认禁用；启用还要求账户 allowlist、目标环境通过隔离验收、镜像匹配及 runner 健康。无输入或使用模拟上下游的产物必须在证据复核中披露限制。 [运行与回滚说明](../../sandbox/README.md)

## Phase 1 验证

| 检查 | 结果 |
| --- | --- |
| 类型检查与回归 | 项目 TypeScript 检查和 runner 语法检查通过。独立提交快照叠加 Phase 1 改动时 436 项回归全过，包括 6 项 Python 用例。 |
| 原只读路径 | 提交快照叠加 Phase 1 改动时，本地 PGlite/PostgreSQL wire 11 项通过、1 项跳过。真实 PostgreSQL 取消和 MySQL 仍需对应数据库环境。 |
| 真实 runner | 本地 WSL2，Docker 28.5.2、gVisor `release-20261207.3`。验证固定镜像与有效 CPU、内存、swap、进程数限额；验证非 root、只读根、临时空间和文件描述符上限、无 Docker socket/服务侧秘密及出站网络。 |
| 真实资源与生命周期 | 过大结果被拒绝，进程突增受进程 cgroup 限制，600 MiB 分配被 512 MiB 限制中止。超时、请求取消和隔离文件系统重置通过。用回环模型驱动 Pi 连接同一真实 runner，验证双输入、双输出和精确证据查询，分析任务零回源，验收后无残留任务容器。 |

真实部署主机仍需运行同一套 [runner 验收](../../sandbox/verify-runner.ts)。本轮未修改共享或生产部署设置。Phase 2 可从已保存结果发现、会话级恢复以及长期版本和回收索引继续实施。原工作区的脚本搬移及部署变更保持原状。

## Phase 0 验证记录

| 检查 | 当前工作区 | 独立提交基线或环境限制 |
| --- | --- | --- |
| 应用类型检查 | `npm run check` 通过。 | 单独按项目严格模式检查基线脚本也通过。 |
| 单元与回归 | 当时 417 通过、4 失败；低并发复跑后 3 个脚本路径相关测试仍失败。**这些历史结果已由上方脚本路径修复取代**；当前串行完整回归 464/464 通过。 | 同提交快照 430/430 通过。 |
| 只读集成 | 当时 npm 本地集成入口因脚本迁移退出 1；**已修复**，现由本地 PGlite runner 11 项通过、1 项因真实取消限制跳过。 | 提交基线 PGlite/PostgreSQL wire 11 项通过、真实 PostgreSQL 取消检查跳过；无本地 MySQL fixture DSN，MySQL suite 整组跳过。 |
| 可复跑离线评测 | Pi + PGlite 三题通过；验证精确引用、chart 发布和跨轮 0 回源。 | 真实模型指标另见 [评测](evaluation-plan.md)，本地首图事件不涵盖浏览器绘制。 |
| 真实模型评测 | 使用提交基线与合成数据运行已配置模型渠道。 | 第一遍 6/6 任务结束，3/6 自动体验验收通过；图表补测在 20.770 秒生成服务端产物，最终正文因引用复核不匹配标为 `incomplete`。 |
| Docker 与真实隔离 | Phase 0 时系统 Docker daemon 管道不可连接。 | 当时未验证真实 runner 或雨云宿主。 |

## 后续风险与实施入口

- Phase 1 的真实 runner 验证限于本地测试环境。默认应用仍走现有只读数据网关与本地 SQL。数据库驱动先前已做的精度丢失或本地时间转换需要在源端以明确类型重取，沙箱保持结果库中可验证的表示。
- Phase 3 需验证实际 provider 工具声明和 Skills 安全装载。Phase 4 需锁定 A2UI Schema 与包版本并实测 Lit，评估 VegaChart 源码维护或自有 adapter。
- 当前分支及 Phase 0–1 改动仅在本地，没有推送或生产发布。

## 2026-12-14 Phase 7.5 稳定性和数据可信性

- 7.5.1 全目录声明投影、顶层对象检查、模型切换与 HTTP 400 提示。完整与精简工具沿用原执行校验。
- 7.5.2 计算取消信号贯通、退出诊断、冷却、延迟发布和失败清理。八次连续本地运行交替成功和取消各四次。每次完成后 Abort 监听器为零，进程和管道活动资源数相对基线增量为零，目录仅多出四份结果及四份元数据。主动 GC 后主进程 JS 堆从 117.6 到 118.1 MiB。短测不能排除长时间或高并发泄漏，也没有复现或确认原服务器 OOM。
- 7.5.3–4 新增 findings 服务端数值和引用绑定、任务交付回执及独立证据状态。保留自由正文与快速查询路径。原文中的额外推导、解释和业务语义不保证正确。
- 7.5.5–6 失败后可用已存结果新开受限任务，保留原任务和输入草稿。支持修订问题、查看结果、切换模型，拦截本任务重复失败计算。桌面及 390 px 浏览器以回环模型验证结果表、草稿保留、重新生成、400 提示、键盘打开模型选择及继续发布，两个恢复任务均为零源查询。未实测切换至第二家真实模型。
- 7.5.7 [真实模型验收记录](evaluation-plan.md#phase-75-真实模型回归2026-12-14)和[可执行脚本](../../scripts/regress-flash.mjs)。最终本机 Flash 运行六题符合预期，其中一题故意注入失败。对话中出现过手算合计但正确判为未完成。正式服务运行环境和其他渠道尚未验收。
- npm run check、npm run build 通过。Node 测试并发 2，478/478 通过，含[稳定性专项](../../tests/stability.test.ts)。本地 PGlite 集成 11 通过，真实 PostgreSQL 取消 1 跳过，MySQL 组未配置。未部署，未变更正式服务资源限制。协议见[工具合同](tool-contracts.md)。
