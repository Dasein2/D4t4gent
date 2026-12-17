# 通用服务器部署指南

本指南适用于从代码仓库在一台新的 Linux 服务器上**全新部署** D4t4gent，不依赖任何云厂商、已有服务器或个人 pi 配置。

## 1. 部署形式与数据边界

D4t4gent 不是单个二进制可执行文件，而是 TypeScript / Node.js Web 服务：

```text
TypeScript 源码 → npm run build → dist/ 中的 JavaScript → Node.js 运行
```

推荐使用仓库根目录的 `Dockerfile` 和 `docker-compose.yml`。镜像自带固定版本的 Node.js、编译后的后端、生产依赖和网页静态文件；目标服务器不需要安装 Node.js 或 pi CLI。

- **源码 / 镜像不包含运行数据**：账号、数据库连接、模型渠道与凭证、分析历史保存在 `/data` 数据卷中。
- **全新部署从空数据卷开始**：重新初始化管理员、配置模型和数据库连接；无需复制其他部署的 `.env.prod` 或数据卷。
- `.env.prod`、`.env`、`.secrets/`、`data/`、`data-*/` 和本机 Compose 覆盖文件被 Git 忽略；不要强制添加到仓库。`.dockerignore` 也排除了生产环境文件和运行数据。
- **只运行一个应用实例**：账号使用 SQLite，活动会话保存在内存中。不要扩展为多副本，也不要让两个实例同时读写同一个数据卷。
- 分析模型由外部接口提供；本服务不在服务器上运行大模型，通常不需要 GPU。业务数据库另行提供，并使用经过验证的只读账号。

## 2. 服务器准备

安装 Docker Engine、Docker Compose V2、Git 和 OpenSSL，具体安装方法以目标操作系统及 Docker 官方文档为准：

```bash
docker --version
docker compose version
git --version
openssl version
```

以下命令均在有 Docker 操作权限的 Bash 中执行。Docker 权限相当于主机管理权限，不要开放给不可信账号。

低并发试用可从 2 vCPU / 4 GB 内存起步，但这不是并发能力保证。结果集大小、会话数量和本地 SQL 会影响峰值；构建镜像还需要额外资源和磁盘空间。

网络要求：

- 构建时可访问容器镜像仓库和 npm；运行时可访问所选模型接口及目标数据库 / SSH 跳板机。
- 公网访问使用域名及 HTTPS，只开放必要的 SSH、80 / 443 等入口。
- **不要向公网开放后端 8787 端口**。默认发布地址为 `127.0.0.1:8787`。
- 不要为部署应用而修改整台服务器的 Docker 网络、清空防火墙或重启其他业务服务。

获取源码；替换示例仓库地址，并选择经过验证的 tag 或提交：

```bash
git clone "<仓库地址>" /opt/data-agent
cd /opt/data-agent
# 如需固定版本：git checkout <经过验证的tag或提交>
```

如果没有 `/opt` 的写权限，也可以使用自己有权限的目录。后续命令都在项目根目录执行。

## 3. 配置生产环境

先复制模板并生成一个独立的加密主密钥：

```bash
umask 077
cp .env.example .env.prod
chmod 600 .env.prod
openssl rand -hex 32
${EDITOR:-vi} .env.prod
```

将下列配置项的值改为实际值。**修改已有同名项或取消注释，不要保留多份同名配置**；模板中的 `DATA_AGENT_API_TOKEN=change-me` 应清空或删除。

```dotenv
NODE_ENV=production
DATA_AGENT_REQUIRE_AUTH=1
DATA_AGENT_API_TOKEN=

# 仅首次启动使用；用自己的强密码替换，至少 8 个字符，建议 16 位以上。
DATA_AGENT_ADMIN_PASSWORD=<独立的强密码>
# 填入 openssl rand -hex 32 的输出；以后重启、升级都保持不变。
DATA_AGENT_PROFILE_SECRET_KEY=<独立生成的加密主密钥>

# 管理员可以在网页中新增和测试模型渠道；不读取个人 pi 配置。
DATA_AGENT_ALLOW_MODEL_EDIT=1
DATA_AGENT_PI_IMPORT=0
DATA_AGENT_SECURE_AUTH_COOKIE=1

# 小规格机器的保守起点，不代表能保证这些会话同时满载。
DATA_AGENT_MAX_SESSIONS=4
DATA_AGENT_MAX_RESULT_ROWS=100000
DATA_AGENT_MAX_RESULT_BYTES=67108864
DATA_AGENT_MAX_SESSION_BYTES=134217728
DATA_AGENT_MAX_LOCAL_ROWS=25000
DATA_AGENT_MAX_LOCAL_BYTES=16777216
DATA_AGENT_RETENTION_DAYS=30

# 需要连接内网 / 回环数据库或跳板机时，经审核后改为 true。
DATA_AGENT_ALLOW_PRIVATE_NETWORK=false
```

