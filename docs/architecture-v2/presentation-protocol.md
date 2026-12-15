# Phase 4 展示协议与数据绑定

[PresentationRuntime](../../src/presentation/runtime.ts) 接收模型的组件树，通过 [DataBindingResolver](../../src/presentation/bindings.ts) 复用工作空间授权，再由 [A2UIAdapter](../../src/presentation/adapter.ts) 编译 A2UI v1.0 消息。浏览器用 [项目 Lit 目录](../../web/presentation/index.js) 挂载在原生工作台。原 ChartSpec、图解和 d4t4-view 继续可用。

## 聊天附件与来源展示

输入框支持选取、拖入和粘贴文件。发送前使用浏览器本地预览，按会话隔离文件草稿。移除、发送或切换草稿时释放预览地址。手机竖屏有足够空间时以两列展示，多文件在较矮的窗口内可横向滚动。发送前检查模型的图片能力，等待澄清时隐藏附件控件。请求被拒绝时保留原稿，编辑历史消息时需要重新附图。

用户消息使用 `task.attachments` 显示文件名及大小，表格结果可从“查看数据依据”打开。结果、图表和单元格证据通过 `upload.filename`、`upload.sheet` 和导入时间说明文件来源，不提供原始 SQL 收藏入口。后续计算保留父结果链接。发布生成式视图时仍需完成原有数据绑定和证据复核。

## 工作台的提问与证据交互

流式文本和历史回答采用相同的正文排版。段落与列表使用 16px 常规字重和 1.8 倍行高，首段保留语义标记。只对 Markdown 强调和带引用的数值适度加重，引用按钮仍指向原始证据。中文优先使用本机苹方、Noto Sans SC 或微软雅黑，英文和数字使用系统界面字体。代码与表格保持原有排版。

- [输入区](../../web/chat-composer.js)只在当前页面内存中按账号和会话保留草稿，切换账号或刷新页面即清空。首次连接前写好的问题可带入会话，目标已有草稿时由用户决定是否追加。空白输入不能发送。
- 提交后跟随本轮进度，结束时定位到结论或失败卡。用户向上回看时保留阅读位置，并提供返回本轮的入口。打开历史会话时，键盘焦点从最新回答开始。正文后有聚焦时显示的「跳到追问」。手机上的模型、范围或思考强度菜单逐层退出，关闭「分析设置」后焦点回到原入口。
- 未命名会话用首问命名，命令搜索也匹配数据库名。证据按问题分组，正文依据、结果列表和命令面板共用名称，依次采用结果标签、同轮已发布视图中的表名或分组标题、字段摘要。任务编号、轮次和详细预算放在「证据 → 执行」。普通回复预览显示可读摘要，保留原文和底层引用。
- 提交未获确认时，原问题及其引用留在发起请求的会话。空白编辑区可自动恢复原问题，已有新内容时提供追加操作，超长或引用冲突时保留两份输入。网络中断时服务端可能已收到请求，因此不会自动重发。切换会话失败时标明目标和当前会话，等待用户重试或确认留在当前会话。
- [工作台](../../web/index.html)只把回答原文作为核对语境。精确值、来源行和 SQL 来自同一授权响应。结果引用按从零开始的列索引定位，界面列号从 1 开始。来源表可单独横向滚动并接受键盘焦点。查询时间按本地时区显示，详情保留原时间戳。网络异常可原地重试，来源缺失或无权访问时可返回原回答。关闭弹窗后恢复原先折叠的证据栏。
- 连接表单的字段检查与只读说明用于交互反馈。连接授权、跳板机确认、只读验证、工作区写入范围和证据访问仍由原服务端逻辑约束。

### 每轮分析详情

工作台沿用 `POST /v1/sessions/:id/diagrams`。以任务为目标时，服务端将已有事件和获准访问的证据投影成 `schema_version: 2` 的报告。四个入口共用一个查看器，按需生成，切换视图会取消前一次加载。即使没有图表或可连线的结果，也能查看调用记录。单个结果和图表的血缘、单个业务结果的指标图、库表关系图继续使用 Archify。

