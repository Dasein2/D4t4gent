# Phase 0 — 现状和源码基线

本轮从本地 `main` 的 `63e1f554bf785822b52f8ce1d78a0272a646fa83` 创建 `codex/d4t4gent-v2`。进入本轮时 `main` 比本地记录的 `origin/main` 多 12 个提交。以该提交及当前工作区为准。Jenkins、Nginx、镜像 Compose、部署文档和脚本搬移均是进入本轮前已有的变更。运行结果见 [progress.md](progress.md)，实验指标见 [evaluation-plan.md](evaluation-plan.md)。

## 请求与状态

| 环节 | 实际路径与约束 |
| --- | --- |
| 请求、身份与会话 | [HTTP](../../src/api/http.ts) 处理鉴权、提交任务、SSE 和结果 API。 [AnalysisService](../../src/agent/service.ts) 持有会话、历史、模型、ResultStore 和 ArtifactService。账户模式的身份来自认证会话，旧 token 模式也通过服务层解析 owner；结果路由由其所属历史会话校验 owner。关闭活连接与清除历史是独立操作。 |
| Pi 工具注册 | [AnalysisSession.create](../../src/agent/runtime.ts#L149) 通过 `createDatabaseTools` 构建、自身能力过滤、传给 Pi 的 `customTools`。已锁定 SDK 1.5.0。资源加载器关闭文件系统 Skills、上下文文件、提示模板、主题和外部扩展，禁用内建工具。内存扩展将业务引用投影到模型上下文；源连接故障时隐藏源工具声明，工具包装器继续拦截过期调用。 |
| 自主任务控制 | [AnalysisSession](../../src/agent/runtime.ts) 拥有每任务的队列、轮次、查询和运行时间预算、澄清/恢复、自动上下文压缩、异常恢复和最终证据检查。 [工具路由](../../src/agent/tools.ts#L729) 还有作用域等待、资产访问、SQL 错误重试与预算提示。按用途约束即可保留直查；不应强制每题调用计划、沙箱或图表。 |
| 源访问 | `query_execute` → [DbSession](../../src/db/session.ts) → [SQL Guard](../../src/db/guard.ts) → 引擎。会话/连接负责资产访问重检、连接状态、允许范围、限额、预检、取消和审计。 [引擎描述](../../src/db/engines/profiles.ts) 区分 PostgreSQL、MySQL、Doris、StarRocks；只读证明可能来自交易、授权或服务校验，不能将所有后端描述成同一交易保证。 `dataset_*` 管理由服务生成的源侧受控 workspace 对象，生产路径只允许视图。 |
| 口径与共享资产 | [业务文档](../../src/business-context/store.ts)、[术语](../../src/glossary/store.ts)、[匹配](../../src/glossary/match.ts) 和 [SQL 库](../../src/sql-library/store.ts) 提供解释和已保存的查询；不是数据库连接权限的来源。 [账户](../../src/auth/accounts.ts)、[共享资产 API](../../src/api/shared-assets.ts) 与 [连接入口](../../src/db/session.ts#L139) 按当前身份和配置重检资产使用资格。业务引用内容和数据库注释均按数据处理。 |
| 数据与计算 | [ResultStore](../../src/results/store.ts) 落 metadata/NDJSON，读者需要通过会话或服务鉴权；数据文件路径不应直接作为能力凭证。保留行数、字节、列类型、截断、错误和时间，历史 `lineage` 单父。 [本地计算](../../src/analysis/results.ts) 中 `result_compute` 先编译安全聚合 SQL，`result_transform` 读取单个结果或快照，受 [本地 SQL Guard](../../src/analysis/local-guard.ts)、行/字节/会话限额及 worker 超时保护。临时 PGlite 每次装载一个表，不能充当任意代码隔离边界。 |
| 复用 | [精确 SQL 准入](../../src/analysis/reuse.ts) 和 [DbSession](../../src/db/session.ts#L425) 对会话内可复用 SQL/存储限额按请求 opt-in，返回旧执行时间和缓存年龄。 [SnapshotStore](../../src/analysis/snapshots.ts) 为有界完整结果命名，无数据复制；[TtlCache](../../src/analysis/cache.ts) 目前做短期缓存。样本、截断、弱口径和连接时间不能当作覆盖或水位证明。 |
| 证据 | [分析计划和复核](../../src/agent/analysis-workflow.ts) 以会话所有权和具体单元格解析复核；受限/截断数据不能提交为完整支持。计划任务正文检查引用集合并可修复引用；没有计划的简查不强制同等复核。现有检查验证已保存证据、范围和引用，未自动证明每句业务解释或统计结论。 [引用解析](../../src/artifacts/refs.ts) 和 [客户端证据](../../web/answer-evidence.js) 保持精确值的回跳。 |
| 图表和流式 | [ArtifactService](../../src/artifacts/service.ts) 读取授权结果，复用已存在的规范产物，编译 [ChartSpec](../../src/artifacts/charts.ts) 成受控图表和点位映射；[charts.js](../../web/charts.js) 调 ECharts 并关联原行。[answer-views.js](../../web/answer-views.js) 提供被正文引用约束的表格和固定简单情景控件。[EventBroker](../../src/agent/events.ts) 以每任务序列持久化和广播，[task-stream.js](../../web/task-stream.js) 带 `Last-Event-ID` 恢复， [workbench.js](../../web/workbench.js) 组合工具输出、答案和图表。目前图表经 `tool_finished` 公布 artifact ID，计划任务正文由 `answer_ready` 控制。 |
| 部署 | [Dockerfile](../../Dockerfile) 是 Node 24.14 Alpine 多阶段，运行用户 `node`。 [docker-compose.yml](../../docker-compose.yml) 单实例、应用容器只读底层，持久 `/data` 与临时 `/tmp`，默认 2 CPU / 4 GiB 容器上限。 [镜像 Compose](../../docker-compose.image.yml) 与 [部署说明](../deployment.md) 属工作区已有变更，真实雨云机器的容量和隔离能力未探测。 |

## 耦合与迁移压力

- [agent/runtime.ts](../../src/agent/runtime.ts) 集中 Pi 生命周期、审查、任务和 SSE。新增代码执行从 `ToolRuntime` 注入有界依赖，保持运行时 `AnalysisSession` 负责调度；不把 runner、数据类型转换或 UI 编译写进该类。
- [agent/tools.ts](../../src/agent/tools.ts) 已分离分析与图形子工厂。新增工具沿用能力筛选和执行包装，才能保住澄清、预算、复核失效和工具声明精简。工具 schema 和真实请求两层分别计量。
- 模块级静态扫描把 `src/config.ts` 和多个目录归入含类型或延迟边的耦合组件。这能指向审查位置，不能证明初始化循环或拆分必要性。扫描也包含本地 `.tmp`；代码设计以显式调用链和回归证据为准。
- [types.ts](../../src/artifacts/types.ts)、[图解读取](../../src/artifacts/diagram-reader.ts) 与工具输出有历史合同；保留单父 deserialization、既有 ref、ChartSpec 和浏览器端挂载入口，以扩展格式支持多父、复合 UI 和恢复。源数据和可视化的数据传输预算分开计算。
- 当前 [离线 PGlite 集成](../../tests/integration/engines.test.ts) 加上账户、授权、守卫、证据和工作台测试构成本轮基线。脚本搬移后 [package.json](../../package.json) 及部分测试仍用原路径；旧版答案评测在提交中是 `scripts/evaluate-answer-experience.ts`，工作区副本在 `docs/scripts/`，搬移副本的相对 import 同样待同步。
