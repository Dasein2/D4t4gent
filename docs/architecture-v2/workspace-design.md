# 持续分析工作空间

沿用 [ResultStore](../../src/results/store.ts) 的 Result ID、分页和历史读取，扩展 [SnapshotStore](../../src/analysis/snapshots.ts) 和 [ArtifactStore](../../src/artifacts/store.ts) 的注册视图。原 [DbSession](../../src/db/session.ts) 的数据库内 workspace 是受控源侧对象。本设计的 workspace 用于现有会话的分析结果。

## 从聊天导入表格

`upload-table.ts` 在受限 Worker 中解析文件，单进程最多同时解析两个，单次限时 8 秒。CSV 使用逗号分隔，支持 UTF-8、带 BOM 的 UTF-16 和 GB18030 回退。XLSX 只读取可见工作表，跳过空行和空表。请将公式粘贴为值后上传。加密、宏、外部链接及旧版 XLS 文件不受支持。工作簿最多 256 个压缩条目，声明解压总量不超过 20 MiB，读取时再检查实际展开长度。

单文件最多 8 张可见工作表，每表最多 100 列，文件合计最多 5 万行、20 万个单元格、8 MiB 展开行数据。表头忽略大小写后应唯一，每个列名最多 63 个 UTF-8 字节。单次任务最多 12 个结果、10 万行、16 MiB 展开脱敏数据。还受结果、本地计算和会话总容量配置约束。每个会话最多保留 256 张上传表。

`task-attachments.ts` 在写入前应用会话列脱敏规则。数值保留十进制文本，前导零编号按文本处理。结果携带 `upload` 来源、原文件 SHA-256 和关联资产版本。`ResultStore.uploads` 在会话写锁内复核配额、任务状态与访问权，将同批 NDJSON 和清单从临时目录统一发布。启动清理未发布批次，彻底删除会话时一并删除上传结果。上传的原始文件不另行归档。数据导入完成后，即使模型回答失败也可以从会话中继续分析。

原始图片只在当前任务内存中保留，通过 Pi 的 `context_with_system` 加入该任务的用户消息。历史任务和 Pi 对话中只保留附件描述，后续新任务需要重新附图。图片最长边 8192 像素，最多 1600 万像素。表格的工具读取、模型生成的文字和分析结果仍按普通会话历史处理。

## 7A 计算附件

执行批次 manifest 可选 files 仅含服务生成的 file_id、格式、文件名、synthetic 和本批 result_id。无额外原始数据副本；旧批次无此字段。环境版本与代码留在私有 execution.json。workspace_list(section=artifacts) 可发现，task_finished.calculation_files 与历史展示下载。GET /v1/sessions/:id/workspace/files/:file 经同会话授权、完整血缘、共享版本重检后返回 CSV（原公式防护）或 JSON（数值精度按存储保留）。下载体积上限 20 MiB；只以附件返回，不执行脚本，走原导出审计。清会话同步移除批次。关闭 Workspace 不再允许下载，回退前备份整个结果目录。

## 数据与版本

| 对象 | 逻辑键与内容 | 生命周期 |
| --- | --- | --- |
| Workspace | `sessionId`，owner 从 `HistoryStore` 解析，记录来源资产和当前许可状态 | HTTP 和工具基于可信调用上下文打开。清理会话时释放未提交工作；历史清除同时撤销与清理已保存对象。 |
| DatasetVersion | 不可变 `resultId`、content digest、schema、统计、完整性、来源的上下游指针 | ResultStore 仍为事实来源；输出重新导入后可以分页、引用、导出。快照别名可更新但不能重写已发表表格的版本。 |
| Execution | `executionId`、任务/工具调用、状态、开始/结束、镜像与 SDK digest、输入版本、代码位置与 hash、预算、错误 | 代码存 owner/session 范围的私有记录，运行日志只存摘要。模型请求、SSE 和普通审计事件不广播完整代码、明细、凭证或本机路径。 |
| Artifact / Surface | 现有 artifact ID 或新 surface 的 `(surfaceId, revision)`，引用固定结果版本 | 旧图表的归档/证据保持可用。新 UI 存规范和绑定而不是复制原始数据。最新版本仅在 CAS 成功后切换。 |

Phase 1 记录 `lineage_v2` 旁路字段（`version: 2`、`parents: [{result_id, version, alias}]`、`execution_id`、`operation`）；`lineage.parent_result_id` 保持历史语义。单父 v2 输出可同时写旧字段，多父不选任意一个伪装成唯一父节点。新读取器优先 v2，并归一化旧结果和旧 Artifact。遍历以固定版本和 visited set 展开，按每条边重新鉴权，限制深度和节点数。旧历史不强制重写；缺失源版本用 legacy 标记，由首次完整读取计算 digest，损坏或无法核实则明确失败。