说明：

- 不必预先填写 `DATA_AGENT_MODEL_*`，可以先启动网页，再由管理员配置模型。
- `DATA_AGENT_ALLOW_PRIVATE_NETWORK=true` 是网络访问授权，不是数据库只读授权；还应通过数据库权限、主机出站规则和网络隔离限制访问范围。
- **首次登录成功后删除 `DATA_AGENT_ADMIN_PASSWORD`**，再执行 `docker compose -p data-agent up -d --no-deps --force-recreate data-agent`。已有管理员不会因此删除；修改该变量也不会重置已有密码。
- 妥善备份加密主密钥。丢失或更换它会导致已保存的模型凭证和连接凭证无法解密。
- Compose 会把 `.env.prod` 注入容器，并把数据目录、监听地址和端口设为 `/data`、`0.0.0.0`、`8787`；容器内监听所有地址不等于向公网发布端口。

更多参数见 [`.env.example`](../.env.example)，模型配置见 [独立模型管理](model-management.md)。

管理员可从工作台打开「管理后台」，也可直接访问 `/admin`。已有的 `/accounts` 入口仍可使用。账号组和授权随 `accounts.db` 持久化，共享连接凭据与个人连接共用部署的主密钥，升级时请使用原有数据目录和密钥。

在「数据库资产」中保存专用只读连接，再向单个账号或账号组授权。授予「所有账号」会让以后新增的账号自动获得访问权。共享资产默认最多 100 条，可用 `DATA_AGENT_SHARED_ASSET_LIMIT` 调整。

普通账号的工作台只展示共享资产的库名、引擎、环境和目录。数据库账号的权限决定 SQL 实际可读取的数据与服务器元信息，例如部分数据库允许查询当前数据库身份。给共享资产授予所需库表的最小权限。

## 4. 设置资源上限并启动

根目录 `docker-compose.yml` 的默认运行上限为 **4 GiB 内存 / 2 核 CPU**，适合有额外系统余量的主机。不要将容器上限等同于整台主机容量。

例如在 2 vCPU / 4 GB 主机上，可创建本机专用的 `docker-compose.override.yml`：

```yaml
services:
  data-agent:
    deploy:
      resources:
        limits:
          memory: 1536m
          cpus: "1.25"
```

该文件已被 Git 忽略。下文不传 `-f` 的命令会由 Compose 自动合并此覆盖文件；如果自行指定 `-f`，应明确传入基础文件和覆盖文件，避免意外丢失资源上限。

验证配置并启动：

```bash
# 只校验，不将包含密钥的完整展开配置输出到终端或日志。
docker compose -p data-agent config --quiet

docker compose -p data-agent up -d --build
docker compose -p data-agent ps
docker compose -p data-agent logs --tail=100 data-agent
```

**此后固定使用同一目录及 `-p data-agent`**，否则可能创建另一套容器和空数据卷。运行上限不限制 `docker build` 的构建开销；资源紧张的共享主机应在 CI / 独立构建机制作镜像，再交付同架构镜像。

检查两个不同的健康接口：

```bash
curl -i http://127.0.0.1:8787/healthz
curl -i http://127.0.0.1:8787/readyz
```

- `/healthz` 返回 200：进程存活，网页可以用于首次配置。
- `/readyz` 返回 200：服务能解析到模型凭证 / 所需配置；**不等同于已经验证上游模型可用**，仍应在网页执行模型测试。
- 首次没有模型配置时 `/readyz` 返回 503 是正常现象，不要为此反复重启或关闭认证。

## 5. 访问与首次初始化

### 5.1 无域名：通过 SSH 隧道访问

在自己的电脑上执行，替换 SSH 用户和主机名：

```bash
ssh -N -L 8787:127.0.0.1:8787 "<SSH用户>@<服务器地址>"
```

浏览器访问 **http://localhost:8787/**，不要访问服务器公网 IP 的 8787。现代浏览器通常将 localhost 视为可信来源；若浏览器不接受 Secure Cookie，请配置 HTTPS，不要通过关闭安全 Cookie 来解决公网访问问题。

### 5.2 有域名：通过 HTTPS 反向代理访问

下面以**运行在宿主机上的 Caddy** 为例；如果代理也在容器里，它的 `127.0.0.1` 不指向宿主机，需要另行配置安全的容器网络。

