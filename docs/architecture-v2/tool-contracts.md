# 模型工具与内部接口

## 单次可视化方案

- 新提问使用 `context.visualization = {}`。复用某份结果时，同时提供 `context.reply_to` 和 `context.visualization.result_id`。服务端检查当前会话、完成状态、所属任务和结果元数据。不能混入任务恢复操作，绑定单份结果也不接受新附件或视图版本。
- 待确认时，`analysis_plan` 可附带 `visualization` 推荐项，包括 `aggregation`、`breakdown`、`compare` 和 `charts`。指标、时间、粒度沿用原计划字段。模型不能写入补查许可。新查询可先探索目录，指定结果时只能读取该结果。此阶段不开放源数据查询、执行、作图或发布工具。
- 服务端将就绪计划转换为 `question_asked`，携带可编辑的 `visualization`。若模型直接返回文字且轮次与追问预算足够，系统仍打开表单，未确定字段留空。通过普通追问的 `text` 或 `option_id` 无法确认方案。
- `POST /v1/tasks/:id/answer` 接收 `question_id` 和完整的 `visualization`。必填 `metric`、`window`、`grain`，`breakdown` 允许空字符串。四项各限 400 字符。聚合类型为 `sum / distinct / rate / other`，`compare` 和 `allow_query` 是布尔值。至少选择一个不重复的图型，支持 `line / contribution / table / bar / heatmap / funnel / scatter / kpi`。
- 新分析确认只读查询后执行。指定已存结果默认 `allow_query=false`，服务端将读取、审查、制图和发布限制到这一结果，禁止另查源库或计算派生结果。勾选允许补查后，仍受当前账号、连接、只读 SQL 和任务预算约束。
- `task.visual_plan` 保存提交后的方案。后续模型计划不能改写已确认字段。图表组合与结果引用检查独立于自由文本中的业务含义，后者仍需结合 SQL 和依据核实。没有通过复核并发布交互视图的任务不能按成功结束。

## 图型和时段的选择

- 会话启用展示协议时，明确要求交互视图或画布的任务，即使计划交付表格，也会在计划就绪后看到 `presentation_publish`。要求日趋势和增减来源时优先建议圈选趋势。工具声明的调整不改变授权或复核约束。若明确要求交互视图且已有结果、图表或复核引用，却只输出普通图表或内嵌控件，任务以 `VIEW_INCOMPLETE` 提示未交付。仅咨询功能、复核原答案以及未启用发布的会话不强制新建视图。
- `session_info` 分列报告 `presentation_publish` 和 `canvas_save`。后者需要展示、交互事件及持久画布同时可用。`workspace` 和 `datasets` 仍表示源库工作区和数据集。
- 新建分组仪表板每个可见分组只能有一行。日期重复的多维结果需保留维度，在 `analysis_review` 后以 `Select`、`DateRange`、`DataTable` 等发布，或在分析阶段按正确口径另算。历史快照继续按原协议读取。

