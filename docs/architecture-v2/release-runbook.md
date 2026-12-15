# 发布与回滚手册

本手册对应 Phase 6 的发布准备：开关、配额、健康检查、迁移、备份恢复、降级与回滚。所有内容以当前源码和部署文件为准；本轮没有连接雨云宿主，也没有连接 Docker，末尾列出必须在目标机上核对的项目。

## 开关矩阵

| 开关 | 依赖 | 关闭时 |
| --- | --- | --- |
| `DATA_AGENT_V2_WORKSPACE` | 无 | 不声明 `workspace_list`，`/v1/sessions/:id/workspace` 返回 409 |
| `DATA_AGENT_V2_SKILLS` | 无 | 使用旧提示词指南 |
| `DATA_AGENT_V2_COMPACT_TOOLS` | 口径就绪前延迟声明 | LEAN 同时关闭时恢复普通完整声明 |
| `DATA_AGENT_V2_LEAN_TOOLS` | Workspace；包含 COMPACT 行为 | 回到当前注册集合的 COMPACT 或完整声明 |
| `DATA_AGENT_V2_CORE_TOOLS` | Workspace，默认关闭，可独立于 LEAN 启用 | 恢复旧注册入口，保留当前声明策略和 HTTP 数据 |
| `DATA_AGENT_V2_SCIENCE` | Workspace、EXECUTE_CODE、白名单与已验收的科学镜像；runner 设 SANDBOX_SCIENCE=1 | 不声明科学 SDK 和附件能力；切回轻量环境还须恢复匹配的镜像与固定 ID |
| `DATA_AGENT_V2_PRESENTATION` | 工作空间；`npm run build` | 不声明 `presentation_publish`，读取端点返回 409 |
| `DATA_AGENT_V2_UI_EVENTS` | 工作空间和展示 | 不发布新事件，交互端点返回 409，回到每任务一份完成态快照 |
| `DATA_AGENT_V2_EXECUTE_CODE` | 已验收的隔离 runner 和所有者白名单 | 不声明 `execute_code` |

全部默认关闭，定义在 `src/config.ts`。`DATA_AGENT_V2_UI_EVENTS` 只有在工作空间和展示同时开启时才生效。

## 画布灰度与回退

开启 DATA_AGENT_V2_CANVASES=1 还需要 WORKSPACE、PRESENTATION、UI_EVENTS 三个 v2 开关。构建新版展示包并重启，核对 healthz 的 features.canvases。关闭该开关并重启退回原任务视图，不删除数据。备份须包含数据目录下的 canvases/。本地使用 node --import tsx docs/architecture-v2/browser-fixture.ts --dashboard --canvases 验证。管理员运行指标接口仅账号模式管理员可访问。

## 资源配额

| 层 | 上限 |
| --- | --- |
| 应用容器 | 2 CPU、4 GiB、只读根、`/tmp` 256 MiB、`no-new-privileges`（`docker-compose.yml`、`docker-compose.image.yml`） |
| 任务 | `DATA_AGENT_MAX_TURNS`、`DATA_AGENT_MAX_QUERIES`、`DATA_AGENT_TASK_TIMEOUT_MS`、`DATA_AGENT_QUERY_TIMEOUT_MS` |
| 结果与会话 | `DATA_AGENT_MAX_RESULT_ROWS`、`DATA_AGENT_MAX_RESULT_BYTES`、`DATA_AGENT_MAX_LOCAL_ROWS`、`DATA_AGENT_MAX_LOCAL_BYTES`、`DATA_AGENT_MAX_SESSION_BYTES` |
| 展示 | 每任务 32 个节点、16 KiB 规范、8 张图、500 行、500 KiB 投影、600 KiB 消息 |
| 交互 | 单次只处理一个 surface；幂等缓存 512 条；请求体受 2 MiB JSON 上限约束 |
| Python | 1 vCPU、512 MiB 且禁用 swap、64 个 PID、64 MiB `/tmp`、128 个文件描述符；每所有者并发 1、总并发 2、每会话 256 次 |
| 事件日志 | 每任务 5000 条内存日志、500 个任务 |

## 健康检查

- `/healthz`：进程存活。`features` 报告工作空间、Skills、展示、流式开关；`python_sandbox` 为 `disabled`、`available` 或 `unavailable`。
- `/readyz`：模型凭证是否可解析。runner 不可用不会让服务变为未就绪。
- 建议告警：`features.python_sandbox=unavailable` 持续、`/readyz` 503、交互 409 比例、`ui_error` 比例。

## 迁移

- 全部为加法，没有数据库 schema 变更。视图记录增加可选的 `view` 和大于 1 的 `revision`；任务事件增加五种类型。
- 旧二进制读取 `revision` 大于 1 的视图返回 404，正文、证据和旧图表不受影响。旧客户端忽略未知事件类型。

## 备份与恢复

- 备份范围：整个 `DATA_AGENT_DATA_DIR`（`history/`、`results/`、`artifacts/`、`snapshots/`、`conversations/`、`workspaces/`、`audit/`、`accounts.db` 及 WAL、`model-*.json`、`connections.json`），以及环境中的 `DATA_AGENT_PROFILE_SECRET_KEY`。
- 恢复演练：停服务，恢复目录，以只读账号启动，打开历史会话，核对视图读取、工作空间列表、结果分页和证据跳转。
- 密钥丢失时，已加密的连接和模型密钥无法恢复。

## 降级

- runner 不可用：`python_sandbox` 变为 `unavailable`，`execute_code` 隐藏，其余功能照常。
- 交互返回 409：客户端重新读取快照。
- 视图读取失败：界面回退到正文与证据。
- 关闭 `DATA_AGENT_V2_UI_EVENTS`：回到完成态快照。

## 回滚

- 工具回退时先关闭 CORE_TOOLS，重启并重连会话。在授权源可用的普通会话检查 `/v1/tools?session_id=…` 中 core 为 false，catalog_search 与 result_compute 恢复。若还需关闭每轮精简，同时关闭 LEAN_TOOLS 与 COMPACT_TOOLS。无需清理历史或数据。
- 科学计算回退时先停发新任务、排空或取消作业，关闭 EXECUTE_CODE 和 SCIENCE 并重启。若要恢复原轻量运行器，按 [隔离运行手册](../../sandbox/README.md) 恢复配套镜像、ID 和配置并重新验收。保留 Workspace 时历史附件可继续按权限下载。
- 完整回退再依次关闭 UI_EVENTS、PRESENTATION、SKILLS、WORKSPACE。备份保留执行批次和历史，不清理旧结果。
- 二进制回退前确认目标版本能读取已保存的 `view` 和 `revision`；不能时按上面的 404 行为接受。
- 先在独立数据目录用备份验证，再恢复生产目录。

## 雨云与 runner 宿主待验证项

本轮未连接雨云宿主，也未连接 Docker。以下项目必须在目标机上以只读方式核对：

- `docker info`：`OSType=linux`、`CgroupVersion=2`、`runsc` 运行时及其 gVisor 特性。
- 宿主容量：应用容器 2 CPU / 4 GiB 之外，runner 应放在具备隔离能力的独立节点。
- runner 节点不得依赖特权容器或 Docker-in-Docker；宿主 Docker socket 只用于 runner 控制面，不挂入执行单元。
- 按 [runner 操作说明](../../sandbox/README.md) 配置后运行 `sandbox/verify-runner.ts`。
- 真实模型对照按 [评测方案](evaluation-plan.md) 在已配置渠道上运行。
