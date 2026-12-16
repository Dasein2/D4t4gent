# 阶段计划、启用与回滚

## 日趋势兼容范围

部署时用 `npm run build` 同时生成两个展示入口和共享分块，服务端与静态文件一并更新。不修改现有环境变量或存储表。旧会话中的单图、轻量视图和已保存的分组面板继续按原规格读取。

| 使用位置 | 条件和作用域 |
| --- | --- |
| 原始结果 → 趋势分析 | 无需 V2。用户选日期、总量、可选分项并确认可加性。只在当前结果弹窗保留，关闭后丢弃。 |
| 对话生成趋势图 | 同时启用 `DATA_AGENT_V2_WORKSPACE` 和 `DATA_AGENT_V2_PRESENTATION`，会话具备发布工具，任务满足计划和复核条件。 |
| 保存选区和追问 | 再启用 `DATA_AGENT_V2_UI_EVENTS`。未启用时已发布图只在本地联动。 |
| 持久画布 | 再启用 `DATA_AGENT_V2_CANVASES`。保存时复制已确认视图，后续画布版本独立。 |

回退时可先关闭画布或交互事件，仍保留当前版本的展示读取能力。早期版本不认识 Trend，整包降级前需验证已有新视图能否读取，保留新版本历史及结果备份。缺少新版渲染器时可用原回答、证据与结果表查看数据。请先在隔离环境验证真实模型的工具选择、真实数据库与设备性能。

每阶段以 [evaluation-plan.md](evaluation-plan.md) 的当前基线做同数据对照，分别验收安全、兼容和性能。所有新能力默认关闭，现有 API、简查、SQL 工具、工作台和历史证据可作为稳定路径。旗标名称为提议，Phase 1 落地时集中在 `src/config.ts`，支持部署层总开关及可信 owner allowlist 两级控制。

| 阶段 | 文件与实施范围 | 依赖和验收出口 |
| --- | --- | --- |
| 0 源码和设计 | `docs/architecture-v2/*.md` 和独立 `baseline.ts`。 | 记录静态注册、fixture 基线及真实评测可获得的结果。类型、历史测试和只读集成，明确已有工作区回归。 |
| 1 沙箱纵切 | 新增 `src/analysis/execution/{runtime,sandbox-manager,dataset-adapter}.ts`、`sandbox/`、runner fixture。小改 `src/results/store.ts` 和证据读取以支持版本，`src/agent/{tools,runtime}.ts` 注入权限、任务、预算，`src/config.ts` 提供 `DATA_AGENT_V2_EXECUTE_CODE`。 | 先 fake runner 验证事务、2 输入/2 输出、精度、血缘、超时取消。再从 Linux runner 验证隔离、授权和健康，全部通过后测试账号可见工具。既有 SQL 结果、旧 lineage 与答案复核全绿。 |
| 2 Workspace | 扩展 `src/analysis/` 的 Workspace catalog，分阶段融合 `results/`、历史、快照、产物注册与有界回收，`DATA_AGENT_V2_WORKSPACE`。 | Phase 1 metadata/commit contract。支持重启后列举和复用、多父溯源、同一会话并发配额、孤儿崩溃恢复。保留旧快照和源端 `dataset_*`。 |
| 3 Skills | 新增 `skills/`、`src/skills/`，小改 Pi 资源装载、工具声明和提示词，`DATA_AGENT_V2_SKILLS`。 | SDK 兼容，加载审计，提示预算，6 组用例，权限始终由核心控制。发布前相同模型 A/B 验证减少重复说明且数据/证据无回归，才去除已迁移的提示词范例。 |
| 4 Presentation | `src/presentation/`、`web/presentation/`、静态资产/测试。 `DATA_AGENT_V2_PRESENTATION`。 | Workspace/Data Binding 与 Evidence Runtime；先验证 npm 锁定组合可在原页面渲染，再加入复杂图形。严格协议、缺失字段、未授权绑定、注入、外部加载、降级、移动和键盘验收。 |
| 5 流式与回传 | 增量修改 `events.ts`、`http.ts`、`task-stream.js`、`workbench.js`；`DATA_AGENT_V2_UI_EVENTS` 依赖 Presentation。 | 重放、快照校准、交互限域、冲突与幂等；改样式和筛选的回归要求 0 额外模型请求与 0 回源；临时不可验证的 UI 降级，原答案证据继续有效。 |
| 6 评测和发布准备 | 固定测试、runner 健康探针及资源监控、备份/恢复演练、新旧工具矩阵、部署配置与 runbook。 | 确认雨云与 runner 环境容量，跑关键场景及所有启用/关闭组合，新旧测量可比。生产部署需要单独授权。 |

## Phase 1 开发顺序

