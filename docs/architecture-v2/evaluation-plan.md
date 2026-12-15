# 评测方案与 Phase 0 实测

用三层证据做新旧架构对照。第一层是冻结真值/安全回归，第二层是脚本化 Pi provider + PGlite，第三层是固定真实模型 + 同一份合成数据。第一、二层适合作为回归，第三层用于评估 Agent 自行选路、真实 token 和响应时间。真实环境的资源与浏览器首绘各自独立量化。

## 2026-12-15 核心注册与动态声明的独立对照

运行 `node --import tsx docs/architecture-v2/evaluate-v2.ts --driver reference --variant v2 --output .tmp/full.json`。其余三组分别追加下表开关并指定不同输出路径。四组均使用同一合成 PostgreSQL 数据、Pi 回环、Workspace、Skills、Presentation 和 UI 事件，无源侧可写 Workspace，未启用 Python。每条记录保存注册名称，汇总按场景取首任务首次请求的中位数。

| 追加参数 | Pi 注册 | 首轮声明 | 参数 Schema B | 含包装声明 B | 通过 / 跳过 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 无 | 27 | 27 | 22,719 | 32,721 | 11 / 1 |
| `--lean-tools` | 27 | 12 | 6,012 | 10,065 | 11 / 1 |
| `--core-tools` | 22 | 22 | 20,489 | 29,239 | 11 / 1 |
| `--lean-tools --core-tools` | 22 | 11 | 5,906 | 9,677 | 11 / 1 |

已执行场景的完成、真值与证据覆盖均为 100%，工具调用中位数为 4，源 SELECT 中位数为 1。每组多数据集科学计算因未使用隔离 runner 跳过。[核心专项](../../tests/core-tools.test.ts)另测数据发现、会话重连回滚、组租期、SQL 与旧 HTTP 计算结果、图表和快照。参考驱动指定调用顺序，不能推断真实模型选路、Token、缓存费用和生产延迟。推广前按同一矩阵运行授权真实模型，记录失败样本。

## Phase 7B 真实模型小样本

同一 Pi 渠道 deepseek-v4.1-flash-1017，medium，输出上限 4096，16 轮、20 次查询预算、180 秒。两组都是 v2，均启用 Workspace、Skills、Presentation 和 UI_EVENTS，未运行 Python。对照组不开工具精简，实验组只加 --lean-tools。先前未固定输出上限的探测和联调不计入下表。只使用合成 PGlite 数据。

| 场景 | 组别 | 结果 | input / cacheRead / output | 工具 / 源 SELECT | 执行 ms |
| --- | --- | --- | --- | --- | --- |
| 单指标 1 | 完整 | 通过 | 14839 / 14720 / 245 | 2 / 1 | 19781 |
| 单指标 2 | 完整 | HTTP 400 | 无用量回执 | 0 / 0 | 8072 |
| 单指标 1 | 精简 | 通过 | 12606 / 6144 / 122 | 1 / 1 | 14811 |
| 单指标 2 | 精简 | 通过 | 8509 / 10240 / 128 | 1 / 1 | 10785 |
| 仪表板 | 完整 | 通过 | 11626 / 103168 / 1605 | 7 / 2 | 118827 |
| 仪表板 | 精简 | HTTP 400 | 5306 / 21376 / 613（部分） | 4 / 0 | 40801 |

可用回执的 cacheWrite 均为 0。首轮工具数 27→12，参数 JSON 22,784→6,234 B（减少 72.64%），含包装声明 32,342→10,287 B。只比较同一轮声明，后续工具集会变化。两组均有失败，不能把失败任务的低用量当作节省；SDK 未提供有效价格，不能把 0 解释为免费。样本不足以判断稳定性或生产成本。原始任务正文和请求不纳入版本库。

