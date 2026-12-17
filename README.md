<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/brand/lockup-dark.svg" />
    <img src="web/brand/lockup.svg" alt="D4t4gent" width="420" />
  </picture>
</p>

<p align="center">
  <strong>用自然语言分析数据库，点开数字就能核对查询结果和 SQL。</strong><br />
  自托管的数据分析工作台，支持 PostgreSQL、MySQL、Apache Doris 和 StarRocks。
</p>

<p align="center">
  <a href="package.json"><img alt="Node.js 24+" src="https://img.shields.io/badge/Node.js-24%2B-39854a?logo=nodedotjs&logoColor=white" /></a>
  <a href="tsconfig.json"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=white" /></a>
  <a href="docs/database-connections.md"><img alt="Read-only source access" src="https://img.shields.io/badge/source%20access-read--only-087f68" /></a>
  <a href="docs/deployment.md"><img alt="Docker Compose" src="https://img.shields.io/badge/Docker-Compose-2463eb?logo=docker&logoColor=white" /></a>
</p>

![D4t4gent V2 工作台，左侧是分析会话，中间是可圈选的每日收入趋势和市场贡献，右侧是查询证据](docs/images/workbench.png)

> **最近 35 天的收入趋势如何？哪些市场和渠道贡献了增长？**
>
> 图中使用[模拟销售数据](docs/architecture-v2/browser-fixture.ts)。选中最后 7 天，收入比前 7 天增加 19,719 美元。按市场看，美国贡献了 15,860 美元。切到「渠道」，可以从另一角度拆解同一笔增量。点击回答中的上标，能查到对应的结果行和 SQL。

## Table of contents