- `chart_create` 接受 `type: "auto"`。有 y 时走热图校验，无 x 且单行单值走 KPI，指定 x 和 value 时采用共享的时间轴规则。已有的排序、重复点、预算与会话权限校验仍有效。显式类型和原图表存储格式不变。
- `presentation_publish.dashboard` 不指定 kind 时，对严格递增等间隔的 ISO 日期默认折线，其余默认柱状。按数值排名、显式顺序或不规则日期采用柱状。普通图表只有明确声明多系列时才按首次出现的日期去重判断。
- 交互式区间分析可显式传 `dashboard.trend`，此时省略 kind。使用原有授权结果、证据复核和发布工具，不向模型传原始图形代码或逐点事件。参见 [日趋势约束](presentation-protocol.md#可圈选的日趋势)。
- `GET /v1/results/:id` 在原分页响应中增加布尔值 `trend_eligible`。它仅说明结果大小、来源、上游记录与权限满足手动探索的前提。前端仍须取全量后确认日期、数值、可加性和分项。资格不明时返回 false，既有结果阅读权限保持原语义。

本文件定义 v2 提议合同。已有工具由 [tools.ts](../../src/agent/tools.ts)、[analysis-tools.ts](../../src/agent/analysis-tools.ts) 和 [analysis-workflow.ts](../../src/agent/analysis-workflow.ts) 实现。服务端身份、角色、会话、任务、源资产和执行预算均由注入的可信上下文得出。

## 聊天附件

`POST /v1/sessions/{id}/tasks/attachments` 接收未压缩的 `application/json`。必填字段为非空 `goal` 和 `attachments`，可选 `context` 和 `max_turns` 沿用普通任务校验。每个附件只含 `name` 和 `data`，后者为文件内容的标准 Base64 字符串，省略 data URL 前缀。单文件上限 5 MiB，一次 1 至 4 个，合计上限 8 MiB。该路由的请求体上限为 12 MiB，普通任务仍为 2 MiB。

服务先校验登录、同源、会话所有者及共享资产权限，解析结束后复查会话和模型。只在空闲会话中创建附件任务，不接受复核、重算或继续任务夹带新文件。会话快照的 `image_input` 来自当前模型声明。图片与表格可混发，任一文件校验失败时整个请求失败，不创建任务。每个会话同时只接收一个上传请求，进程最多同时接收三个。

成功受理返回 HTTP 202 和原有的 `task`、`events_url`。`task.attachments` 保存 `name`、`size`（字节）和 `kind`（`image` 或 `table`）。表格在任务运行时统一发布，发布后增加 `results` 数组，顺序与导入工作表一致。启用 UI 事件时，每张表产生一个 `dataset_ready`，来源为 `attachment_import`。`task_finished` 提供最终文件与结果映射。受理后出现配额不足、取消等情况时应以最终任务状态为准。

沿用 `result_read`、`result_transform`、工作空间和证据复核接口。文件名、表头、单元格和图片文字按不可信内容处理。初始表格描述只包括文件与表名、结果编号、行列数及前 24 个列名。图片观察不能充当已核验的数据库证据。

## 已发布视图的追问

- `POST /v1/sessions/:id/tasks` 的 `context` 可在 `reply_to` 之外携带正整数 `view_revision`。`goal` 仍是用户原话。此选项与 `recovery` 互斥，普通引用、库表选择和旧客户端保持原行为。
- [HTTP 入口](../../src/api/http.ts)按当前账号重新授权原视图的数据绑定。[会话](../../src/agent/runtime.ts)在入队前核对父任务已成功、有最终回答，且同一会话保存的视图标识与版本吻合。版本过期返回 `400 INVALID_INPUT`，不创建任务。
- 仅服务端从已存组件及交互状态构造 `context.selected_view`，保留标题、筛选值、联动字段、情景百分比和相应结果绑定。拒绝客户端注入 `selected_view`。该快照随新任务记录，后续切换筛选不会改写历史。模型上下文标明滑块下界和模拟情景，沿用原有查询权限、预算和证据复核。

## 核对失败与后续任务

- SSE `task_finished` 和任务快照沿用 `ANALYSIS_REVIEW_REQUIRED`，在 `error.review` 附加 kind、missing、extra、extra_count、fields 以及可选的 reason 和 repair。额外引用只展示最多 16 项、单项最多 400 字符；字段名只来自同会话结果目录，不复制行值。界面按 1 起始的行列展示，点击后才通过原证据接口取值。自动补引不能更改原结论，失败保持 incomplete，不发布视图。
- `POST /v1/sessions/:id/tasks` 沿用原有请求体，另可传 `context: {reply_to, recovery: "verify" | "recalculate"}`。只接受同会话已结束、口径就绪、保留正文且未通过引用复核的任务。范围从父任务解析，拒绝外加表或 scope。新任务使用原预算和最终证据门，不修改父任务。
- verify 只向模型提供 `result_read` 与 `analysis_review`。工具调用时复查父任务的结果、图表范围和资产授权；不调用源工具，仍产生模型调用。recalculate 需要用户在界面确认，禁用本次 SQL 和结构化计算的缓存复用；supported 复核至少引用一个本轮新结果。允许只用已存明细重算，不能据此承诺源数据已刷新。证据不足时保留限制或未完成状态。修改口径走原引用追问草稿，不自动提交。
- 普通任务开启 `DATA_AGENT_V2_COMPACT_TOOLS=1` 时，Pi 每轮在 context_with_system 按口径状态过滤尚不可执行的 analysis_review、presentation_publish、execute_code 声明。ready 后仅恢复会话原本具备且当前可用的能力。权限和可执行性仍由工具实现检查，不以模型是否看见声明为准。

## Phase 2 核心注册与兼容

`DATA_AGENT_V2_CORE_TOOLS=1` 要求 Workspace 可用，默认关闭。数据库能力筛选后，[注册策略](../../src/agent/tool-profile.ts)产生 Pi 的可执行工具列表。Pi 的工具名、实现、会话目录和系统提示均来自同一列表。精简投影只能从这份列表筛选。授权、只读、预算、恢复和源库暂停仍在执行时检查。

| 旧模型入口 | 核心模式的调用方式 | 保留范围 |
| --- | --- | --- |
| `catalog_search`、`catalog_overview` | `data_discover` 默认搜索，`mode="overview"` 或指定 objects 查看关系 | 共用原查询、目标范围、输出裁剪。搜索 1–200，默认 100。概览 1–20，默认 12。指定对象时按对象列表选取，最多 20 个。拒绝混用搜索条件和概览。 |
| `result_compute` | `result_transform` 对已存结果或快照运行受控本地 SQL | 结构化计算保留在 Analytics SDK、旧模型目录和 HTTP compute 接口。无需 Python。 |
| `job_get` | `session_info` 提供当前任务 ID、状态和查询预算 | 历史运行见 Workspace。仅取消 SQL 的 `job_cancel` 与取消整个任务语义不同，保留独立操作。 |
| `snapshot_list`、`chart_list` | `workspace_list` 分页读取 snapshots、artifacts | 快照创建和删除、图表改名和归档仍可按需使用。源库内的 dataset 操作由原能力条件控制。 |

图表、ER 图和分析图解保留原实现，保证未启用 Presentation 的会话仍能生成产物。Skills 的图表示例仍可调用。已移出注册的六个旧入口不能通过工具组重新加载。未开启 CORE 时保留旧入口。

`GET /v1/tools` 无会话时返回基础目录，按需扩展不计入基础数。带 session_id 时返回当前有效目录、注册模式及最近一次可计量请求的声明名称和字节数。普通任务仅保留最后一条，评测开启 measureTools 后逐次保留。历史没有名称、名称已不适用时界面回到会话目录。零条声明与无请求记录分开处理。

## 7B 工具声明与本地 SDK

- `DATA_AGENT_V2_LEAN_TOOLS=1` 要求启用 Workspace，包含 COMPACT 的口径就绪限制。关闭 LEAN 和 COMPACT 可恢复当前注册集合的完整声明。恢复原始注册还需关闭 CORE。verify 任务始终保持两项白名单。
- Agent 通过现有 `session_info(tool_group="compute"|"visuals"|"management")` 按需请求工具，不带参数仍查会话。计算组也会在已有保存结果或计划就绪时出现。管理组含任务、图表及快照管理。显式组租期为三轮，组内调用续期，下一任务重置。相同任务内最近 48 个成功调用指纹用于提示，不绕过现有授权、缓存或刷新。源库暂停、账户权限和沙箱健康条件优先。
- 需要视图的就绪计划先提供 `presentation_publish.dashboard` 简写，复核后才展开自定义组件树。完整服务端校验和最终答案验证不变。无须规划的简单查数不必额外加载分组。
- HTTP 和 Pi 共用 `summarizeSavedResult`、`computeSavedResult` 和 `transformSavedResult`。精简模式下只自动复用完整非业务结果上、单表 data 的简单 count/sum/min/max/avg 查询；按原始 SQL 和 Result ID 建键，走会话 TTL、权限复核及本地 SQL Guard。部分结果、显式重算或其他 SQL 不走该缓存；命中标记 cached 和 cache_age_ms，不等同于数据刷新。

## Agent 工具

| 类别 | 现有入口 | 新增或收敛方向 |
| --- | --- | --- |
| 源发现、结构、查询 | `catalog_search`、`catalog_overview`、`object_describe`、`data_profile`、`query_execute`、`query_explain` | 原链路持续有效，精简通过同一模型对照后再做。 |
| 数据读取和工作空间 | `result_read`、`snapshot_*`、`dataset_*` | Phase 2 提供分页面向当前会话的 `workspace_list`（只读元数据），沿用 Result ID。源侧 `dataset_*` 的含义保持独立。 |
| 通用计算 | `result_compute`、`result_transform` | 增加窄参数 `execute_code`；热门固定计算可在内部 Analytics SDK 复用原编译器。 |
| Skill | 当前存在提示词与 descriptive guide | `skill_load(id, resource?)` 按 v2 registry 的 id 及资源白名单。 |
| 证据、澄清 | `analysis_plan`、`analysis_review`、`ask_user` | 延用，增加类型化计算结果与展示审核，保留查数快速路径。 |
| 展示 | `chart_create`、`chart_revise`、`chart_list`、`chart_archive`、图解工具 | 新增 `presentation_publish(spec)`，使用已授权绑定。旧工具继续服务历史和简单图形。 |

## Phase 2 和 Phase 3 入口

`workspace_list(section?, limit?, cursor?, result_id?)` 依据可信会话返回分页元数据，`section` 支持 `datasets`、`snapshots`、`artifacts`、`runs`。默认从已有数据集开始，`result_id` 可查看指定数据集及上游。结果读取、计算、保存和归档保留既有工具合同，`query_execute` 和 `result_compute` 的复用回执带 `cached` 和 `cache_age_ms`。

`skill_load(id, resource?)` 接受已登记的 Skill 和资源 ID，默认主文档。审计回执含版本、内容哈希、是否复用、剩余字节与资源数。当前任务收到有界正文供推理，原安全判断和工具能力仍由服务控制。

## Phase 4 展示入口

`presentation_publish({version: 1, components})` 在任务内暂存经过数据绑定校验的组件树，完成原有答案复核后随任务一起提交。输入结构和图形字段见 [展示协议](presentation-protocol.md)。自定义组件树的回执仅包含 `surface_id` 和 `revision`。同一工具也接受 `{dashboard: {result_id, dimension, measure, title, rows, dimension_label?, measure_label?, kind?}}`，合并精确复核与视图暂存，额外返回分组、数值的原始引用和回答指引。已认证客户端通过 `GET /v1/tasks/:id/presentation` 读取重新鉴权的 A2UI 快照。工具没有源库权限。纯展示可以直接复用已有 Result ID。

## Phase 1 公共合同

```ts
interface ExecuteCodeInput {
  language: "python";
  code: string;
  inputs: Record<string, string>; // alias → Result ID
  timeout_ms?: number;
}
interface ExecutionResult {
  execution_id: string;
  status: "succeeded" | "failed" | "timed_out" | "cancelled";
  duration_ms: number;
  stdout?: string;
  stderr?: string;
  datasets: { alias: string; result_id: string; row_count: number; completeness: "complete" | "partial" }[];
  artifacts: { id: string; result_id: string; filename: string; format: "csv" | "json"; synthetic: boolean }[];
  environment?: { sdk: "2"; python: string; packages: Record<string, string>; lock_sha256: string; seed: 42 };
  error?: { code: string; message: string; retryable: boolean };
}
```

- 严格 JSON schema 拒绝额外字段。建议初值为 64 KiB UTF-8 代码、8 个输入、8 个输出；别名匹配 `^[A-Za-z][A-Za-z0-9_]{0,31}$`，结果 ID 复用现有校验。允许空输入（如纯模拟），产物标记无源模拟并不得支持源数据结论。时间建议默认 30 秒、上限 60 秒，并取剩余任务预算最小值。
- `execute_code` 需要 `analysis_plan` 的就绪口径，进入同一澄清门和复核失效规则。服务端对启用状态、能力、剩余资源和权限二次检查。工具输出返回有界摘要和引用，轻量镜像的 `artifacts` 是空数组；科学镜像用 `workspace.export` 声明附件，依赖版本来自独立健康探针，详见 [7A 计算附件](workspace-design.md#7a-计算附件)。业务证据专用多粒度结果拒绝作为计算输入。无输入或含明确模拟数据的任务产出带 synthetic 标记，复核以 `limited` 和明确限制提交。
- 注册成功才对模型返回 ID。语句错误、隔离不可用、授权失败、预算超额、格式不可信、取消或超时返回稳定错误。任务取消或被关闭后不得发布迟到结果。单工具调用按 `(sessionId, taskId, toolCallId)` 幂等；重复报送同一调用不产生双倍文件或配额。
- 现有 [sanitizeArgs](../../src/agent/runtime.ts#L1103) 只截断长字符串，`tool_started` 需要在发送前对 `execute_code` 做专项投影，仅保留语言、输入引用与代码 hash。执行正文单独保存在已授权的 Workspace 记录。错误详情、任务事件及历史投影也要施加相同的敏感字段和体积限制。

## 可信 TypeScript 接口

```ts
interface AnalysisRuntime {
  execute(context: AuthorizedTask, request: ExecuteCodeInput, signal: AbortSignal): Promise<ExecutionResult>;
}
interface DatasetAdapter {
  prepare(context: AuthorizedTask, inputs: Readonly<Record<string, string>>, signal: AbortSignal): Promise<InputBundle>;
  validateOutputs(bundle: OutputBundle, limits: ExecutionBudget, signal: AbortSignal): Promise<ValidatedOutputs>;
}
interface SandboxManager {
  health(): Promise<IsolationHealth>;
  // 收到 abort 后由 runner 终止执行单元，并可查询或回收。
  run(job: JobEnvelope, signal: AbortSignal): Promise<OutputBundle>;
}
```

`AuthorizedTask` 包含 owner/session/task、可信工具调用 ID、许可上下文和剩余预算，且不送入 Python。首版 adapter 从 ResultStore 分行转换输入，runner 通过 HTTPS 和 stdin/stdout 交换有上限的 JSON 请求/结果。任务包只含执行 ID、时限、代码与已授权的 typed rows。Python SDK 提供 `workspace.describe(alias)`、`workspace.load(alias)` 和 `workspace.save(alias, rows, schema=[(name, type), ...])`。内部接口、HTTP 配置和 SDK 示例见 [运行说明](../../sandbox/README.md)。

## Pi 轮次与响应边界

`turn_started` 补充当轮的 `model` 与 `thinking_level`。Pi SDK 发出助手消息的 `message_end` 后，运行时追加 `model_response` 事件，记录 `turn`、`has_tools`、可用的 `stop_reason`、`input_tokens` 和 `output_tokens`。该事件不含消息正文或工具参数。`usage` 仍是轮次结束的累计用量快照，可能晚于工具执行。

调用链按任务和事件序号还原步骤，工具按 `call_id` 配对，数据源请求按对应的请求 ID 配对。模型响应计时从该轮开始至同轮首次响应完成，包含网络和 SDK 开销。报告只读取 `reasoning_delta` 是否出现，丢弃正文、原始工具载荷及未成功查询的 SQL。已获授权的保存结果仍可单独查看查询依据。

## Phase 5 事件与交互入口

模型工具集合在 Phase 5 不变。`DATA_AGENT_V2_UI_EVENTS` 只增加任务事件和一个已认证的客户端端点。

- 事件：`dataset_ready`、`artifact_ready`、`ui_message`、`ui_ready`、`ui_error`。`ui_message` 的在线帧携带经 Schema 校验的 A2UI 消息；持久与重放日志只保留 `bytes` 和 `digest`。
- `GET /v1/tasks/:id/presentation`：任务运行中返回暂存视图（`status: preview`），完成后返回已提交视图（`status: published`）。两者都重新鉴权并重新编译。
- `POST /v1/tasks/:id/interaction`：`{surface_id, revision, idempotency_key, action, …}`，`action` 为 `filter`、`clear`、`simulate`、`restyle`。回复 `{status, revision, base_revision, mode, messages, review, view, change, replayed}`。版本冲突 409，任务或视图不存在 404，幂等键复用 400。
- 交互只读已保存结果，不查询源库，不调用模型；每次被接受的交互 revision 加一。

## Phase 7.5 兼容协议

- 声明层为对象根及全部为对象的联合根补齐 object，移除无关元数据，保留同名业务字段。Google API 在无 anyOf 冲突时将 oneOf 投影成 anyOf。工具和参数描述分别限制到 1400 和 512 个字符。非对象根报错包含工具名。400 只提示可能原因，技术详情保留供应商错误。
- analysis_review 仍接受 refs。数值摘要可传 findings，每项含 label、value_ref，可选 column 和 format（exact 或 currency）。示例见下方。服务端按会话读取单元格，同次复核复用同一行，拒绝越界、声明列不符、重复绑定及非十进制值。截断或模拟结果仍需 limited 和限制说明。currency 按十进制文本四舍五入至两位，不补猜币种，原始值保存在结果中。
- 当模型单独输出 [[findings]] 时只展开当前复核授权的摘要。普通正文仍走原引用检查，计划或计算变化使旧绑定失效。evidence_status 的 bound 表示使用服务端数值摘要，reviewed 表示引用集合通过核对，limited 表示有明确限制，unverified 表示无完整复核或任务未完成。状态与 task.status 分开。复核不能证明指标名、因果解释和业务口径正确。
- 计算失败或缺交付物时返回 incomplete 和 COMPUTATION_INCOMPLETE、COMPUTATION_UNCITED、VIEW_INCOMPLETE 或 QUERY_INCOMPLETE。deliveries 包含执行回执，recovery_results 只包含仍可用的结果 ID，results 保留历史失败尝试。单次任务内重复失败的相同计算参数受到拦截，Worker 故障时同时暂停本轮两种本地 SQL 工具，下一次任务重新判断。精确单值预览提示直接引用。
- POST /v1/sessions/:id/tasks 支持 context 中的 reply_to 与 recovery="continue"。只接受同会话中有已存结果的 failed 或 incomplete 任务，拒绝外加库表范围和从 verify 任务直接进入。允许访问该会话授权的已存结果，保留就绪口径，禁止源库工具、管理操作。服务端同时限制声明和实际执行。新任务另计预算，旧任务不被覆盖。切换模型、查看表格、编辑原问题分别由用户触发，编辑不会自动发送。

```json
{"status":"supported","findings":[{"label":"金额中位数","column":"median","value_ref":"res_0123456789abcdef0123#row=0&col=1","format":"currency"}]}
```