复跑：指定 `--driver model --variant v2 --case single-metric --repeat 2 --thinking medium --max-output-tokens 4096 --pi-provider <provider> --pi-model <model> --output <独立文件>`，第二组追加 `--lean-tools`，另测 dashboard。只使用已授权的测试渠道。离线执行 `node --import tsx docs/architecture-v2/evaluate-v2.ts --driver reference --variant both --lean-tools` 不测真实 token。没有隔离 runner 时 v2 多数据集为跳过，不计入完成率。

## 复核与工具精简对照

- `node --import tsx --test tests/review-recovery.test.ts tests/grounded-clarification.test.ts`：回环模型捕获 Pi 声明、校验作用域与重复使用旧结果的拒绝路径。统计的是工具参数 JSON 的 UTF-8 大小，不含描述和提供商封装。
- `node --import tsx docs/architecture-v2/browser-fixture.ts --recovery`：启动合成销售会话，观察第六问里的错行引用。检查两条来源、复核、取消/确认重算、修改口径草稿、侧栏定位及移动端预览。书签只标记当前打开的对话，不持久化。
- `node --import tsx docs/architecture-v2/evaluate-v2.ts --driver reference --variant both --compact-tools`：只给 v2 开启精简。对比时另跑同版去掉该开关，指定不同的 `--output`。真实模型需授权渠道并用相同模型、数据、预算和 thinking；记录 SDK 报告的 cost（不等同供应商账单）。legacy 不启用 Python；v2 需显式授权评测账户 account/eval 并配置已验收的 runner。参考驱动加 --science 将运行两个独立查询、Python 本地关联、结果逐行核对和 CSV 回执检查，缺少 runner 时非零退出。多数据集任务缺少成功的 Python 执行不能通过验收。

## 可复跑的离线基线

从项目根运行 `node --import tsx docs/architecture-v2/baseline.ts`。脚本用临时目录和两个回环端口启动 PGlite 与本地 provider，不加载项目环境文件、连接生产源库或调用外部模型。它记录真实 Pi 工具定义，执行结果存储、图表、复核和跨轮复用，验证每轮主结论的精确单元格及跨 owner 拒绝。执行与类型检查结果见 [progress.md](progress.md)。

| 工具能力 | 模型工具数量 | 参数 schema JSON UTF-8 字节数 |
| --- | ---: | ---: |
| 完整工具工厂 | 27 | 15,025 |
| 支持 EXPLAIN 的 PostgreSQL，无源侧 workspace | 24 | 14,510 |
| Doris 能力过滤仿真，无源侧 workspace，支持 EXPLAIN | 23 | 13,975 |
| Doris 能力过滤仿真，无源侧 workspace，不支持 EXPLAIN | 22 | 13,676 |

参数字节用各 `tool.parameters` 的 JSON 数组计量，排除说明。捕获第一条真实 Pi → 回环 provider 请求中的完整 `tools` 数组为 **24 个工具、22,463 B**，包含描述和供应商包装。记录点随账户能力、故障暂停或修复轮次变化时应单列，字节数不能换算成真实模型 token。

| 合成场景 | 工具调用 / 模型轮次 | 执行 / 任务总耗时 | 源 SELECT / 预检 / 控制 | 主结论精确引用 | 图表服务端就绪 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 单指标计数 | 1 / 2 | 248 / 253 ms | 1 / 1 / 6 | 1/1，3 | 不适用 |
| 地区分组、制图和证据复核 | 4 / 5 | 96 / 103 ms | 1 / 1 / 6 | 1/1，30.30 | 76 ms |
| 基于前一轮结果求和 | 1 / 2 | 1,508 / 1,512 ms | 0 / 0 / 0 | 1/1，35.35 | 不适用 |

以上为一次 Windows/Node 24.14.0 运行。三题每个模型轮次固定回传 100 input/12 output token，分别累计 200/24、500/60、200/24，用于验证计量接线。第三题首次启动本地 worker，耗时不能作为重复计算的长期分位数。图表时间从任务创建到服务端保存/编译产物和成功 `tool_finished`；浏览器可见时间需单独测量。

