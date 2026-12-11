# Phase 4 展示协议与数据绑定

[PresentationRuntime](../../src/presentation/runtime.ts) 接收模型的组件树，通过 [DataBindingResolver](../../src/presentation/bindings.ts) 复用工作空间授权，再由 [A2UIAdapter](../../src/presentation/adapter.ts) 编译 A2UI v1.0 消息。浏览器用 [项目 Lit 目录](../../web/presentation/index.js) 挂载在原生工作台。原 ChartSpec、图解和 d4t4-view 继续可用。

## 协议与依赖

- 采用官方 A2UI v1.0。锁定 `@a2ui/web_core@0.17.0`、`@a2ui/lit@0.17.0` 和 `lit@3.3.3`。服务端调用安装包中由官方 Schema 生成的 `CreateSurfaceMessageSchema`，浏览器先检查消息版本和目录，再使用 `MessageProcessor` 的严格校验。目录 ID `d4t4gent:analysis-v1` 是本地注册键。 [A2UI 路线图](https://a2ui.org/roadmap/) · [官方 Lit 集成](https://github.com/a2ui-project/a2ui/tree/main/typescript/renderers/lit) · [上游 Skill](https://github.com/a2ui-project/a2ui/blob/main/skills/a2ui/SKILL.md)
- 官方 VegaChart 源码有 v1 目录，npm 查询 `@a2ui/catalog-vegachart` 返回 404。本项目维护窄适配器，使用锁定的 Vega-Lite 6.5.0、Vega 6.4.2 和 Vega Interpreter 2.3.2。编译器用项目定义的编码模板和可信行生成图形，Vega 按 AST 解释内部表达式，loader 拒绝外部地址。 [上游 VegaChart](https://github.com/a2ui-project/a2ui/tree/main/typescript/catalogs/vegachart)
- ECharts 复用原同源 6.1.0 资源。Mermaid 12.4.1 由浏览器按需加载。只允许 ResultStore 的短纯文本节点名与边，由固定生成器构造语法。严格模式禁用 HTML 标签，输出使用 `img` 加载本地 Blob，释放图形时回收 URL。
- `npm run build` 生成同源 ESM 与按需图形分块，Docker 在 build stage 生成分块并复制到运行镜像。旧工作台仅在成功任务携带 `surface_id` 时加载模块。锁定版本变更后复跑浏览器、网络和安全用例。 [package-lock.json](../../package-lock.json) · [构建入口](../../web/presentation/build.mjs)

## Agent 工具

`presentation_publish({version: 1, components: [...]})` 接收以 `root` 为根的组件树。模型可自由组合已注册组件。每个节点的 `id` 唯一，布局节点的 `children` 引用同一树内的子节点。每棵树最多 32 个节点、6 层深、8 个可视组件和 16 KiB 规范。严格 Schema 拒绝未知字段、重复或未挂载节点、循环、模板路径、动作及代码。

| 组件 | 输入与行为 |
| --- | --- |
| Row、Column、Grid、Card、Tabs | `children` 和可选短标签。Tabs 用键盘可操作的原生按钮切换布局。 |
| Text | 短纯文本标签，用于界面说明。 |
| Metric、EvidenceLink | `result_id`、`field`、零基 `row`。仅显示经过精确单元格复核的原值，点击进入现有证据面板。 |
| DataTable | `result_id` 和 `fields`。每页 10 行，单元格保留来源行列号。 |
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

1. Model 通过已确认口径的 `analysis_plan` 和 `analysis_review` 先记录精确引用。工具读取可信 owner/session/task。绑定一到四份同会话结果，每份至少一个已复核的显示单元格。Metric 和 EvidenceLink 各自要求精确引用。复核状态为 limited 时浏览器标明限制。
2. Workspace 在读取前确认所有者、共享资产的当前授权和版本，以及完整上游血缘。拒绝失败、截断、模拟、多粒度业务证据、跨会话及不完整血缘。每份结果 1–500 行、源文件最多 4 MiB，只投影所声明列，至多 16 列，投影与旧 Artifact 合计 500 KiB。A2UI 消息总量至多 600 KiB。读取后重检共享资产版本。结果字符串与字段均作为惰性数据，不进入表达式或代码。旧图表快照清除源 SQL。
3. 工具回执中仅有 `surface_id` 和 revision。任务内最后一次合格调用进入暂存，与当前复核对象绑定。取消、澄清、复核失效或最终答案未通过时，暂存图不会提交。任务成功时，历史原子记录规范、摘要和 ID，不再次复制结果行。终态 SSE 携带 ID，旧客户端可忽略。
4. `GET /v1/tasks/:id/presentation` 用任务、会话和当前结果权限重新编译，复核最终答复引用，比较已保存摘要，返回 `{revision,messages,review}`，标记 `private, no-store`。指纹覆盖 owner、session、复核口径、精确引用和已绑定消息。HTTP 重查失败时，原答案和旧产物仍照常展示。完成态、重启和历史路径均使用这个入口。Phase 4 每任务固定 revision 1。
5. A2UI 输入只有本地目录节点 ID、类型、数据槽和子组件。数据库值经 Lit 文本插值或 canvas 图表数据处理。运行时不接收模型 HTML、SVG、JavaScript、URL、图表 option、回调、A2UI 表达式或 RPC。交互全在浏览器完成。ECharts 点选以及表格和指标引用返回原结果地址。

## Phase 5 接口

在现有 EventBroker 中加入 `dataset_ready`、`ui_message`、`ui_ready`、`ui_error`、`artifact_ready`。先写可恢复状态，再通知提交。消息仍由适配器产生，通过 Schema 与证据门。SSE 按 `Last-Event-ID` 和 revision 重放，窗口断档走快照端点。事件回传使用现有身份，校验 CSRF、revision、action 和幂等键。当前终态入口可作为兼容路径。

继续实现已认证的局部更新、持久筛选状态与下钻。视觉变更沿用已有 Result ID，重绑或计算变更重新验证。Phase 4 已实现同一视图内的浏览器筛选。跨任务事件回传、同 surface 多 revision 和流式晋升由 Phase 5 实现。