[本地演示](#quick-start) · [接入自己的数据](#接入自己的数据) · [分析与追问](#分析与追问) · [管理后台](#管理后台) · [部署与数据安全](#部署与数据安全) · [开发文档](#开发文档) · [参与贡献](#contributing) · [许可](#license)

## Quick start

用 **Node.js 24 或更高版本**和 npm 即可复现上图。演示在本机启动临时 PGlite 数据库和脚本模型，无需数据库账号或模型密钥。

```bash
git clone https://github.com/Dasein2/D4t4gent.git
cd D4t4gent
npm ci
npm run build
node --import tsx docs/architecture-v2/browser-fixture.ts --trend
```

1. 等终端显示 `"status":"succeeded"`，打开 [本地演示](http://127.0.0.1:8791/)。首次打开可能提示缺少访问令牌。
2. 点「添加数据库」，保留 PostgreSQL，点「下一步」→「高级设置」。在 **API token** 填入 `test-token`，按 Tab，再关闭弹窗。无需填写数据库地址或保存连接。
3. 点「打开最近会话」，在趋势图上拖动日期，切换「市场 / 渠道」。点击正文中的 `[2]`，核对 12 月 15 日的收入和对应 SQL。

演示只响应[预设场景](docs/architecture-v2/evaluation-plan.md)，占用本机 `8791` 和 `8792` 端口。按 Ctrl+C 退出。请勿将演示服务或测试令牌用于对外部署。

## 接入自己的数据

完成上面的依赖安装后，在项目根目录新建 `.env`。以下配置适合本机试用，开启账号登录、V2 工作空间、分析技能、交互视图和画布。其他可选项见 [`.env.example`](.env.example)。

```dotenv
NODE_ENV=development
DATA_AGENT_HOST=127.0.0.1
DATA_AGENT_PORT=8787
DATA_AGENT_REQUIRE_AUTH=1
DATA_AGENT_ADMIN_PASSWORD=<替换为首次登录的独立强密码，至少8个字符>
DATA_AGENT_PROFILE_SECRET_KEY=<替换为随机生成的固定密钥>
DATA_AGENT_PI_IMPORT=0
DATA_AGENT_V2_WORKSPACE=1
DATA_AGENT_V2_SKILLS=1
DATA_AGENT_V2_PRESENTATION=1
DATA_AGENT_V2_UI_EVENTS=1
DATA_AGENT_V2_CANVASES=1
```

用以下命令生成密钥，把输出填入 `DATA_AGENT_PROFILE_SECRET_KEY`。请单独备份这个值，后续启动沿用同一个密钥。

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

运行 `npm run dev`，打开 [本地工作台](http://127.0.0.1:8787/)。

1. **登录**。使用 `admin` 和首次设置的密码。初始化成功后，从 `.env` 删除 `DATA_AGENT_ADMIN_PASSWORD`，保留 `DATA_AGENT_REQUIRE_AUTH=1` 和密钥。开发服务会监听配置变更。
2. **配置模型**。在「模型配置」中新建渠道，填写协议、地址和模型 ID，按需提供 API 密钥。测试后保存，选中模型并设为默认。测试会向服务商发起真实请求，可能计费。[渠道配置指南](docs/model-management.md)
3. **连接数据库**。用仅能读取目标表或视图的账号添加数据库，核对环境、允许范围和 TLS，点击「保存并连接」。也可以使用管理员已授权的共享连接。[连接与权限](docs/database-connections.md)
4. **提出第一个问题**。在输入框键入 `@` 引用表，说明要看的指标和时间范围。例如「按支付日期统计上月每天的已支付订单数，按订单号去重，标出订单最多的一天。」

[`/healthz`](http://127.0.0.1:8787/healthz) 的 `features` 显示实际生效的开关。[`/readyz`](http://127.0.0.1:8787/readyz) 在模型配置未就绪时返回 `503`。确认模型能否响应，请在模型管理中测试渠道。

## 分析与追问

| 想做什么 | 在工作台里怎么做 |
| --- | --- |
| 统一指标口径 | 把定义放入业务资料或术语库。提问时选择业务上下文，遇到影响结果的歧义时可在原问题下补充。 |
| 核对一个数字 | 点击引用上标看精确值、结果行、SQL 和查询时间。在「证据」里打开完整结果，检查是否截断。 |
| 从图表继续分析 | 提问前开启「可视化分析」，确认粒度、对比期和图型。圈选时间段或点选分项后，用「追问此视图」带上当前选择。 |
| 复用已有结果 | 对符合条件的结果点「可视化此结果」，或用本地 SQL 分析已保存的行。需要补查源库时可单独确认。 |
| 对照外部材料 | 在会话中添加 CSV、XLSX 或截图。表格可以继续分析，图片需模型支持。查看[附件限制](docs/reference.md#chat-attachments)。 |
| 留下分析过程 | 保存视图到会话画布，或将常用查询放进 SQL 库。从历史会话查看已有证据，需要新数据时再恢复连接。 |

## 管理后台

管理员可以把只读数据库连接分给团队，成员用自己的账号登录工作台即可分析，无需接触数据库密码。

按[账号模式](#接入自己的数据)启动服务，以管理员身份登录，点击工作台右上角的「管理后台」。本地默认地址为 [http://127.0.0.1:8787/admin](http://127.0.0.1:8787/admin)。上面的免密钥演示使用测试令牌，不提供管理后台。

### 给经营分析组开通订单库

以下截图使用模拟账号和本地测试库。假设经营分析组的两位成员需要查询订单，财务组只有 `carol` 需要对账。

<details>
<summary><strong>第一步 · 创建账号，把 alice 和 bob 加入经营分析组</strong></summary>

在「账号」里点击「创建账户」，为团队成员选择「普通用户」。右侧的账户目录可以查看角色和活跃登录会话。修改密码会撤销该用户已有的登录，保留分析历史和连接配置。

![管理后台的创建账户表单和账户目录，显示普通用户、管理员及活跃会话](docs/images/admin-accounts.png)

进入「账号组」，点击「新建」，勾选 `alice` 和 `bob`，再点「保存账号组」。此时两人已入组，接下来还要给该组授权。

![经营分析组的成员设置，已选中 alice 和 bob](docs/images/admin-groups.png)

</details>

**第二步 · 共享连接并核对权限**

在「数据库资产」中点击「新建」，填写只读连接，点击「验证只读权限并保存」。选择「订单分析库」→「授权」，左侧勾选「经营分析组」，右侧单独勾选 `carol`，点击「保存授权」。

![订单分析库同时授权给经营分析组和 carol，下方列出实际可用账号](docs/images/admin-grants.png)

看「实际可用账号」就能核对结果。管理员 `admin` 默认可用，`alice` 和 `bob` 通过组授权获得访问权，`carol` 单独获准，`david` 仍看不到这项资产。收回访问权时，记得同时检查组授权和单独授权。

<details>
<summary><strong>第三步 · 让新会话自动带上收入和渠道口径</strong></summary>

在同一资产的「业务上下文」中新建或上传文档，点击「设置资产默认文档」。图中选用了《订单收入统计口径》和《渠道归因规则》，《月度对账说明》留给需要时选用。

![订单分析库的管理员文档列表，两篇标记为默认，一篇按需选用](docs/images/admin-documents.png)

未另设个人默认选项的成员，新建会话时会自动使用这两篇文档。更新文档后，已有会话保留原版本。

</details>

<details>
<summary><strong>第四步 · 用审计日志追溯资产变更</strong></summary>

打开「审计日志」，按时间、操作人和资产核对变更。图中可以看到 `admin` 创建订单分析库、添加三篇文档并设置默认文档的记录。检查授权变动时，查找 `grants_updated`，对照摘要中变更前后的账号和组 ID。

![审计日志显示订单分析库的创建、文档新增和默认文档设置记录](docs/images/admin-audit.png)

</details>

## 部署与数据安全

- **源库权限**。请在数据库端限制授权范围。PostgreSQL 和 MySQL 使用只读事务，Doris 和 StarRocks 默认检查账号授权。保留只读校验，避免开启弱只读模式。可选的数据库工作区需要独立配置写入权限。[安全模型](docs/reference.md#security-model)
- **模型可见的数据**。问题、选中的业务资料、表结构、样例和查询结果可能发送给配置的模型，图片会发送给支持图像的模型。接入真实数据前请核对渠道、授权范围与数据保留政策。
- **持久化**。服务按单实例设计。请保护 `data/` 中的历史、结果、SQL 和审计记录，备份数据目录，分开保管加密密钥。网络访问使用 HTTPS 和账号登录。[Docker Compose 部署与备份](docs/deployment.md)
- **可选执行环境**。V2 开关默认关闭。上面的配置不启用 Python。需要科学计算时，先按[独立运行器手册](sandbox/README.md)验证隔离环境，再为指定账号开放。

## 开发文档

D4t4gent 基于 [Pi Agent SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)。服务端负责授权和查询，工作空间保留结果与来源，展示层把已校验的数据绑定到图表和控件。浏览器通过 HTTP 和 SSE 接收进度、结果与交互更新。

| 入口 | 内容 |
| --- | --- |
| [工作台指南](docs/readonly-bi-workbench.md) · [账户管理](docs/账户管理指南.md) | 数据目录、会话、业务资料、用户与角色 |
| [HTTP API](docs/reference.md#http-api) · [工具契约](docs/architecture-v2/tool-contracts.md) | 创建会话、提交任务、流式事件、澄清与取消 |
| [V2 架构](docs/architecture-v2/architecture.md) · [工作空间](docs/architecture-v2/workspace-design.md) | 数据访问、结果复用、计算和证据校验 |
| [分析技能](docs/architecture-v2/skills-design.md) · [展示协议](docs/architecture-v2/presentation-protocol.md) | 扩展分析方法、生成交互视图、保存选择 |
| [评测方案](docs/architecture-v2/evaluation-plan.md) · [发布与回滚](docs/architecture-v2/release-runbook.md) | 可复现实验、功能开关、上线检查和回退 |

## Contributing

欢迎通过 [Issues](https://github.com/Dasein2/D4t4gent/issues) 反馈问题。请附复现步骤、预期行为和脱敏样例，避免上传真实业务数据、连接串、密钥或完整部署日志。

提交 Pull Request 时，请说明改动解决了什么问题、如何验证，以及是否影响已有配置或数据。修复缺陷时请附上能复现问题的回归测试。涉及数据库访问的改动，还请验证源库只读限制和账号间的数据隔离。

在项目根目录运行以下检查。

```bash
npm run check
npm run build
npm test
npm run test:integration:local
```

本地集成测试使用 PGlite。真实 PostgreSQL 的并发取消和 MySQL 兼容性需要独立测试实例，详见[测试指南](docs/reference.md#testing)。

## License

本仓库尚未指定项目级开源许可证。项目代码保留所有权利。第三方依赖和素材遵循各自的许可条款，详见[数据库图标声明](web/brand/database-icons-LICENSE.txt)和 [Archify 声明](vendor/archify/THIRD_PARTY_NOTICES.md)。

[原始标志](logo.png)与[品牌素材](web/brand/)仅用于 D4t4gent，请勿用于无关产品。字标轮廓源自 Montserrat Bold（SIL OFL 1.1）。