## 真实模型首轮

对同一提交的独立副本，复用 `scripts/evaluate-answer-experience.ts`，使用文档中已有的「国产-envision」/ `deepseek-v4.1-flash-1017`、PGlite 合成数据和单题单次。早期 `deepseek-flash` 已不在该渠道，本次有效通道是此前文档用过的 v4.1 flash。连通探针 HTTP 200，4,021 ms。

| 用例 | 工具调用 / 模型轮次 | 查询预算用量 | 执行 | 答案就绪 | 自动验收 |
| --- | ---: | ---: | ---: | ---: | --- |
| 单指标（value） | 2 / 3 | 2 | 20.825 s | 20.825 s | 通过 |
| 分布柱图（distribution） | 6 / 7 | 2 | 49.203 s | 49.201 s | 图表和正文表格重复 |
| 描述统计（descriptive） | 4 / 5 | 0 | 35.549 s | 35.549 s | 通过 |
| 计划与复核（descriptive-plan） | 6 / 6 | 0 | 51.950 s | 51.950 s | 通过 |
| 指标口径澄清（clarification） | 7 / 8 | 4 | 51.924 s | 51.999 s | 澄清前执行了聚合探查 |
| 因果边界（boundary） | 7 / 7 | 4 | 45.588 s | 45.586 s | 回答超过用例长度要求 |

6/6 任务结束为 `succeeded`，3/6 通过现有自动体验规则。描述统计两题在任务前准备完整结果，任务本身未回源；正确值含 10、135.625 和 320。分布题主值为 US 560.74；口径题按支付时间查出 2 单；因果题报告 100 降至 80，给出了两期取值证据并明确无法证明原因。体验验收依然需要人工核准口径、主要结论与复核记录。查询预算并非物理查询次数，旧输出也不报告所有用例的真实 token、源请求分类、证据覆盖或首图时间。另行测量图表样本的结果见下节。

### 图表补充采样

同一模型与数据再跑一次 `distribution`。只在独立快照的旧评测脚本记录对象中加 `task.usage`、`task.source_requests` 及首个成功且有 `chart_id` 的 `chart_create` 完成事件到提交的时间，未改模型任务逻辑。用 `--case distribution` 单独运行。

| 采集项 | 单次结果 |
| --- | --- |
| 模型与工具 | 5 轮，5 次工具调用，10,628 input / 1,881 output / 44,928 cacheRead / 0 cacheWrite token（按 SDK 字段记录） |
| 实际源请求 | 1 次 SELECT、1 次预检、9 次元数据、18 次控制请求 |
| 首个服务端可用图表 | 20.770 秒，产物编译且工具成功；未采集浏览器首绘 |
| 最终执行与复核 | 39.150 秒；正文引用与 `analysis_review` 审核集合有一处缺失、一处未经核对，最终 `incomplete`，未发布 `answer_ready` |

这次采样可观察到已保存图表和最终证据门各自的完成时间；发布对照需继续补充真实样本和客户端时间。两次分布输出也表明单次体验验收不足以判定路由质量。

## 指标与采样合同