将域名解析到服务器，并在 Caddy 的配置中增加站点；替换示例域名：

```caddyfile
agent.example.com {
    reverse_proxy 127.0.0.1:8787
    encode gzip
}
```

在 `.env.prod` 增加：

```dotenv
DATA_AGENT_TRUST_PROXY=1
```

只在确实经由一个可信代理、且后端不能被外部直连时使用该值；多层代理应按真实拓扑配置。验证代理配置后按其运维方式平滑加载，不要覆盖其他站点或重启无关服务。再让应用读取新环境：

```bash
docker compose -p data-agent up -d --no-deps --force-recreate data-agent
```

也可以使用已配置 TLS 的 Nginx，在相应 HTTPS `server` 块内配置：

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    # 必须用 $http_host：$host 会丢掉端口，而应用的同源校验逐字比较 Origin 与 Host。
    # 对外不是 443 时（例如 https://<ip>:8786），$host 会让写请求被判成跨域并返回 403。
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 300s;
}
```

保留原始 Host（含端口），正确传递客户端地址，并关闭响应缓冲以支持任务 SSE。上面不是完整的 Nginx TLS 配置，证书和 HTTPS 监听需由站点另行设置。

#### Jenkins 镜像部署

`docker-compose.image.yml` 把 [`deploy/nginx-d4t4gent.conf`](../deploy/nginx-d4t4gent.conf) 挂载为 nginx 主配置。配置固定 **1 个 worker**，避免大核数宿主机上 `worker_processes auto` 与代理容器的 256 MiB 内存上限冲突。上游经 Docker 内置 DNS `127.0.0.11` 动态解析 `data-agent`；应用容器重建换 IP 后，nginx 会自动更新地址，不需要每次发布都热重载。覆盖 nginx 镜像时须使用支持上游 `resolve` 的版本（开源版 1.27.3+）。

修改 nginx 配置时递增 `NGINX_CONF_REVISION`，由 Compose 仅重建代理以加载新配置。重建会短暂断开 HTTPS 连接。新版流水线会先用目标镜像执行 `nginx -t`，再更新服务；最后检查容器内和宿主机映射端口的 `/healthz`。不需要重置 `.env.prod`、数据卷或 Docker 网络。

公共 [Jenkinsfile](../Jenkinsfile) 从 Jenkins 的受信环境读取部署配置。选择 **Pipeline script from SCM**，指定受信分支，并把 Script Path 设为 `Jenkinsfile`。只让可信维护者选择构建分支。请在 Jenkins 凭据库保存密码和私钥，下面的凭据变量只填凭据 ID。

| 用途 | Jenkins 环境变量 |
| --- | --- |
| 代码检出 | `D4T4GENT_GIT_URL` 为无内嵌凭据的 HTTPS 仓库地址。私有仓库另设 `D4T4GENT_GIT_CREDENTIALS` |
| 构建并推送 | `D4T4GENT_REGISTRY` 为镜像仓库主机及可选端口，`D4T4GENT_PUSH_CREDENTIALS` 指向可推送账号 |
| 测试部署 | `D4T4GENT_PULL_CREDENTIALS`、`D4T4GENT_TEST_HOST`、`D4T4GENT_TEST_USER`、`D4T4GENT_TEST_PATH`、`D4T4GENT_TEST_NETWORK`、`D4T4GENT_TEST_SSH_CREDENTIALS` |

默认 `DEPLOY_ENV=none` 仍会构建并推送镜像。`test` 还会部署到已配置的测试机。模板预留的 `prod` 未配置，会在参数校验阶段停止。使用内联脚本的任务不会自动读取仓库更新。

手动使用镜像版 Compose 时，请在执行 Compose 的环境里设置 `D4T4GENT_IMAGE` 和 `D4T4GENT_NETWORK`，后者必须是目标机现有网络的名称。常规源码部署使用本指南前面的 `docker-compose.yml`，无需这两项。

### 5.3 初始化管理员与模型

1. 使用 `admin` 和首次设置的密码登录。
2. 在「模型配置 → 模型管理」新增渠道，填写 API 地址、协议、模型和自己的密钥。
3. 执行「测试草稿」，保存渠道并设为默认；测试会调用真实接口并可能计费。
4. 再检查 `/readyz`，使用只读数据库账号配置连接并验证一次分析。
5. 删除 `.env.prod` 中的初始管理员密码，重新创建应用容器使其退出容器环境。

全新部署不需要其他服务器的模型配置、API key、账号或历史数据。

## 6. 日常运维、备份与升级

### 状态与资源

```bash
docker compose -p data-agent ps
docker compose -p data-agent logs --tail=100 data-agent
docker stats --no-stream $(docker compose -p data-agent ps -q data-agent)
```

Docker 的实时统计不是历史峰值监控。若要跨容器重建保留 CPU / 内存历史，需要另行配置持续采集和持久化。

### 备份

数据卷包含 SQLite、模型凭证和历史文件，**不要直接对运行中的卷打包并当成一致性备份**。安排维护窗口，先停止这个项目，再打包，完成后启动；不需要停止 Docker 或其他应用。

下面在当前服务运行时查询真实卷名，避免误备份一个新建的空卷。辅助镜像应提前拉取，备份目录位于仓库之外：

```bash
docker pull alpine:3
CONTAINER_ID=$(docker compose -p data-agent ps -q data-agent)
test -n "$CONTAINER_ID" || { echo "未找到运行中的应用容器"; exit 1; }
VOLUME=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$CONTAINER_ID")
test -n "$VOLUME" || { echo "未找到 /data 命名卷"; exit 1; }