1. 先建可信 adapter 和 fake runner 合同，使用同主体同会话的两份合成结果测试大整数、十进制和日期，往 ResultStore 导入完整输出并校验多父 lineage、截断拒绝、旧历史可读。
2. 加入 staging / 幂等 / 发布门与取消信号。测试执行未完、导入中断、重复调用、会话 purge 和资产授权变化。
3. 选择 gVisor 或 microVM 的真实 runner 部署方式，校验隔离边界、资源和网络，打包 Python 解释器和最小 SDK；用标准库 `decimal` 首先做往返。按用例逐步引入 Pandas / NumPy、DuckDB / PyArrow，统计扩展按性能和可重复版本选择，Phase 1 无需一次引入全部依赖。
4. 独立 runner 健康、旗标和账户 allowlist 均成立时向 Pi 声明 `execute_code`。每次执行检查授权与健康，并验证精度、证据复核、超时和取消。真实环境运行步骤见 [runner 操作说明](../../sandbox/README.md)。

## Phase 4 启用与回滚

- 本地构建运行 `npm run build`。设置 `DATA_AGENT_V2_WORKSPACE=1` 和 `DATA_AGENT_V2_PRESENTATION=1` 并重启服务来启用。Skills 和 Python 可独立开关。整个功能默认关闭。
- 在隔离环境用合成数据验证完成态 SSE、历史恢复、权限撤销、最窄工作台尺寸及无外链加载。真实模型路由、性能对照及依赖审计留作发布检查。官方 A2UI 0.17.0 的 Zod 3 间接依赖当前有集合资源耗尽公告。服务在验证官方消息前以 Zod 4 严格校验工具输入，再由可信适配器生成有上限的消息。浏览器从同源鉴权接口接收有界快照，并在 SDK 校验前检查体积和节点数。
- 回滚时将 `DATA_AGENT_V2_PRESENTATION=0` 并重启。工具和快照入口停用，历史 TaskRecord 的可选字段与规范随原历史保留，无需数据迁移或清除。已发表文本、ChartSpec、旧产物与证据继续可用。

## Phase 5–6 启用与回滚

- 本地构建运行 `npm run build`。依次设置 `DATA_AGENT_V2_WORKSPACE=1`、`DATA_AGENT_V2_PRESENTATION=1`、`DATA_AGENT_V2_UI_EVENTS=1` 并重启服务来启用流式与交互；Skills 和 Python 可独立开关。`DATA_AGENT_V2_UI_EVENTS` 只有在前两者同时开启时才生效。
- 回滚时把 `DATA_AGENT_V2_UI_EVENTS=0` 并重启：不发布新事件，交互端点返回 409，暂存视图不再预览，回到每任务一份完成态快照。已保存的视图状态和 revision 随历史保留。
- 旧二进制读取 `revision` 大于 1 的视图返回 404，正文、证据和旧图表不受影响。事件类型是加法，旧客户端忽略未知类型。
- 发布前检查、备份恢复、降级和雨云宿主待验证项见 [发布手册](release-runbook.md)。评测入口见 [Phase 5–6 可复跑验收](evaluation-plan.md)。

## Phase 7A–7B 灰度条件

- 两项能力独立验收。7A 在隔离测试节点核对固定科学镜像与全部依赖后，执行 `node --import tsx sandbox/verify-runner.ts --science`，再以获授权的 account/eval 验证双输入关联、CSV 与血缘。没有合格 runner 不得启用。
- 7B 只在测试环境启用 Workspace 与 LEAN_TOOLS，未通过同样本、同预算、可比缓存条件的评测前不默认隐藏旧工具。比较准确率、证据、任务完成、源查询、工具次数和计价四类 token；出现供应商错误时保留失败样本。按 [发布手册](release-runbook.md) 独立回退，不涉及源库迁移。

## 上线和回滚

- 新索引、元数据、持久状态使用加法迁移。Phase 1 在 ResultStore 下新增批次目录，旧文件无需迁移。回退旗标时当前版本仍可读已保存 Python 结果；旧二进制只读自己的旧结果目录。迁移前保存一致的 /data、SQLite/WAL、结果、产物及必要加密密钥并验证恢复。
- 先开离线 fixture，再开独立 staging，最后逐 owner 开灰度。健康指标区分现有服务与 runner，在 runner 异常时不影响原服务就绪。回退时先关闭 v2 工具和 UI 入口，取消/处理已运行的 job，保留持久结果和旧历史。应用版本回退前验证旧读取器对新增可选字段和输出记录兼容；若存在格式不兼容，在旧镜像独立数据目录验证备份，再按预案恢复。
- Phase 0 至 Phase 5 保留历史工具。将来若候选替代已通过安全、准确率和模型路由对照，独立旗标可先收敛模型可见的工具，API 与历史支持继续存在。停用和完全移除分别记录，完全移除须有兼容计划与证据。
