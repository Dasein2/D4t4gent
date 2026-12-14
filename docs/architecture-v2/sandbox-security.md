# Python 沙箱安全基线

Phase 1 用独立 [Linux runner](../../sandbox/runner.mjs) 通过 Docker `runsc` 启动一次性 gVisor 执行单元。Runner 要求目标环境完成隔离验证，并探测运行时、固定镜像和实际 cgroup 限额。达不到健康条件时隐藏工具并拒绝执行。可在独立 runner 上评估 microVM。 [操作说明](../../sandbox/README.md) · [gVisor 安全模型](https://gvisor.dev/docs/architecture_guide/security/)

## 7A 科学镜像

镜像和环境均须匹配。固定健康探针独立读取容器内 requirements.lock 和安装版本；应用验证锁哈希和精确依赖表。作业回复不能传环境信息、文件路径或可执行内容。可选 exports 仅声明当前输出别名和 csv/json；不允许重复，每次最多 4 个，并按任务计数。所有权及共享版本在下载时再次检查。完整步骤见 [运行手册](../../sandbox/README.md)。

管理员 GET /api/admin/analysis-runtime 仅返回当前进程的活跃数、限额、健康时间、累计耗时及结果分类；不返回命令、连接、凭证或账号。workspace_list 的 runs 仅展示完整授权输出批次的字节、输出数和耗时。验收见 sandbox/README.md。

## 信任边界

| 边界 | 运行时措施 |
| --- | --- |
| Agent → 服务 | 参数视为不可信。服务校验授权、限额和标志，不给模型暴露 runner API、文件路径、连接资料或配置。 |
| 服务 → runner | 固定 HTTPS 地址、证书验证和专用 bearer token，限制并发和包体。token 只用于可信控制面，轮换时重启两端。作业提交不能覆盖镜像、运行时、参数、挂载或网络。HTTP 请求取消中断执行，不需要在执行单元内持有回连凭证。 |
| runner → 执行单元 | 固定镜像 digest、非 root、只读根、临时可写目录、drop capabilities、no-new-privileges、经验证的运行时策略。无环境继承、宿主 PID、进程间共享、宿主用户目录、数据库/模型 secrets、应用数据卷、Docker/容器管理 socket。 |
| 执行单元网络 | 每作业独立网络边界，默认无出站/入站，DNS、内网、外网、云 metadata、应用和 runner 控制面均不可达。Python 无动态安装、远程模块、URL 下载。 |
| 执行单元 → 服务 | 仅以标准输入和标准输出传输有界 JSON，协议不接收导出的文件、路径或压缩包。宿主校验行数、列类型、大小及日期，使用自己的 ID 写 ResultStore。短 stdout/stderr 只作为模型工具数据，常规任务事件和审计省略正文。 |

## 预算、取消、恢复

首版上限为 1 vCPU、512 MiB 内存且禁用 swap、64 个 cgroup PID、64 MiB 临时空间、128 个文件描述符。全部别名合计 16 MiB 输入、8 MiB 输出、各 100k 行，stdout 与 stderr 分别 4 KiB，单 owner 并发 1、每服务和 runner 总并发均为 2。执行超时默认 30 秒，上限 60 秒，且取任务剩余时间。输入输出的其他预算取既有应用配置的更低值。达到并发上限立即返回预算错误。

`abort`（用户取消、超时或进程关闭）由执行控制面立即受理，截止后终止整个执行单元，清理输入、staging、lease；服务拒绝任何过期 run 的成功提交。runner 启动、服务重连、TTL 定时回收均按 run ID 调和孤儿状态。结构化错误例如 `SANDBOX_UNAVAILABLE`、`SANDBOX_RESOURCE_LIMIT`、`SANDBOX_OUTPUT_INVALID`；用户错误只带有界、净化后的异常。审计写 owner/session/task、许可决定、执行和输入 hash、镜像 ID、受限资源/耗时和终止原因，避免记录原始行、完整 stderr 或秘密。

## 发布前证据

- 独立运行时通过健康探针，同时确认启用的是固定隔离策略、资源限制和预期镜像。应用收到能力失效时撤掉声明，实际执行入口依然拒绝；并发期间以启动前与提交前后端验证保证失效窗口有界。
- 用专用测试宿主和合成数据验证隔离。覆盖跨 owner/会话/资产越权、挂载范围、无宿主秘密、无网络、进程和内存/磁盘限额、取消/超时、输出导入边界、服务重启恢复，再做混合负载下的应用和 runner 压测。
- 当前 [应用 Compose](../../docker-compose.yml) 中没有 runner 服务。雨云的内核、cgroup、运行时、容量和信任网络需按目标主机验收。部署时将 runner 放到具备隔离能力的独立节点；目标不可用时继续使用安全 SQL 与既有工作台。

## 宿主侧约束

- `execute_code` 只对 `DATA_AGENT_PYTHON_SANDBOX_OWNERS` 中的账户声明，且所有者键必须以 `account/` 开头；旧 token 模式的会话看不到该工具。runner 不健康时工具隐藏，服务就绪状态不受影响（`/healthz` 的 `features.python_sandbox` 单独报告）。
- [安全测试](../../tests/security-phase6.test.ts) 静态断言执行源码不引入子进程、vm 或 eval，runner 的容器参数保留 runsc、无网络、只读根、丢弃 capability、非 root、固定的 CPU/内存/PID/文件描述符上限，且不挂载宿主路径或 Docker socket。它不能替代目标机上的 [runner 验收](../../sandbox/verify-runner.ts)。