| 请求 | 展示内容 | 缺少记录时 |
| --- | --- | --- |
| `lineage` | 轮次跳转、模型与档位、工具用途和回执、澄清、重试、失败及结果入口。正常的数据源请求可在「全部」展开 | 标明记录缺失或不完整。推理事件仅标注是否出现 |
| `metric` | 分别列出用户确认、计划、实际指标定义与筛选、图表口径、结果字段及复核限制 | 按已有材料展示，不从列名推测公式。没有相关材料时隐藏入口 |
| `timing` | 总历时按等待确认、工具、模型响应的优先级对时间区间去重，其余归入未归因。排队时间另列，数据源占用与工具可能嵌套 | 仅展示存在的边界或单独上报的时长，缺少响应事件的旧任务不估算模型用时 |
| `brief` | 从已完成回答提取核心结论和分节发现，配合已有图表、原始引用值、统计范围和限制。只展示回答中实际出现的建议 | 缺失的证据标记为不可用。无法嵌入图表时保留文字和引用 |

报告 HTML 在隔离的 iframe 中展示，下载后可离线打开。在线编号由父页面按当前报告的链接索引解析，离线编号跳到文内原值。按节追问需要用户编辑并主动提交，查看报告不会产生模型调用或源库查询。报告和源文件按会话归属读取。共享会话还校验当前授权、来源血缘和资产版本，旧版无版本标记的共享文件需从仍获授权的记录重新生成。私人会话已存的旧版分析图仍可打开。

### 对话内的分组图表