umask 077
DEST="$HOME/data-agent-backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DEST"
docker inspect --format '{{.Image}}' "$CONTAINER_ID" > "$DEST/image-id.txt"

docker compose -p data-agent stop -t 30 data-agent || { echo "停服失败，取消备份" >&2; exit 1; }
if docker run --rm \
  --mount "type=volume,src=$VOLUME,dst=/data,readonly" \
  --mount "type=bind,src=$DEST,dst=/backup" \
  alpine:3 tar czf /backup/data.tar.gz -C /data .; then
  docker compose -p data-agent start data-agent
else
  docker compose -p data-agent start data-agent
  echo "备份失败，请检查错误；不要将本次文件用于恢复。" >&2
  exit 1
fi
```

另外通过受控的密钥库 / 加密配置备份保存 `.env.prod` 和本机资源覆盖文件，尤其是 `DATA_AGENT_PROFILE_SECRET_KEY`。不要把主密钥、明文配置或备份提交到仓库或公开存储。

### 升级与回滚

升级前先完成上述一致性备份、保留生产配置及旧镜像，检查版本说明及数据格式变化。工作区有修改时先处理，不要用强制重置覆盖本机变更。

```bash
git fetch origin
# 在这里检出经过验证的新 tag / 提交；不要盲目跟随未知分支。
git checkout "<新版本tag或提交>"
docker compose -p data-agent config --quiet
docker compose -p data-agent up -d --build --no-deps data-agent
curl -i http://127.0.0.1:8787/healthz
curl -i http://127.0.0.1:8787/readyz
```

重建会中断进行中的任务，活动数据库会话需要重连。回滚应使用已保留的旧镜像、匹配的配置，且在数据格式改变时恢复匹配的数据备份；仅检出旧代码不保证能读取升级后的数据。

注意：

- **禁止将 `docker compose down -v` 当成重启命令**，它会删除项目数据卷。
- 不要执行全局 `docker system prune` 来清理本项目；按保留和回滚策略定向处理旧镜像。
- 生产默认保留 30 天分析数据；审计 `ndjson` 不受该清理策略管理，需要单独的归档 / 轮转。
- 本文只维护通用部署配置。实例 IP、域名、凭证和站点专属运维脚本应留在仓库之外。

## 7. 常见问题

| 现象 | 检查项 |
| --- | --- |
| 直接访问服务器 IP 的 8787 失败 | 默认只绑定本机，这是预期行为；使用 SSH 隧道或 HTTPS 代理。 |
| 能打开网页但登录后无效 | 检查 HTTPS / localhost、Secure Cookie、代理转发的 Host，不能用公网明文 HTTP 替代。 |
| `/healthz` 为 200、`/readyz` 为 503 | 登录管理员配置模型渠道和密钥，检查日志；无需复制个人 pi 目录。 |
| 内网数据库连接被拒绝 | 审核并设置 `DATA_AGENT_ALLOW_PRIVATE_NETWORK`，检查服务器网络和数据库白名单。容器内的 localhost 不是宿主机数据库。 |
| 重建后看起来像全新安装 | 核对项目目录、`-p data-agent` 和实际卷挂载，确认没有换项目名或删除数据卷。 |
| 已保存的密钥 / 连接无法解密 | 检查是否误换 `DATA_AGENT_PROFILE_SECRET_KEY`；从安全备份恢复原密钥。 |
| 容器被 OOM 杀死 | 检查实际资源上限、任务峰值、结果和会话预算；降低预算或扩容，不能只参考空闲占用。 |
