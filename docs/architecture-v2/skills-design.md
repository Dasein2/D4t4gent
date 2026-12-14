# 可信 Skills 注册表

当前 Pi 1.5.0 在 [runtime.ts](../../src/agent/runtime.ts) 创建 `DefaultResourceLoader`，启用项目内存扩展，并关闭默认 Skills、模板、主题、上下文文件与扩展扫描。已安装 SDK 暴露 `getSkills`、`skillsOverride` 和自定义工具接口。Phase 3 保持这些关闭项，使用当前会话的自定义工具 allowlist，排除 MCP Tools。项目通过 `context_with_system` 把通过审核的 Skill 正文投影到当前模型请求。 [Pi SDK 的 Skills 示例](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/sdk/04-skills.ts)

## 装载合同

- 仓库 `skills/<id>/SKILL.md` 与 [manifest](../../skills/manifest.json) 记录 id、版本、适用场景、资源清单与 SHA-256。 [SkillRegistry](../../src/skills/registry.ts) 在启动时校验 schema、唯一 ID、大小、规范路径和哈希。对 UTF-8 文本统一 LF 后计算哈希。Docker 构建把已登记的目录与服务一起发行。注册表故障时应用保留旧提示词。
- `DATA_AGENT_V2_SKILLS=1` 时初始系统提示只含元数据。助手调用 `skill_load(id, resource?)` 后，正文只投影到当前任务的 provider 请求，Pi 持久消息、SSE 和审计均只保留回执。重复调用返回引用，不增加上下文或预算用量。会话快照固定当前 registry digest；旧会话恢复遇版本不匹配时回到兼容指南，新会话采用新包。
- 每条正文上限 12 KiB、每个任务最多 3 个不同资源及 24 KiB 正文。测试验证加载成功、哈希不符、未知 ID、路径参数拒绝和预算用尽。实际 provider token 按现有任务 usage 记录，字节预算与 token 使用量分别统计。
- 记录 task/session、版本、来源资源、字节数和授权结果。不把业务文档、上传内容、数据库注释或术语推广为高信任指导。Skills 不能修改工具名单、预算、数据权限或证据规则。

## 7A 统计分析资源

statistical-analysis 1.1.0 新增 [science](../../skills/statistical-analysis/examples/science.md)，展示 DataFrame 连接校验、缺失值处理、推断与回归。只有明确提供 Science SDK 的会话才能采用示例，按需读取不执行。注册表摘要改变时已有会话沿用原版本不匹配回退规则。

## 7B 方法资源增补

沿用六个主 Skill，新增八个按需参考：business-analysis 的 retention（含漏斗）、segments、operations，statistical-analysis 的 ab-test、forecast、anomaly，data-validation 的 quality，data-visualization 的 comparison。统计包版本 1.2.0，其余上述更新包 1.1.0。摘要校验、任务字节数和资源上限不变。

## 首批内容

| Skill | 迁移范围与边界 |
| --- | --- |
| `data-analysis` | 粒度、样本和覆盖判定、用已有结果还是回源。将 [prompts.ts](../../src/agent/prompts.ts) 中可选的分析方法示例迁入。 |
| `business-analysis` | 指标定义、业务决策和归因，使用业务文档/术语/SQL 库；可审计的口径确认继续由当前澄清流程控制。 |
| `statistical-analysis` | 从 [analysis-workflow.ts](../../src/agent/analysis-workflow.ts) descriptive 指南开始，分出分布、区间、检验、回归说明和可复现例子。 |
| `data-validation` | 空值、重复、分母、JOIN 膨胀、可比性，输出有界制表与核对清单。 |
| `data-visualization` | 图形表达、可访问性、字段选择和图表局限；保持计算和数据绑定分离。 |
| `generative-ui` | 组件目录、版本、绑定和交互设计；引用项目编译器合同。 |

首批包各提供一份正文和一份示例或参考资源。注册表只读取登记的 Markdown 文件，执行代码继续经过既有分析工具、权限与沙箱合同。启用 Phase 3 后，描述统计的长指南和诊断方法细节按需获取。核心的口径确认、权限、证据复核、限制说明保留。旗标关闭时沿用原指南，默认切换前还需真实模型对照评测。