- [筛选组件](../../web/presentation/selector.js)沿用 Select 的单值合同。至多 8 个短选项直接平铺，同年且不重复的 ISO 日期显示月日和星期。跨年、有歧义或带具体时刻的值保留原文。长列表或长标签用可搜索的内嵌列表，支持方向键、回车及 Esc。筛选保留原值、类型和顺序。
- [分组视图](../../web/presentation/state.js)根据组件结构和绑定识别同一结果的维度、度量、图、表及摘要。选择一项后，图保留完整序列并突出匹配点，表只列匹配行。仅匹配一行时显示该行度量，可直接查原始单元格。原文引用保留最初复核的两个单元格。展示值按字符串分组，不对金额等小数重新舍入。其他布局、跨结果联动和独立画布继续使用各自的筛选与展示方式。
- 悬停预览和切换表格只改变本地显示。选择、清除和切换柱状或折线沿用原交互队列。当前筛选读数与固定的原回答引用分开显示。独立控件列出联动的图表或明细表。查证时保留已知业务名称和维度，有 SQL 时在详情入口明示。
- 「追问此视图」仅对已发布的视图开放。保存队列完成后以单个可移除标签展示已选范围，重复选择更新标签，保留输入原文。保存失败恢复上次确认的选择。选择操作不调用模型或查询源库。发送时按[视图追问合同](tool-contracts.md#已发布视图的追问)校验版本，过期时保留草稿，由用户重新选择或取消引用。

## 7C 持久画布（可选）

- 在会话内从成功发布的 Task 生成独立 board ID；原图不变。GET /v1/sessions/:id/canvases 列表，POST 同路径传 title 和 task_id。GET 子路径 /:board 可选 version 读历史。POST 子路径用当前 revision 做并发控制，支持 favorite、rename、replace、restore、interact、style、scenario、delete。跨任务 replace 只接受同会话成功视图，清空旧方案，保留外观。恢复以新版本追加，标题及收藏属于画布而非版本。
- 每会话 20 份、每份最近 30 版、单会话文件 8 MiB。元数据原子写入 canvases 目录，不存数据行。读取重做授权、血缘、原答案及摘要检查，再改写 A2UI 信封 ID。写入按会话串行，冲突返回 409。清除会话一并删除。
- 纯视觉操作不新增模型任务。逐层筛选只作用于同一已投影结果的图表和表格，字段最多 100 个候选值；下钻是临时状态，重新挂载重置。模拟以已复核数值为基准，两个百分比因子相乘，整数运算后舍入至分，最多保存 8 个命名方案，不作为实测证据。继续分析生成草稿，在新回答通过后由用户确认更新。

## 协议与依赖

- 采用官方 A2UI v1.0。锁定 `@a2ui/web_core@0.17.0`、`@a2ui/lit@0.17.0` 和 `lit@3.3.3`。服务端调用安装包中由官方 Schema 生成的 `CreateSurfaceMessageSchema`，浏览器先检查消息版本和目录，再使用 `MessageProcessor` 的严格校验。目录 ID `d4t4gent:analysis-v1` 是本地注册键。 [A2UI 路线图](https://a2ui.org/roadmap/) · [官方 Lit 集成](https://github.com/a2ui-project/a2ui/tree/main/typescript/renderers/lit) · [上游 Skill](https://github.com/a2ui-project/a2ui/blob/main/skills/a2ui/SKILL.md)
- 官方 VegaChart 源码有 v1 目录，npm 查询 `@a2ui/catalog-vegachart` 返回 404。本项目维护窄适配器，使用锁定的 Vega-Lite 6.5.0、Vega 6.4.2 和 Vega Interpreter 2.3.2。编译器用项目定义的编码模板和可信行生成图形，Vega 按 AST 解释内部表达式，loader 拒绝外部地址。 [上游 VegaChart](https://github.com/a2ui-project/a2ui/tree/main/typescript/catalogs/vegachart)
- ECharts 复用原同源 6.1.0 资源。Mermaid 12.4.1 由浏览器按需加载。只允许 ResultStore 的短纯文本节点名与边，由固定生成器构造语法。严格模式禁用 HTML 标签，输出使用 `img` 加载本地 Blob，释放图形时回收 URL。
- `npm run build` 生成同源 ESM 与按需图形分块，Docker 在 build stage 生成分块并复制到运行镜像。旧工作台仅在成功任务携带 `surface_id` 时加载模块。锁定版本变更后复跑浏览器、网络和安全用例。 [package-lock.json](../../package-lock.json) · [构建入口](../../web/presentation/build.mjs)

## Agent 工具

分组仪表板使用同一工具的简写形式。先确定口径并保存每组一行的完整结果，再指定分组列、数值列和要引用的零基行号。例如下列参数使用占位结果 ID。

```json
{"dashboard":{"result_id":"res_example123","dimension":"region","measure":"total","title":"各地区已支付订单金额","dimension_label":"地区","measure_label":"已支付金额","rows":[0,1],"kind":"bar"}}
```

- 简写与组件树互斥。首行固定为摘要指标，顺序来自查询，界面不重排、不聚合。支持 bar 或 line，筛选只改变图和表。服务端按原始列号复核 1 至 8 行的分组和数值，重复行去重。只有完整血缘、类型、权限和数据绑定全部通过，任务仍在运行且计划和原复核未变化时才登记复核和暂存视图。
- 已有 supported 复核的全部引用必须包含在新集合中。limited、额外证据、已有暂存视图或须说明复杂口径时沿用组件树。回执仅含标识、版本、分行引用和回答指引。普通文本分组允许模型单独回复 `[[dashboard]]`，服务端从本次已授权的绑定值逐项生成摘要。正文含其他文字时不替换。不满足文本约束的分组须手写带引用正文。两条路径都经过同一最终答案检查。摘要未单独写入快照。

`presentation_publish({version: 1, components: [...]})` 接收以 `root` 为根的组件树。模型可自由组合已注册组件。每个节点的 `id` 唯一，布局节点的 `children` 引用同一树内的子节点。每棵树最多 32 个节点、6 层深、8 个可视组件和 16 KiB 规范。严格 Schema 拒绝未知字段、重复或未挂载节点、循环、模板路径、动作及代码。

| 组件 | 输入与行为 |
| --- | --- |
| Row、Column、Grid、Card、Tabs | `children` 和可选短标签。Tabs 用键盘可操作的原生按钮切换布局。 |
| Text | 短纯文本标签，用于界面说明。 |
| Metric、EvidenceLink | `result_id`、`field`、零基 `row`。仅显示经过精确单元格复核的原值，点击进入现有证据面板。 |
| DataTable | `result_id` 和 `fields`。可选 `column_labels` 与字段一一对应。每页 10 行，单元格保留来源行列号。 |
| Select、Slider、DateRange | `result_id` 和 `field`。按类别、数值下限或 ISO 日期范围筛选图表和表格。控件同一结果的条件取交集，指标保留原复核口径。 |
| ECharts | `result_id`、`kind`、`fields`。见字段约定。 |
| VegaLite | `result_id`、`mark`、`fields`。支持 bar、line、point、area，字段顺序为类别、度量、可选分面列。至多 6 个分面。 |
| Mermaid | `result_id` 和两个边字段，依次为起点和终点。至多 36 条边。 |
| Artifact | `result_id` 和 `artifact_id`。渲染同会话、同结果且已保存的旧图表快照。归档保留历史证据。 |

ECharts 字段按下表顺序传入。分析环节先计算五数概括、累计值和分箱。图表层进行有限的坐标转换，精确值由表格、Metric 或证据面板呈现。非数值、非有限数值、溢出及无法用 JS 安全绘制的范围会被拒绝。

| kind | fields |
| --- | --- |
| bar、line | 类别、1–5 个度量 |
| scatter | X、Y |
| combo | 类别、柱度量、折线度量，使用左右纵轴 |
| boxplot | 类别、最小、Q1、中位数、Q3、最大 |
| sankey | 起点、终点、正权重，要求无环且至多 80 个节点 |
| waterfall | 类别、起始、结束 |
| distribution | 分箱标签、非负计数 |

## 生命周期与安全

1. 自定义组件树通过已确认口径的 `analysis_plan` 和 `analysis_review` 先记录精确引用。工具读取可信 owner/session/task。绑定一到四份同会话结果，每份至少一个已复核的显示单元格。Metric 和 EvidenceLink 各自要求精确引用。复核状态为 limited 时浏览器标明限制。
2. Workspace 在读取前确认所有者、共享资产的当前授权和版本，以及完整上游血缘。拒绝失败、截断、模拟、多粒度业务证据、跨会话及不完整血缘。每份结果 1–500 行、源文件最多 4 MiB，只投影所声明列，至多 16 列，投影与旧 Artifact 合计 500 KiB。A2UI 消息总量至多 600 KiB。读取后重检共享资产版本。结果字符串与字段均作为惰性数据，不进入表达式或代码。旧图表快照清除源 SQL。
3. 自定义组件树的工具回执中仅有 `surface_id` 和 revision。任务内最后一次合格调用进入暂存，与当前复核对象绑定。取消、澄清、复核失效或最终答案未通过时，暂存图不会提交。任务成功时，历史原子记录规范、摘要和 ID，不再次复制结果行。终态 SSE 携带 ID，旧客户端可忽略。
4. `GET /v1/tasks/:id/presentation` 用任务、会话和当前结果权限重新编译，复核最终答复引用，比较已保存摘要，返回 `{revision,messages,review}`，标记 `private, no-store`。指纹覆盖 owner、session、复核口径、精确引用和已绑定消息。HTTP 重查失败时，原答案和旧产物仍照常展示。完成态、重启和历史路径均使用这个入口。Phase 4 每任务固定 revision 1。
5. A2UI 输入只有本地目录节点 ID、类型、数据槽和子组件。数据库值经 Lit 文本插值或 canvas 图表数据处理。运行时不接收模型 HTML、SVG、JavaScript、URL、图表 option、回调、A2UI 表达式或 RPC。交互全在浏览器完成。ECharts 点选以及表格和指标引用返回原结果地址。

## Phase 5 流式、局部更新与交互（已实现）

`DATA_AGENT_V2_UI_EVENTS=1` 在工作空间和展示运行时之上启用本节；关闭时保持 Phase 4 行为（每任务一份完成态快照）。开关定义在 `src/config.ts`，只有工作空间和展示同时开启才生效。

### 事件

| 事件 | 何时发布 | 数据 |
| --- | --- | --- |
| `dataset_ready` | `query_execute`、`query_explain`、`result_compute`、`result_transform`、`execute_code` 成功提交结果后 | `result_id`、`tool`、`rows`、`truncated` 或 `completeness`、`cached`。只有标识和计数。 |
| `artifact_ready` | 图表或图解保存成功后 | `artifact_id`、`kind`。 |
| `ui_message` | 每次 `presentation_publish` 暂存成功后 | `surface_id`、`revision`、`base_revision`、`status: preview`、`change`、`mode`、`review`、A2UI `messages`。 |
| `ui_ready` | 任务成功且暂存视图已提交 | `surface_id`、`revision`、`status: published`。 |
| `ui_error` | 复核失效、取消、任务未通过最终复核 | `surface_id`、`revision`、`code`、`message`。 |

`ui_message` 的 A2UI 消息只发给当前在线订阅者。持久事件日志和重放日志只保留 `bytes` 与 `digest`，不含绑定行和源 SQL；重连收到这种事件时客户端改走快照端点。`EventBroker.publish` 的 `persist` 投影实现这一点，先写可恢复状态再通知。所有事件在开关关闭时不发布。

### 预览、晋升与撤回

- 任务运行中，`GET /v1/tasks/:id/presentation` 返回暂存视图，`status: preview`，每次读取都重新鉴权并重新编译。复核约束见上文“生命周期与安全”。图表和表格还可包含同一授权结果的其他行。界面标注“分析进行中 · 筛选不保存”，预览期间可以查看明细，不能提交换图操作。
- 复核被 `analysis_plan`、`ask_user` 或任何分析执行工具使失效时发布 `ui_error`，客户端移除预览；重新复核后的暂存从 revision 1 重新开始。
- 任务成功时先提交视图再发布 `ui_ready`，客户端用快照替换预览。取消、超时、未通过复核或会话清除都不会留下 surface。

### 交互端点

`POST /v1/tasks/:id/interaction` 只接受已发布视图，使用现有身份、同源校验和 JSON 体。

```json
{ "surface_id": "ui_task_…", "revision": 3, "idempotency_key": "…", "action": "filter", "component_id": "region", "value": "华东" }
```

| action | 参数 | 行为 |
| --- | --- | --- |
| `filter` | `component_id`、`value` | 校验值确实在已保存数据内（类别相等、数值在范围内、日期在范围内），写入视图状态。 |
| `clear` | 可选 `component_id` | 清除一个或全部筛选。 |
| `simulate` | `component_id`、`percent` | 只接受 `WhatIf`，百分比为整数且在组件声明的范围内。 |
| `restyle` | `component_id`、`kind: bar \| line` | 只切换柱状与折线，绑定不变。 |

- 回复是 `{status, revision, base_revision, mode, messages, review, view, change, replayed}`。`mode` 为 `state`（无消息）、`patch`（A2UI `updateDataModel`，仅 `/nodes/<slot>`）或 `replace`。
- 每次被接受的交互 revision 加一。版本不匹配返回 409 `REVISION_CONFLICT` 并带当前版本；重复的幂等键返回原回复 `replayed: true`，同一键用于不同请求体返回 400。任务、视图不存在或会话已清除返回 404。
- 服务对同一 surface 串行化读改写。交互只读取已保存结果，不查询源库，不调用模型。
- 视图状态（筛选与情景）随视图记录持久化，重载和历史恢复时回到界面。

### 组件扩展

- `Select`、`Slider`、`DateRange` 可声明 `link: [{result_id, field}]`，最多三项。联动字段必须存在于被关联结果，并满足控件自身的类型约束。联动只按声明的字段筛选，不做隐式关联。
- `WhatIf` 绑定一个已复核的数值单元格和整数百分比范围（默认 −50 到 100，步长 5）。界面显示基准值、证据入口和线性估算值，估算值标注为模拟值，不保存为结果，也不改变其他面板。
- `DateRange` 只接受 `YYYY-MM-DD` 文本或 UTC 午夜时间戳。驱动的 `date` 列会按宿主时区解析为本地午夜，再以 ISO 时间戳入库，在非 UTC 宿主上可能整体偏移一天，因此这类列必须以文本日期重新取数。

### 已知限制

- 交互没有单独限流；单次请求的工作量由 16 KiB 规范、500 行和 500 KiB 投影上限约束。
- 幂等缓存为进程内 512 条，重启后同一键会按当前版本重新处理。
- 预览期间筛选只在前端生效，不持久化。
- 局部更新只覆盖节点内容变化；节点集合、顺序或绑定结果变化时客户端整体重新挂载。
