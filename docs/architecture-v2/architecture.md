# D4t4gent 2.0 — 目标架构

## 可视化决策和交互状态

「可视化分析」是单次提问的可选流程。工作台通过任务上下文表达意图，模型在已有的分析计划中推荐方案。服务端复用 ASK 的暂停与续答机制，单独记录用户确认的口径、图表与补查许可。[任务约束](../../src/agent/visual-plan.ts) 同时作用于工具声明和实际调用。[发布检查](../../src/presentation/visual-plan.ts) 在数据绑定前核对所选图型，后续仍执行来源、权限、完整性和证据复核。没有开启时保留现有问答与明确要求生成交互视图的路径。

普通图表的 `type=auto` 与未指定 `kind` 的分组面板共用 [seriesPlan](../../src/presentation/decision.ts)。运行时在完成授权并检查数据后决定折线或柱状，保存确定的图型，旧快照按已存规格恢复。是否需要分项、指标能否相加、是否要模拟仍须由任务语义或用户选择确定。普通图表、轻量回答和生成式视图继续兼容。

日趋势的 [纯计算模块](../../src/presentation/trend-model.ts) 同时用于服务端校验与浏览器联动。对话通过 V2 发布协议保存状态，手动探索仅复用已授权结果。两者共用同一个 [Lit 组件](../../web/presentation/trend.js)，不执行模型代码。交互时不重查源库。数据范围、核对方式和回滚边界见 [展示协议](presentation-protocol.md#可圈选的日趋势) 和 [迁移说明](migration-plan.md#日趋势兼容范围)。

保留 Express、Pi SDK、服务端原生 Web 模块与数据网关。使用项目自有、可恢复的分析工作空间承接 ResultStore、Sandbox 与展示。实现顺序和关停行为见 [migration-plan.md](migration-plan.md)。现有入口见 [current-state.md](current-state.md)。

```mermaid
flowchart LR
  UI["工作台 / Generative UI Renderer"] <-->|"认证 HTTP + SSE"| S["AnalysisService / EventBroker"]
  S --> A["Pi Agent Harness"]
  A --> G["Trusted Data Gateway"]
  G --> D["授权源库"]
  G --> W["Workspace / ResultStore"]
  A --> R["Analysis Runtime"]
  W <-->|"授权输入 / 宿主校验后导入"| R
  R <-->|"限定输入与输出"| X["独立执行单元"]
  A --> K["可信 Skill Registry"]
  A --> E["Evidence Runtime"]
  E --> W
  A --> P["Presentation Runtime / A2UI Adapter"]
  P --> E
  P --> W
  P --> S
```

| 模块 | 责任与交易边界 | 代码安排 |
| --- | --- | --- |
| Agent Harness | 所有者、会话和任务从服务注入；Pi 负责自主调用、上下文及工具预算。简单查询走原入口，失败可恢复为明确的有界分析。 | 保留 `src/agent/runtime.ts`、`service.ts`、`tools.ts`；受控接线，业务方法由 Skills 展开。 |
| Trusted Data Gateway | 维持源查询、权限、只读、口径和审计约束。显式新鲜度、细度或覆盖不足才按当前工具规则回源；沙箱无连接方式。 | 延用 `src/db/`、`auth/`、业务/术语/SQL 库。 |
| Workspace | 绑定会话版本、ResultStore、派生数据、运行记录和产物；对执行和展示提供相同的权限视图。 | 在 `src/analysis/` 增加窄接口，先复用结果、历史和快照；设计见 [workspace-design.md](workspace-design.md)。 |
| Analysis Runtime | 创建受限运行，读取授权数据，验证类型、完整性和输出配额，原子登记结果。Python 与本地安全 SQL 都通过注册结果复用，下阶段保留已有计算工具。 | 新增 runtime、sandbox manager、dataset adapter，经注入接到 agent；见 [tool-contracts.md](tool-contracts.md) 和 [sandbox-security.md](sandbox-security.md)。 |
| Skill Registry | 在明确允许的 repo 内集合中执行版本选择、按需装载、审计和预算扣除。 | 新增 `src/skills/` 和仓库根 `skills/`；[skills-design.md](skills-design.md)。 |
| Evidence Runtime | 复用现有复核判定；把有效引用、上游完整性、指标口径、可比较性及确定性校验的结果投影成带版本的证据。展示路径和 final gate 读同一记录。 | 先扩展现有 `analysis-workflow.ts` 入口。直接引用验证由运行时完成；复杂方法的解释接受人工评测，无证据时显式降级。 |
| Presentation Runtime 和 Renderer | Agent 提交窄规范，服务端通过只读数据绑定生成不可变视图版本。先支持表格、指标、证据跳转和 ECharts；后续扩展协议、图形和交互。 | 新增 `src/presentation/`、`web/presentation/`；旧 ArtifactService/ChartSpec 继续使用；[presentation-protocol.md](presentation-protocol.md)。 |

## 数据库连接与范围

个人连接与管理员共享资产共用 `web/connection-ui.js`。URL 仅在浏览器解析。发现数据库和测试 SSH 都由服务端执行，沿用主机访问策略、指纹固定和资产授权。发现连接只用于读取目录，结束后关闭，不创建会话或探测工作区。共享资产发布和使用仍需核验只读账号。

`DbSession` 以数据库实际可见的库或 Schema 校验保存的范围，目录、描述、概览和 SQL 查询分别执行限制。指定 `analysisScopes` 后，SQL 防护会检查实际表引用及嵌套查询，无法确认来源时拒绝执行。范围和保护配置进入历史恢复与业务文档的连接标识。未配置新字段时沿用旧标识。工作区、权限及已有视图的边界见[数据库连接与生产保护](../database-connections.md)。

## 同一任务的数据流

1. AnalysisService 接受已认证的任务并解析能力；Agent 可先发现和复用已有口径及数据。需要回源时仅调用原 `query_execute`，用 Result ID 衔接本地计算。
2. 单步源码/查询、后续多个结果合并、代码执行均按用途选择工具。分析运行只拿临时输入包和预算，宿主负责导入和审计。
3. 结果先保存再引用。支持结论须具有精确引用及必要复核；部分数据仅支持其保存范围内的结论，保留上游警告。
4. 表达变化在 UI 版本层重编译；纯展示改动、可在已绑定集合中完成的筛选均无需增加源请求。计算变化在 Workspace 内生成结果版本；确有缺失的行列或新鲜度时再走 Data Gateway。
5. SSE 发布已经提交、重新鉴权后可取的对象。中断任务只恢复已提交的数据和展示状态；不自动重放半完成的计算。

## Phase 7.5 稳定性与交付检查

[模型声明适配](../../src/agent/model-schema.ts)只处理发往供应商的工具副本。Pi 可执行工具、会话授权、SQL Guard 和原始参数校验保持独立。运行时按当前模型 API 选择投影，工具组切换、复核、恢复和完整模式经过同一入口。

[完成度检查](../../src/agent/completion.ts)和[答案复核](../../src/agent/analysis-workflow.ts)在任务结束时分别检查交付物和引用。服务端保存的执行回执、结果目录及暂存视图决定是否有可交付对象。工具失败时即便正文给出了正确的算术答案，也不能替代执行记录。可选图表失败仍允许交付用户只要求的文字结论。任务目标中明确的本地计算、保存、建模或仪表板意图用有限的中英文规则辅助识别，不能证明所有自然语言请求已经完整履行。以 task_finished 和持久化状态为准。

本地计算保留单个隔离子进程和最多八个排队中或执行中的请求。父进程在退出、取消或超时后等待子进程结束并清理输出，成功时在发布元数据前复查取消状态和原授权。输入大小沿用行数与字节配额，额外检查进程可用内存能否容纳输入，此检查无法预测 WASM 峰值。异常退出后短暂冷却 3 秒。仅将明确的内存错误信号文本归为内存不足，不凭 SIGKILL 推断 OOM。未引入常驻 Worker 池，未按某一台服务器配置内存限额。