| 指标 | 采集点和计算 |
| --- | --- |
| 工具 schema 和路由 | 从模型实际请求记录去敏后的工具列表、参数和字节摘要；每任务计 `turn_started` 与去重 `tool_started.call_id`，区分次数、工具批次和异常修复。 |
| 真实 token / 资源 | 从 `TaskRecord.usage` 计 input/output/cache/cost，按供应商定义记录缺失值；区分压缩、重试和主轮次。耗时拆执行、等待、排队；压测记录服务/runner CPU 峰值、内存、磁盘、并发和取消退出。 |
| 查询 | 从 `source_request` 的 dispatch ID 计唯一 SELECT、metadata、preflight、control，控制/预检单列；独立记录 `queries_used`、重连、缓存命中、等待和失败尝试。 |
| 准确率 | 以冻结 fixture 的有单位、有范围和分母的 oracle 为准。整数/decimal 逐值核对；统计浮点按用例预设容差、方法与样本，不能以关键词或模型判断作为唯一证据。 |
| 证据覆盖率 | 预先列出可验证的核心数值结论；分子为正文中有已解析、授权且行列值/口径相符的主结论，分母为已定义的可验证主结论。需展示计算路径的结论同时检验多父/版本/完整性。无核心数值结论记 N/A。 |
| 首个有效视图 | 两个时钟分别为创建任务 → 首个带授权绑定的视图持久化成功，用户提交 → 浏览器首个非占位图表/表格绘制且证据可点击。无图场景 N/A；记录失败占位和重连场景。 |
| 完成率与复用 | 同时记录技术终态、自动验收和盲审得分。用 session 中持久结果重跑相关问题，核对实际回源次数、缓存身份/新鲜度是否正确以及是否重新计算。 |

## 阶段 6 对照矩阵

| 场景 | 固定真值 / 旧路径 | v2 重点 |
| --- | --- | --- |
| 单指标 / 多表关联 | 支付口径、明确过滤、JOIN 不膨胀。源 SQL 对照同一数据与索引。 | 快速路径不启动沙箱；准入和查询数无无故增长。 |
| 多数据集 / 描述统计 | 源 SQL oracle 和当前 adapter 可处理的单数据集对照。缺少原生能力记缺失。 | 两父独立取数、精确合并，缺测和版本可追踪；P50、P90、分布与保存粒度吻合。 |
| 留存和漏斗 | 重复事件、晚到、跨日时区及缺失阶段，冻结分母/去重窗口。 | 来源、比例和分母吻合，验证图表行绑定。 |
| 异常检测、假设检验、回归 | 手工标记异常和独立参考脚本、固定种子及样本。包含常量、缺失、样本过小和多重检验。 | 方法、置信区间、公式、p 值、效应量和诊断可回放；不可推出的因果结论标注限制。 |
| 多轮复用与重启恢复 | 同口径重排、切换度量、新数据到达三类对照。 | 纯视觉、合格查询重用 0 回源；有数据差距时受控回源；输出血缘和权限不失效。 |
| Dashboard、自定义图表、流程图 | ChartSpec 和原图解作界面参照，冻结所需组件与真实数据。 | 自主组合、双轴/桑基/分布/布局可用、绑定可验、前后端不任意执行；测移动、键盘、重连和首绘。 |
| 情景模拟 | 基础值、参数域、有界前端公式和独立 oracle。 | 可重复结果，合成情景明确标注，确定性筛选交互无需追加模型。 |

先测离线正负例和兼容记录，再用同模型、版本、thinking、基线数据和网络环境交错 A/B，按冷/热缓存保存每轮结果。探索每题至少 5 次，发布候选每题至少 20 次或按波动增加样本，报告中位数和 p95、成功率和失败样例。阶段入口必须无数据授权或写入违规，安全用例 100% 通过；已有确定性用例的准确率、证据覆盖和简查行为不得回退，性能门槛从同环境基线协商并记录。评测完整覆盖跨账户/会话/资产、越权引用、网络、隔离、资源上限、取消、输出污染、权限撤销、UI 注入和外链，并联合 [sandbox-security.md](sandbox-security.md) 验证真实运行器。

## Phase 1 可复跑验收

- `node --import tsx --test tests/python-execution.test.ts` 覆盖双输入和双输出、精确值、跨账户/跨会话拒绝、共享资产版本、取消、超时、撤权、输出校验、原子发布和重启读取。默认使用脚本化模型及模拟 runner。
- 按 [独立 runner 操作说明](../../sandbox/README.md) 配置真实 gVisor 后运行 `sandbox/verify-runner.ts`，验证 HTTPS、镜像与有效 cgroup 限额、文件和网络隔离、精度、输出限制、超时及取消。额外以 `D4T4GENT_TEST_REAL_PYTHON=1` 运行同一 Pi 用例，可穿透到真实 Python runner。模型选路、真实供应商 token 及生产负载留给对照评测。

