# D4t4gent 2.0 重构进展

本地分支 `codex/d4t4gent-v2` 从 `63e1f55` 创建。Phase 0 交付源码现状、目标架构、工具合同、工作空间、沙箱、Skills、展示协议、迁移、评测和回环 [baseline.ts](baseline.ts)。导航起点为 [现状](current-state.md) 和 [目标架构](architecture.md)。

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
| 单元与回归 | 默认并发 417 通过、4 失败；低并发 `--test-concurrency=2` 复跑 418 通过、3 失败。三个失败文件均引用了工作区已迁移的旧 `scripts/`，分别为 `business-pilot`、`doris-pilot-check`、`libraries-api`。额外 SDK 1 秒任务超时在低并发未复现。 | 由相同 Git 提交的快照运行 `node --import tsx --test --test-concurrency=2 'tests/*.test.ts'`，430/430 通过，覆盖账号、守卫、证据、SSE 和工作台。 |
| 只读集成 | npm 本地集成入口引用的 `scripts/test-integration-local.mjs` 已在工作区搬移，命令退出 1。 | 提交基线本地 PGlite/PostgreSQL wire 为 11 通过、0 失败，真实 PostgreSQL 取消检查跳过；无本地 MySQL fixture DSN，MySQL suite 整组跳过。 |
| 可复跑离线评测 | Pi + PGlite 三题通过；验证精确引用、chart 发布和跨轮 0 回源。 | 真实模型指标另见 [评测](evaluation-plan.md)，本地首图事件不涵盖浏览器绘制。 |
| 真实模型评测 | 使用提交基线与合成数据运行已配置模型渠道。 | 第一遍 6/6 任务结束，3/6 自动体验验收通过；图表补测在 20.770 秒生成服务端产物，最终正文因引用复核不匹配标为 `incomplete`。 |
| Docker 与真实隔离 | Phase 0 时系统 Docker daemon 管道不可连接。 | 当时未验证真实 runner 或雨云宿主。 |

## 后续风险与实施入口

- 当前未提交的部署配置、脚本迁移、根目录 `AGENTS.md` 和其他文件按原状态保留。脚本搬移需单独将 npm、测试、相对 import 和文档一起同步，避免以提交快照的通过结果掩盖工作区回归。
- Phase 1 的真实 runner 验证限于本地测试环境。默认应用仍走现有只读数据网关与本地 SQL。数据库驱动先前已做的精度丢失或本地时间转换需要在源端以明确类型重取，沙箱保持结果库中可验证的表示。
- Phase 3 需验证实际 provider 工具声明和 Skills 安全装载。Phase 4 需锁定 A2UI Schema 与包版本并实测 Lit，评估 VegaChart 源码维护或自有 adapter。
- 当前分支及 Phase 0–1 改动仅在本地，没有推送或生产发布。