## 权限与数据转换

- HTTP 根据已认证 owner 解析历史会话并校验对象。模型工具额外限制为发起任务的同一会话。源资产绑定到可信历史；面向新的执行、绑定、导出链路，复验当前共享资产授权与版本，对无法恢复历史授权元数据的共享结果关闭新通道。旧读取 API 的兼容行为及撤权策略单独测试。
- 静态适配器从 `iterateRows` 流式读取存储，避免分页展示用的截断。首版使用有独立 schema 的有界 JSON 跨进程传输，结果按 NDJSON 落盘。上游 `numeric` 和大整数保持十进制字符串，Python SDK 返回 `Decimal` 和任意精度整数；日期和时间保留可验证的已存表示，null、空串和零分别编码。遇到驱动早已转换的歧义本地时间，要求先以明确的文本或类型重新保存。列名重复、截断 cell、二进制值、schema 不一致和非有限数值均拒绝。
- Phase 1 拒绝截断、失败和已知不完整输入。以后如果允许部分数据，完整性分开记录传输截断、样本/查询语义与上游缺失；派生数据不得将 `partial` 升级为全量。模型代码可以提出输出类型和说明，宿主核验字段及值，不能据模型自述把结果标成已验证业务事实。
- 由可信导入器派生 row/byte count、digest、版本和标识。编码升级至 Arrow/Parquet 前，用 decimal128/256、超出范围值、时间类型和跨语言回环做正确性及性能对照。

## 提交、缓存和恢复

1. 预留每任务和每会话的输入、输出、文件和运行配额；在 session 写入锁内计算已用空间与并发预留，分批流式接收及验证输出。
2. Runner 完成后按 session 写锁再次验证授权及额度。ResultStore 把同一执行的 NDJSON、私有运行记录和结果 manifest 写入同卷暂存目录，最后一次检查取消和授权，然后原子重命名整个目录。读者只访问已提交目录，进程重启清理未提交目录。单会话上限为 256 次已提交 Python 执行。
3. 上游路径不复制进模型上下文。数据缓存键包括 owner、session、固定输入版本、代码 hash、镜像 digest 和参数，另含授权/掩码配置的版本。源 SQL 复用仍由现有规则决定，表面样式编辑按绑定版本复用数据。任意 Python 默认不缓存，直到存在可验证的确定性合同和有界生命周期。
4. Task 终止触发 runner 回收。应用重启从同一目录读取已提交数据，并丢弃半成品；runner 重启回收专属标签的容器。清除会话与导入共用写锁，关闭后的检查阻止迟到输出。更细的 TTL、活跃 pin 和目录索引留给持续 Workspace 阶段。

## Phase 2 已实现

- `DATA_AGENT_V2_WORKSPACE=1` 为 Pi 增加 `workspace_list` 并开放 `GET /v1/sessions/:id/workspace`。可分页面向同一会话列出 `datasets`、`snapshots`、`artifacts`、`runs`。游标绑定会话、分类及 Dataset 过滤条件。`result_id` 可展开指定结果的上游版本。目录输出字段、完整性、精度相关类型及证据连接所需的 ID。真实行仍通过原结果读取接口取得。
- 持久数据目录沿用已有 Results、Python 执行批次、历史任务、快照、图表与图解存储。列表可在关闭会话及重启后恢复。新目录的共享数据展现要通过当前账号、共享配置版本，以及有界的完整上游校验。任务目录只返回状态、时钟和已经验证归属的结果/执行 ID。Python 代码与 stdout 保留在现有私有执行记录。
- 普通源 SQL 的执行入口保留 `query_execute`。使用 `reuse=true` 时才可复用近期完全匹配的完整结果。未配置源侧 workspace 的查询把安全准入后的键与结果一起持久化，查询键包含引擎、会话授权范围、时区和掩码配置。源侧 workspace 保持原来随活连接失效的内存缓存。
- `result_compute` 在 [Analytics SDK](../../src/analysis/analytics-sdk.ts) 内复用现有编译器和本地 Worker。启用 Phase 2 后，同会话同输入版本、同结构计算可在 TTL 内复用已存完整结果。新旧 HTTP 与模型入口共享判定，来源和年龄可见。任意 SQL transform 与 Python 仍按调用执行。
- 读缓存与发布走结果会话写锁。应用启动清理已知的未完成结果和快照暂存文件。历史 retention 与原会话清除同时覆盖工作空间目录可见的数据；新缓存随其结果删除。首版查询目录直接读取既有元数据，响应有界。大量历史会话的索引优化留给量化压测。