## Phase 4 可复跑验收

`npm run build` 后运行 `node --import tsx --test tests/presentation.test.ts`。测试使用合成数据、PGlite 与回环模型服务，验证真实 Pi 工具声明、复核与发布、旧 Artifact、授权和重启恢复。浏览器用同一合成任务打开历史，检查每类图形、筛选联动、键盘、证据跳转、390 px 窄屏和减少动态效果。发布对照继续记录第一帧时间、资源体积及真实模型调用成本。 [验收结果](progress.md)

## Phase 2–3 可复跑验收

- `node --import tsx --test tests/analysis-workspace.test.ts` 覆盖关闭及重启后的目录发现、跨账号 API 拒绝、共享资产升级与撤权、多父校验、源查询和结构化计算缓存、截断结果与会话回收。
- `node --import tsx --test tests/analysis-skills.test.ts` 覆盖六个发布条目、哈希与路径校验、每任务预算和去重、审计及版本固定。回环 provider 捕获真实 Pi 的请求，验证初始只有元数据、按需访问正文及跨任务正文清除。
- 在编译后从 `dist/skills/registry.js` 加载完整 registry，检查与源码启动相同的版本及资源。生产默认开关切换前按 [指标合同](#指标与采样合同) 做真实模型 A/B。

## Phase 5–6 可复跑验收

- `node --import tsx --test tests/streaming-ui.test.ts` 覆盖事件顺序、预览与晋升、撤回、交互合同（版本、幂等、身份、清除后拒绝）、A2UI 补丁在官方处理器上的收敛、联动与情景的纯函数。
- `node --import tsx --test tests/security-phase6.test.ts` 覆盖跨账户、越权 Result ID、沙箱信封与 runner 参数、代码/输入/并发/输出/存储上限、取消、惰性数据、渲染器静态约束、部署文件、runner 故障下的健康。
- `node --import tsx docs/architecture-v2/browser-fixture.ts` 启动脚本化回环模型、PGlite 和真实控制台（8791），控制端口 8792，用于浏览器验收。
- `node --import tsx docs/architecture-v2/evaluate-v2.ts --plan-only` 打印 12 个场景、真值和可用变体，不连接模型。
- `node --import tsx docs/architecture-v2/evaluate-v2.ts --driver reference --variant both` 用脚本化参考驱动跑支持的场景。`--driver model [--pi-provider … --pi-model …]` 用已配置的真实模型做同样的对照，`--repeat` 多次采样，`--case` 选单个场景。

### 场景矩阵

| 场景 | 覆盖 | legacy | v2 |
| --- | --- | --- | --- |
| 单指标查询 | 一行一单的计数，不追问、不制图 | 支持 | 支持 |
| 多表关联分析 | 三表关联，明细拆分不重复计入 | 支持 | 支持 |
| 多数据集本地计算 | 两个来源取数后在本地关联 | 参考驱动在源端完成并记录 | 参考驱动加 --science 或真实模型；均需授权的科学计算 runner |
| 描述性统计分析 | 订单数、中位数、P90 | 支持 | 支持 |
| 留存与漏斗分析 | 去重阶段用户数与次日留存 | 支持 | 支持 |
| 异常检测 | 均值加两倍总体标准差 | 支持 | 支持 |
| 统计假设检验 | 两比例合并方差 z 统计量 | 支持（本地 SQL 没有 sqrt，在源端计算） | 支持 |
| 回归分析 | 斜率、截距、R² | 支持（本地 SQL 没有 regr_*，用普通求和） | 支持 |
| 多轮分析复用 | 第二轮复用已保存结果 | 支持 | 支持 |
| 组合式 Dashboard | 指标、柱状图、明细表、筛选 | 两张图表产物 | 一个视图 |
| 自定义图表和流程图 | 桑基图与流程图 | 柱状图加血缘图 | 一个视图 |
| 交互式情景模拟器 | 百分比情景，确定性交互 | 不支持 | 一个视图加交互 |

### 参考驱动实测

一次运行，脚本化回环模型，时间不含浏览器绘制，token 不计量。

| 架构 | 运行 | 完成率 | 准确率 | 证据覆盖 | 工具调用中位数 | 源 SELECT 中位数 | 首个视图 ms | 首个图表产物 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| legacy | 11 | 100% | 100% | 100% | 4 | 1 | n/a | 61 |
| v2 | 11 | 100% | 100% | 100% | 4 | 1 | 76 | n/a |

多轮复用的第二轮在两套架构下都是 0 次源 SELECT。情景模拟的交互写入 +10%，回复版本加一，期间 0 次模型调用、0 次源查询。评测过程还确认了两条工具约束：图表属于分析执行，会使已有复核失效，所以旧路径必须先出图再复核；本地 SQL 的函数白名单不含 `sqrt` 和 `regr_*`。

真实模型的路由、token、耗时和首图对照仍需在已配置渠道上按上表运行，发布前每题至少 20 次或按波动增加样本。

### 分组仪表板实测

在已配置的渠道上运行 `node --import tsx docs/architecture-v2/evaluate-v2.ts --driver model --case dashboard --variant v2 --repeat 5 --pi-provider <provider> --pi-model <model>`。分别核对每轮 tools 中的 presentation_publish 次数、tool_errors、发布后的 surface_id、答案数值和证据覆盖。上游 SQL 的重试与发布重试分开记录。用 `node --import tsx docs/architecture-v2/browser-fixture.ts --dashboard` 验证筛选和证据跳转。

## Phase 7.5 真实模型回归，2026-12-14

执行 npm run build 后运行 `node scripts/regress-flash.mjs <Pi渠道名>`。脚本使用本机 Pi 的 deepseek-v4.1-flash-1017，调用会消耗供应商额度。使用临时目录和合成 PGlite 数据，启用 Workspace、Skills、Presentation、UI 事件、精简声明，关闭 Python。每题最多 10 轮、115 秒。验收核对任务状态、引用所在会话、单元格真值（分位数允许浮点误差）、视图、筛选幂等、复用与恢复零源 SELECT。故障题在临时会话注入 Worker 退出错误，验证只进入一次底层计算，随后恢复真实执行。

| 最后一次完整运行 | 用时 | 轮数 | 源 SELECT | 观测 |
| --- | ---: | ---: | ---: | --- |
| 笔数 | 6.212 s | 2 | 1 | 12，未调用 result_read |
| 分组仪表板 | 13.980 s | 4 | 2 | 华南 1160.10、华东 461.10、华北 240.75，筛选及重放未新增任务和查询 |
| 复用 | 8.833 s | 2 | 0 | 单次 result_transform，合计 1621.20 |
| 统计 | 26.982 s | 6 | 2 | 12、135.625、303.01，旧式引用复核通过，P90 底层浮点值 303.01000000000005 |
| 注入 SIGKILL 错误 | 11.224 s | 3 | 0 | 模型仍给出手算值，任务 incomplete，未发 answer_ready |
| 继续计算 | 10.604 s | 2 | 0 | 单次 result_transform，保存并引用 1621.20 |

此前独立运行中统计题也实际采用了 findings，直接绑定 12、135.625、303.010。模型仍可能选择传统 refs，展示精度取决于格式和查询类型。一次复用曾因无效 SQL 和无计划复核耗尽 10 轮，随后调整了首轮计算工具披露和回执。样本不能证明长期成功率、其他模型兼容性或正式服务器容量。回环浏览器夹具可用 `node --import tsx docs/architecture-v2/browser-fixture.ts --resume`，附加 --model-error 可模拟查询成功后模型拒绝请求。
