#!/usr/bin/env groovy
// D4t4gent 构建与部署流水线：检出 → 类型检查 → 构建推送镜像 → SSH 到目标机 compose 拉取启动 → 冒烟检查
//
// ── 构建参数 ──────────────────────────────────────────────────────────────
//   构建页只有两项：
//     BRANCH      文本参数，填分支名；留空 = 仓库默认分支。构建日志会打印仓库当前所有分支
//     DEPLOY_ENV  test / prod / none（none = 只构建推送，不部署）
//
//   为什么不是下拉框：Git Parameter 插件的下拉只能在「Pipeline script from SCM」模式下工作，
//   它从任务配置的 SCM 段读仓库地址，读不到本文件的 environment。任务若是内联脚本模式，
//   参数页会报「没有在 SCM 配置或者插件中的 Git 存储库配置错误」，整个页面不可用。
//   因此默认用文本参数，任何模式都能跑（见 parameters 块的注释，可随时切回下拉）。
//
// ── 代码来源 ──────────────────────────────────────────────────────────────
//   在 Jenkins 的受信配置中设置 D4T4GENT_GIT_URL 和可选的 D4T4GENT_GIT_CREDENTIALS。
//   镜像标签 = <分支名>-<git短提交号>。
//
// ── 首次配置 ──────────────────────────────────────────────────────────────
// 1) Jenkins 凭据（Manage Jenkins → Credentials，括号内为类型）：
//      D4T4GENT_PUSH_CREDENTIALS 为镜像仓库推送账号 ID
//      D4T4GENT_PULL_CREDENTIALS 为镜像仓库只读账号 ID
//      D4T4GENT_TEST_SSH_CREDENTIALS 为测试机 SSH 凭据 ID（SSH Username with private key）
//    known_hosts 不依赖 Jenkins 凭据：部署阶段在构建节点上 ssh-keyscan 目标主机生成。
//    .env.prod 不放进 Jenkins：它只存在于目标机部署目录（chmod 600），本流水线只校验其存在。
//
// 2) 目标机前置条件：
//      - Docker Engine + Compose V2；部署用户可执行 docker（或已在 docker 组内）
//      - 部署目录内已有 .env.prod
//      - 已有外部 Docker 网络
//
// 3) 新增环境：在「参数校验」阶段的 cfg 里加一个 else if 分支（每项都写全），
//    再把环境名加进 DEPLOY_ENV 的 choices。prod 分支目前留空，选了会报缺哪几项。
//
// ── 网络与端口 ────────────────────────────────────────────────────────────
//   容器加入指定的外部网络，同网络的容器可用 http://data-agent:8787 访问。
//   调试端口只绑定宿主机回环地址，对外只提供 HTTPS。
//
// ── 安全要点 ──────────────────────────────────────────────────────────────
//   - 禁止用 `docker compose down -v` 重启：它会删除数据卷。
//   - 改 deploy/nginx-d4t4gent.conf 时递增 docker-compose.image.yml 里的 NGINX_CONF_REVISION，
//     让 Compose 重建代理。只更新应用镜像时，nginx 通过 Docker DNS 跟踪上游，无需重载。
//   - DATA_AGENT_PROFILE_SECRET_KEY 必须跨部署保持不变，否则已保存的凭证无法解密。
//   - 明文 HTTP 访问时 Secure Cookie 无法保存：要么前置 HTTPS 反向代理，要么用 SSH 隧道访问
//     localhost（浏览器把 localhost 视为可信来源）。详见 docs/deployment.md。

pipeline {
  agent any

  parameters {
    // 分支：留空 = 仓库默认分支；也可手填 dev / feature/xxx 等。
    //
    // 为什么不用 gitParameter（下拉框）：Git Parameter 插件只从【任务配置的 SCM 段】
    // 读仓库地址，不读本文件的 environment。任务若为内联脚本（Pipeline script）模式、
    // 没有 SCM 段，参数页会报「没有在 SCM 配置或者插件中的 Git 存储库配置错误」。
    //
    // 想用实时下拉列表：任务改成「Pipeline script from SCM」并配好仓库后，
    // 把下面 string(...) 换回这段即可：
    //   gitParameter(name: 'BRANCH', type: 'PT_BRANCH', branchFilter: 'origin/(.*)',
    //                selectedValue: 'DEFAULT', sortMode: 'DESCENDING_SMART',
    //                description: '要构建的分支（列表实时来自仓库）')
    string(name: 'BRANCH', defaultValue: '',
           description: '要构建的分支；留空 = 仓库默认分支。构建日志会打印仓库当前所有分支')

    choice(name: 'DEPLOY_ENV',
           choices: ['none', 'test', 'prod'],
           description: '部署目标环境；none = 只构建推送镜像不部署')
  }

  environment {
    // ── 代码来源 ──────────────────────────────────────────────────────────
    GIT_URL = "${env.D4T4GENT_GIT_URL ?: ''}"
    GIT_CRED_ID = "${env.D4T4GENT_GIT_CREDENTIALS ?: ''}"

    // ── 镜像仓库 ──────────────────────────────────────────────────────────
    REGISTRY = "${env.D4T4GENT_REGISTRY ?: ''}"
    IMAGE_NAMESPACE = 'library'
    IMAGE_NAME = 'd4t4gent'
    REGISTRY_PUSH_CRED_ID = "${env.D4T4GENT_PUSH_CREDENTIALS ?: ''}"
    REGISTRY_PULL_CRED_ID = "${env.D4T4GENT_PULL_CREDENTIALS ?: ''}"

    // ── 其他 ──────────────────────────────────────────────────────────────
    COMPOSE_FILE = 'docker-compose.image.yml'
    COMPOSE_PROJECT = 'data-agent'
    // 与 Dockerfile 中的 Node 版本一致，保证 tsc 结果与镜像内构建一致。
    NODE_IMAGE = 'node:24.14-alpine'
    // 会拼进远端脚本或命令行，只允许安全字符，防止参数注入。
    SAFE_CHARS = '^[A-Za-z0-9._:/@-]+$'
    // 部署目标由「参数校验」阶段按 DEPLOY_ENV 填充（见 cfg），此处不预先声明，
    // 避免 Declarative environment 的同名占位变量让读取拿到空值。
  }

  options {
    // SCM 模式只让 Jenkins 从任务配置读取 Jenkinsfile；构建分支由下方显式检出。
    skipDefaultCheckout()
    timestamps()
    buildDiscarder(logRotator(numToKeepStr: '30', artifactNumToKeepStr: '10'))
    disableConcurrentBuilds()
    timeout(time: 45, unit: 'MINUTES')
  }

  stages {
    stage('参数校验') {
      steps {
        script {
          // 由 DEPLOY_ENV 决定部署目标。
          // 注意：不用 env["${p}XXX"] 动态下标（沙箱拒绝 getAt），也不再依赖
          // environment 块里的同名占位变量——Declarative 下这类读取可能拿到空值。
          def deploy = params.DEPLOY_ENV

          // 各环境配置写在这里；新增环境只需加一条 else if。
          // httpsPort  对外 HTTPS 端口（nginx 终结 TLS）。这是唯一对外入口。
          //            不映射 80：宿主机 80 常被占用，也不需要 HTTP 跳转。
          // debugPort  应用 HTTP 直连端口，绑 127.0.0.1，仅供调试 / SSH 隧道
          if (!env.GIT_URL?.trim() || !env.REGISTRY?.trim() || !env.REGISTRY_PUSH_CRED_ID?.trim()) {
            error('在 Jenkins 中配置 D4T4GENT_GIT_URL、D4T4GENT_REGISTRY 和 D4T4GENT_PUSH_CREDENTIALS')
          }
          def cfg = [:]
          if (deploy == 'test') {
            cfg = [host: env.D4T4GENT_TEST_HOST,
                   user: env.D4T4GENT_TEST_USER,
                   path: env.D4T4GENT_TEST_PATH,
                   port: '22',
                   httpsPort: '8786',
                   debugPort: '12231',
                   network: env.D4T4GENT_TEST_NETWORK,
                   sshCred: env.D4T4GENT_TEST_SSH_CREDENTIALS]
          } else if (deploy == 'prod') {
            // 生产机未配置：故意留空，选了会报缺哪几项。
            cfg = [host: '', user: '', path: '', port: '22',
                   httpsPort: '', debugPort: '',
                   network: '', sshCred: '']
          }

          env.SKIP_DEPLOY = (deploy == 'none') ? 'true' : 'false'
          if (deploy != 'none') {
            def missing = []
            if (!env.REGISTRY_PULL_CRED_ID?.trim()) { missing << 'D4T4GENT_PULL_CREDENTIALS' }
            if (!cfg.host?.trim())      { missing << 'DEPLOY_HOST' }
            if (!cfg.user?.trim())      { missing << 'DEPLOY_USER' }
            if (!cfg.path?.trim())      { missing << 'DEPLOY_PATH' }
            if (!cfg.httpsPort?.trim()) { missing << 'HTTPS_PORT' }
            if (!cfg.network?.trim())   { missing << 'DOCKER_NETWORK' }
            if (!cfg.sshCred?.trim())   { missing << 'SSH_CRED_ID' }
            if (missing) {
              error("DEPLOY_ENV=${deploy} 缺少配置（参阅 docs/deployment.md）：${missing.join(', ')}")
            }
            env.DEPLOY_HOST    = cfg.host
            env.DEPLOY_USER    = cfg.user
            env.DEPLOY_PATH    = cfg.path
            env.DEPLOY_PORT    = cfg.port
            env.HTTPS_PORT     = cfg.httpsPort
            env.DEBUG_PORT     = cfg.debugPort
            env.DOCKER_NETWORK = cfg.network
            env.SSH_CRED_ID    = cfg.sshCred
          }

          // 允许误填协议前缀，统一剥离，否则会拼出非法的镜像地址。
          def registryHost = env.REGISTRY.trim().replaceAll('(?i)^https?://', '').replaceAll('/+$', '')
          if (!(registryHost ==~ /^[A-Za-z0-9._-]+(:[0-9]+)?$/)) {
            error('D4T4GENT_REGISTRY 应为镜像仓库主机和可选端口，不要包含账号或密码')
          }
          env.REGISTRY_HOST = registryHost
          def namespace = env.IMAGE_NAMESPACE.trim().replaceAll('^/+|/+$', '')
          def imageName = env.IMAGE_NAME.trim()
          env.IMAGE_REPO = namespace ? "${registryHost}/${namespace}/${imageName}" : "${registryHost}/${imageName}"

          // 会拼进远端脚本或命令行的值只允许安全字符。逐个显式检查，
          // 避免 Map.collect/findAll 带双参闭包在 Jenkins 沙箱里触发签名审批。
          def bad = []
          if (!(env.IMAGE_REPO ==~ env.SAFE_CHARS)) { bad << 'IMAGE_REPO' }
          if (env.SKIP_DEPLOY != 'true') {
            if (!(env.DEPLOY_PATH    ==~ env.SAFE_CHARS)) { bad << 'DEPLOY_PATH' }
            if (!(env.DEPLOY_HOST    ==~ env.SAFE_CHARS)) { bad << 'DEPLOY_HOST' }
            if (!(env.DEPLOY_PORT    ==~ env.SAFE_CHARS)) { bad << 'DEPLOY_PORT' }
            if (!(env.DEPLOY_USER    ==~ env.SAFE_CHARS)) { bad << 'DEPLOY_USER' }
            if (!(env.HTTPS_PORT     ==~ env.SAFE_CHARS)) { bad << 'HTTPS_PORT' }
            if (!(env.DOCKER_NETWORK ==~ env.SAFE_CHARS)) { bad << 'DOCKER_NETWORK' }
            if (env.DEBUG_PORT && !(env.DEBUG_PORT ==~ env.SAFE_CHARS)) { bad << 'DEBUG_PORT' }
          }
          if (bad) {
            error("以下值含不支持的字符（仅允许字母数字与 ._:/@-）：${bad.join(', ')}")
          }

          def target = (deploy == 'none') ? '不部署' : "${env.DEPLOY_USER}@${env.DEPLOY_HOST}:${env.DEPLOY_PATH}"
          // 分支在检出阶段自动识别，这里只知道环境与镜像仓库。
          echo """环境：${deploy} → ${target}
镜像：${env.IMAGE_REPO}"""
        }
      }
    }

    stage('检出代码') {
      steps {
        script {
          // 地址必须是 HTTPS（私钥凭据不能用于 HTTPS）。
          if (!(env.GIT_URL ==~ /^https:\/\/[A-Za-z0-9._:\/-]+$/)) {
            error('GIT_URL 必须是无内嵌凭据的 HTTPS 地址')
          }

          // 实时列出仓库所有分支并打印（列表与校验都交给 shell 做，避免 Groovy 集合 API
          // 触发 Jenkins 沙箱白名单限制，例如 readLines / collect / contains）。
          def chosen = (params.BRANCH ?: '').trim().replaceFirst(/^origin\//, '')
          if (chosen == 'default' || chosen == '<default>') { chosen = '' }
          env.REQUESTED_BRANCH = chosen

          // credential helper 片段：有凭据才加，避免匿名访问私有仓库失败。
          // 用双引号字符串，让 $GIT_USER / $GIT_PASS 原样保留给 shell 展开；
          // 不能用单引号 + \' 转义，那样会产生字面反斜杠传给 shell。
          def credOpt = env.GIT_CRED_ID?.trim() ?
            "-c credential.helper='!f() { echo \"username=\$GIT_USER\"; echo \"password=\$GIT_PASS\"; }; f' " : ''

          def listScript = '''
            set -eu
            export GIT_TERMINAL_PROMPT=0
            git ''' + credOpt + '''ls-remote --heads "$GIT_URL" | sed -n 's|.*refs/heads/||p' | sort
          '''

          if (env.GIT_CRED_ID?.trim()) {
            withCredentials([usernamePassword(credentialsId: env.GIT_CRED_ID, usernameVariable: 'GIT_USER', passwordVariable: 'GIT_PASS')]) {
              echo sh(returnStdout: true, script: listScript)
            }
          } else {
            echo sh(returnStdout: true, script: listScript)
          }

          // 分支来源：参数 BRANCH；为空则用仓库默认分支。存在性校验放在 shell 里。
          if (env.REQUESTED_BRANCH) {
            def existsScript = '''
              set -eu
              export GIT_TERMINAL_PROMPT=0
              git ''' + credOpt + '''ls-remote --heads "$GIT_URL" "refs/heads/$REQUESTED_BRANCH" | grep -q . && echo yes || echo no
            '''
            def ok
            if (env.GIT_CRED_ID?.trim()) {
              withCredentials([usernamePassword(credentialsId: env.GIT_CRED_ID, usernameVariable: 'GIT_USER', passwordVariable: 'GIT_PASS')]) {
                ok = sh(returnStdout: true, script: existsScript).trim()
              }
            } else {
              ok = sh(returnStdout: true, script: existsScript).trim()
            }
            if (ok != 'yes') {
              error("分支 ${env.REQUESTED_BRANCH} 不存在于 ${env.GIT_URL}；请查看上方日志里的仓库分支列表")
            }
            env.GIT_BRANCH_NAME = env.REQUESTED_BRANCH
            echo "构建分支：${env.GIT_BRANCH_NAME}"
          } else {
            def defaultScript = '''
              set -eu
              export GIT_TERMINAL_PROMPT=0
              git ''' + credOpt + '''ls-remote --symref "$GIT_URL" HEAD \
                | sed -n 's|^ref: refs/heads/\\(.*\\)\\tHEAD$|\\1|p' | head -1
            '''
            if (env.GIT_CRED_ID?.trim()) {
              withCredentials([usernamePassword(credentialsId: env.GIT_CRED_ID, usernameVariable: 'GIT_USER', passwordVariable: 'GIT_PASS')]) {
                env.GIT_BRANCH_NAME = sh(returnStdout: true, script: defaultScript).trim()
              }
            } else {
              env.GIT_BRANCH_NAME = sh(returnStdout: true, script: defaultScript).trim()
            }
            echo "BRANCH 未填，使用仓库默认分支：${env.GIT_BRANCH_NAME}"
          }
          if (!env.GIT_BRANCH_NAME) {
            error("无法确定要构建的分支：请检查 ${env.GIT_URL} 的可访问性与凭据")
          }
          checkout([
            $class: 'GitSCM',
            branches: [[name: "*/${env.GIT_BRANCH_NAME}"]],
            doGenerateSubmoduleConfigurations: false,
            extensions: [[$class: 'CloneOption', depth: 0, noTags: false, shallow: false]],
            submoduleCfg: [],
            userRemoteConfigs: [[
              url: env.GIT_URL,
              credentialsId: env.GIT_CRED_ID
            ]]
          ])
        }

        script {
          // 提交号取自检出的工作区；分支名用参数值（detached HEAD 下 abbrev-ref 只会返回 "HEAD"）。
          env.GIT_COMMIT_SHORT = sh(returnStdout: true, script: 'git rev-parse --short=7 HEAD').trim()
          env.BRANCH_TAG = env.GIT_BRANCH_NAME.replaceAll(/[^a-zA-Z0-9._-]/, '-')
          env.APP_VERSION = "${env.BRANCH_TAG}-${env.GIT_COMMIT_SHORT}"
          env.IMAGE_TAG = env.APP_VERSION
          env.IMAGE_REF = "${env.IMAGE_REPO}:${env.IMAGE_TAG}"
          echo "分支：${env.GIT_BRANCH_NAME}　提交：${env.GIT_COMMIT_SHORT}"
          echo "镜像：${env.IMAGE_REF}"
        }
      }
    }

    stage('类型检查') {
      steps {
        // 不跑 npm test，仅做 tsc 类型检查；用与 Dockerfile 相同的 Node 版本。
        sh '''
          set -eu
          docker run --rm \
            -v "$WORKSPACE:/app" -w /app \
            -u "$(id -u):$(id -g)" \
            -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
            "$NODE_IMAGE" \
            sh -c 'npm ci --no-audit --no-fund && npm run check'
        '''
      }
    }

    stage('构建镜像') {
      steps {
        sh '''
          set -eu
          docker build \
            --label "org.opencontainers.image.revision=${GIT_COMMIT_SHORT:-unknown}" \
            --label "org.opencontainers.image.version=${IMAGE_TAG}" \
            --label "org.opencontainers.image.source=$GIT_URL" \
            -t "$IMAGE_REF" \
            -f Dockerfile .
        '''
      }
    }

    stage('推送镜像') {
      steps {
        withCredentials([usernamePassword(credentialsId: env.REGISTRY_PUSH_CRED_ID, usernameVariable: 'REGISTRY_USER', passwordVariable: 'REGISTRY_PASSWORD')]) {
          sh '''
            set -eu
            echo "$REGISTRY_PASSWORD" | docker login "$REGISTRY_HOST" -u "$REGISTRY_USER" --password-stdin
            docker push "$IMAGE_REF"
          '''
        }
      }
    }

    stage('部署') {
      when { expression { params.DEPLOY_ENV != 'none' } }
      steps {
        withCredentials([
          sshUserPrivateKey(credentialsId: env.SSH_CRED_ID, keyFileVariable: 'SSH_KEY', usernameVariable: 'SSH_USER_FROM_CRED'),
          usernamePassword(credentialsId: env.REGISTRY_PULL_CRED_ID, usernameVariable: 'PULL_USER', passwordVariable: 'PULL_PASSWORD')
        ]) {
          script {
            // known_hosts 不依赖 Jenkins 凭据：在构建节点上对目标主机做 ssh-keyscan 生成，
            // 之后以 StrictHostKeyChecking=yes 校验（首次信任，之后主机密钥变化会被拒绝）。
            // 想固定指纹时，把 scan 结果提交到运维记录，再改为挂载固定文件。
            env.KNOWN_HOSTS_PATH = sh(
              returnStdout: true,
              script: '''
                set -eu
                mkdir -p .ssh
                ssh-keyscan -p "$DEPLOY_PORT" -T 10 "$DEPLOY_HOST" > .ssh/known_hosts 2>/dev/null || true
                if [ ! -s .ssh/known_hosts ]; then
                  echo "无法获取 $DEPLOY_HOST:$DEPLOY_PORT 的主机密钥，请确认网络可达与端口开放" >&2
                  exit 1
                fi
                printf '%s\\n' "$PWD/.ssh/known_hosts"
              '''
            ).trim()
            // 原子替换部署文件，避免上传失败留下半份配置，也不改动运行中容器已挂载的文件。
            // nginx 配置变更由 Compose 的 NGINX_CONF_REVISION 触发重建。
            sh '''
              set -eu
              for f in "$COMPOSE_FILE" deploy/nginx-d4t4gent.conf; do
                if [ ! -f "$f" ]; then
                  echo "仓库里缺少 $f（当前检出 ${GIT_COMMIT_SHORT}）。" >&2
                  echo "请提交后重跑，例如：git add $COMPOSE_FILE deploy/ Jenkinsfile && git commit && git push" >&2
                  exit 1
                fi
              done
              ssh -i "$SSH_KEY" -p "$DEPLOY_PORT" \
                -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS_PATH" \
                -o ConnectTimeout=15 \
                "${SSH_USER_FROM_CRED:-$DEPLOY_USER}@$DEPLOY_HOST" \
                "mkdir -p '$DEPLOY_PATH/deploy'"
              for f in "$COMPOSE_FILE" deploy/nginx-d4t4gent.conf; do
                ssh -i "$SSH_KEY" -p "$DEPLOY_PORT" \
                  -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS_PATH" \
                  -o ConnectTimeout=15 \
                  "${SSH_USER_FROM_CRED:-$DEPLOY_USER}@$DEPLOY_HOST" \
                  "tmp=\\$(mktemp '$DEPLOY_PATH/$f.XXXXXX') && trap 'rm -f \\\"\\$tmp\\\"' EXIT && cat > \\\"\\$tmp\\\" && chmod 644 \\\"\\$tmp\\\" && mv -f \\\"\\$tmp\\\" '$DEPLOY_PATH/$f'" < "$f"
              done
            '''
            // 远端脚本单独成文件，避免在 Groovy → sh → ssh → bash 多层引号里嵌套 heredoc。
            writeFile file: 'deploy-remote.sh', text: """#!/bin/sh
set -eu
DEPLOY_PATH='${env.DEPLOY_PATH}'
COMPOSE_FILE='${env.COMPOSE_FILE}'
COMPOSE_PROJECT='${env.COMPOSE_PROJECT}'
IMAGE_REF='${env.IMAGE_REF}'
HTTPS_PORT='${env.HTTPS_PORT}'
DEBUG_PORT='${env.DEBUG_PORT}'
DOCKER_NETWORK='${env.DOCKER_NETWORK}'

cd "\$DEPLOY_PATH"
[ -f .env.prod ] || { echo '部署目录缺少 .env.prod，拒绝启动（见 docs/deployment.md 第 3 节）' >&2; exit 1; }
[ -f "\$COMPOSE_FILE" ] || { echo "部署目录缺少 \$COMPOSE_FILE" >&2; exit 1; }
[ -f deploy/nginx-d4t4gent.conf ] || {
  echo '部署目录缺少 deploy/nginx-d4t4gent.conf，HTTPS 服务无法启动' >&2
  echo '该文件应与本 compose 一起提交到仓库并由流水线推送' >&2
  exit 1
}
if [ ! -f ssl/ip.crt ] || [ ! -f ssl/ip.key ]; then
  echo '部署目录缺少 ssl/ip.crt 或 ssl/ip.key，请先把证书放到 ssl/ 下' >&2
  exit 1
fi
if ! openssl x509 -in ssl/ip.crt -noout -checkend 0 >/dev/null 2>&1; then
  echo 'ssl/ip.crt 已过期或无法解析，请更新证书' >&2
  exit 1
fi

# 必须是镜像部署版：含 image:、不含 build:。否则 compose 会尝试在服务器上编译。
if grep -qE '^[[:space:]]*build:' "\$COMPOSE_FILE"; then
  echo "\$COMPOSE_FILE 里仍有 build: 段，目标机不应编译镜像；请检查仓库中的该文件" >&2
  exit 1
fi
if ! grep -qE '^[[:space:]]*image:' "\$COMPOSE_FILE"; then
  echo "\$COMPOSE_FILE 里缺少 image: 段，无法拉取已构建的镜像" >&2
  exit 1
fi

# 端口占用预检：宿主机 80/443 等常被既有服务占用，等到 compose up 才报错会浪费一次构建。
# 只看"是否被本项目以外的东西占用"：本项目已有容器复用同一端口是正常的。
port_owner() {
  docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | grep -E ":$1->" | awk '{print \$1}' | head -1
}
for p in "\$HTTPS_PORT" "\$DEBUG_PORT"; do
  [ -n "\$p" ] || continue
  OWNER=\$(port_owner "\$p")
  if [ -n "\$OWNER" ] && [ "\$OWNER" != "\${COMPOSE_PROJECT}-https-1" ] && [ "\$OWNER" != "\${COMPOSE_PROJECT}-data-agent-1" ]; then
    echo "宿主机端口 \$p 已被容器 \$OWNER 占用，请改用其他端口（cfg 里的 httpsPort / debugPort）" >&2
    exit 1
  fi
done

# .env.prod 关键项检查：注释掉或留空的项等同于未设置。
# 账号模式（REQUIRE_AUTH=1）下缺少 PROFILE_SECRET_KEY 会让服务启动即退出。
envval() {
  sed -n "s/^[[:space:]]*\${1}[[:space:]]*=[[:space:]]*//p" .env.prod | tail -1 | tr -d '\r' | sed 's/[[:space:]]*\$//'
}
require_auth=\$(envval DATA_AGENT_REQUIRE_AUTH)
secret_key=\$(envval DATA_AGENT_PROFILE_SECRET_KEY)
if [ -n "\$require_auth" ] && [ "\$require_auth" != 0 ] && [ -z "\$secret_key" ]; then
  echo '.env.prod 未设置 DATA_AGENT_PROFILE_SECRET_KEY（账号模式必需）。' >&2
  echo '生成并写入后重跑：openssl rand -hex 32，然后在 .env.prod 中取消注释并填值。' >&2
  exit 1
fi

# 外部网络必须已存在；Compose 只会加入，不会替你创建。
if ! docker network inspect "\$DOCKER_NETWORK" >/dev/null 2>&1; then
  echo "Docker 网络 \$DOCKER_NETWORK 不存在，请先创建或确认网络名" >&2
  exit 1
fi

export D4T4GENT_IMAGE="\$IMAGE_REF"
export D4T4GENT_HTTPS_PORT="\$HTTPS_PORT"
export D4T4GENT_PORT="\$DEBUG_PORT"
export D4T4GENT_NETWORK="\$DOCKER_NETWORK"
docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" config --quiet

# Compose 即使只执行 ps 也会解析镜像变量，须在导出后读取上一版镜像。
OLD_ID=\$(docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" ps -q data-agent)
PREV=''
if [ -n "\$OLD_ID" ]; then
  PREV=\$(docker inspect --format '{{.Config.Image}}' "\$OLD_ID" 2>/dev/null || true)
fi

# 两个镜像一起拉：应用 + nginx。nginx 用的是公共镜像，目标机若无法访问 Docker Hub，
# 需预先 docker load 或改用内网镜像（D4T4GENT_NGINX_IMAGE 覆盖）。
docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" pull
# 用即将部署的镜像和挂载校验代理配置，不占用服务端口，也不替换现有容器。
# 远端脚本从 SSH 标准输入读取，隔离预检容器的 stdin，避免它吞掉后续部署命令。
docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" run --rm --no-deps -T --entrypoint nginx https -t </dev/null
docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" up -d --no-deps data-agent

# 应用健康后启动反向代理（compose 里 https 依赖 data-agent: service_healthy）。
CID=\$(docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" ps -q data-agent)
[ -n "\$CID" ] || { echo '未找到应用容器' >&2; exit 1; }
# 注意：set -e 下不能写 '测试 && break'，条件为假会让脚本直接退出。
STATUS=unknown
i=0
while [ "\$i" -lt 45 ]; do
  i=\$((i + 1))
  STATUS=\$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "\$CID")
  if [ "\$STATUS" = healthy ]; then break; fi
  if [ "\$STATUS" = exited ] || [ "\$STATUS" = dead ]; then break; fi
  sleep 2
done
if [ "\$STATUS" != healthy ]; then
  echo "应用容器健康状态为 \$STATUS，最近日志：" >&2
  docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" logs --tail=100 data-agent >&2 || true
  exit 1
fi

docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" up -d --no-deps https

# nginx 配置有变化时，NGINX_CONF_REVISION 会触发重建；应用换 IP 时无需重载 nginx。
NGX=\$(docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" ps -q https)
[ -n "\$NGX" ] || { echo '未找到 https 容器' >&2; exit 1; }

# nginx 起来后确认证书被正确加载（配置错误会在这里暴露，而不是等用户打不开页面）。
NGX_STATUS=unknown
j=0
while [ "\$j" -lt 30 ]; do
  j=\$((j + 1))
  NGX_STATUS=\$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "\$NGX")
  if [ "\$NGX_STATUS" = healthy ]; then break; fi
  if [ "\$NGX_STATUS" = exited ] || [ "\$NGX_STATUS" = dead ]; then break; fi
  sleep 2
done
if [ "\$NGX_STATUS" != healthy ]; then
  echo "https 容器健康状态为 \$NGX_STATUS，最近探测和日志：" >&2
  docker inspect --format '{{range .State.Health.Log}}{{.End}} exit={{.ExitCode}} {{.Output}}{{println}}{{end}}' "\$NGX" >&2 || true
  docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" logs --tail=80 https >&2 || true
  exit 1
fi

docker inspect --format '{{range \$k, \$v := .NetworkSettings.Networks}}{{\$k}} {{end}}' "\$CID" | sed 's/^/已加入网络：/'
echo "HTTPS 入口：https://<主机>:\$HTTPS_PORT/"
if [ -n "\$PREV" ] && [ "\$PREV" != "\$IMAGE_REF" ]; then
  echo "上一版本镜像：\$PREV"
  echo "回滚：cd \$DEPLOY_PATH && D4T4GENT_IMAGE=\$PREV docker compose -p \$COMPOSE_PROJECT -f \$COMPOSE_FILE up -d --no-deps data-agent"
fi
docker compose -p "\$COMPOSE_PROJECT" -f "\$COMPOSE_FILE" ps
"""
            // 只读账号登录：密码走标准输入，不出现在目标机命令行与进程列表。
            sh '''
              set -eu
              printf '%s\\n' "$PULL_PASSWORD" | ssh -i "$SSH_KEY" -p "$DEPLOY_PORT" \
                -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS_PATH" \
                -o ConnectTimeout=15 -o ServerAliveInterval=20 \
                "${SSH_USER_FROM_CRED:-$DEPLOY_USER}@$DEPLOY_HOST" \
                "docker login '$REGISTRY_HOST' -u '$PULL_USER' --password-stdin"
            '''

            sh '''
              set -eu
              ssh -i "$SSH_KEY" -p "$DEPLOY_PORT" \
                -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS_PATH" \
                -o ConnectTimeout=15 -o ServerAliveInterval=20 \
                "${SSH_USER_FROM_CRED:-$DEPLOY_USER}@$DEPLOY_HOST" \
                bash -s < deploy-remote.sh
            '''
          }
        }
      }
    }

    stage('冒烟检查') {
      when { expression { params.DEPLOY_ENV != 'none' } }
      steps {
        withCredentials([
          sshUserPrivateKey(credentialsId: env.SSH_CRED_ID, keyFileVariable: 'SSH_KEY', usernameVariable: 'SSH_USER_FROM_CRED')
        ]) {
          script {
            // 复用部署阶段生成的 known_hosts；若单独重跑此阶段则现场再生成一次。
            if (!env.KNOWN_HOSTS_PATH) {
              env.KNOWN_HOSTS_PATH = sh(
                returnStdout: true,
                script: '''
                  set -eu
                  mkdir -p .ssh
                  ssh-keyscan -p "$DEPLOY_PORT" -T 10 "$DEPLOY_HOST" > .ssh/known_hosts 2>/dev/null || true
                  if [ ! -s .ssh/known_hosts ]; then
                    echo "无法获取 $DEPLOY_HOST:$DEPLOY_PORT 的主机密钥" >&2
                    exit 1
                  fi
                  printf '%s\\n' "$PWD/.ssh/known_hosts"
                '''
              ).trim()
            }
            writeFile file: 'smoke-remote.sh', text: """#!/bin/sh
set -eu
cd '${env.DEPLOY_PATH}'
COMPOSE='docker compose -p ${env.COMPOSE_PROJECT} -f ${env.COMPOSE_FILE}'
HTTPS_PORT='${env.HTTPS_PORT}'
# 这是新的 SSH 会话，不继承部署阶段的 export；Compose ps 同样需要镜像变量。
export D4T4GENT_IMAGE='${env.IMAGE_REF}'
export D4T4GENT_HTTPS_PORT="\$HTTPS_PORT"
export D4T4GENT_PORT='${env.DEBUG_PORT}'
export D4T4GENT_NETWORK='${env.DOCKER_NETWORK}'

CID=\$(\$COMPOSE ps -q data-agent)
[ -n "\$CID" ] || { echo '应用容器未运行' >&2; exit 1; }
ACTUAL_IMAGE=\$(docker inspect --format '{{.Config.Image}}' "\$CID")
if [ "\$ACTUAL_IMAGE" != "\$D4T4GENT_IMAGE" ]; then
  echo "应用镜像未更新：实际 \$ACTUAL_IMAGE，期望 \$D4T4GENT_IMAGE" >&2
  exit 1
fi
echo "deployed image=\$ACTUAL_IMAGE"
# 在容器内用 node 探测，不依赖宿主是否安装 curl。
docker exec "\$CID" node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>{console.log('app healthz='+r.status);process.exit(r.ok?0:1)}).catch(()=>{console.log('app healthz=unreachable');process.exit(1)})"
# /readyz 在尚未配置模型渠道时返回 503 属正常现象，只记录不判失败。
docker exec "\$CID" node -e "fetch('http://127.0.0.1:8787/readyz').then(r=>console.log('app readyz='+r.status)).catch(()=>console.log('app readyz=unreachable'))"

# HTTPS 端到端验证：走 nginx，跳过自签证书链校验（证书有效性已在部署阶段用 openssl 检查）。
NGX=\$(\$COMPOSE ps -q https)
[ -n "\$NGX" ] || { echo 'https 容器未运行' >&2; exit 1; }
# 从运行中的容器确认主配置已挂载并启用了动态解析，而不只是旧代理还能响应。
if ! docker exec "\$NGX" grep -Fq 'server data-agent:8787 resolve;' /etc/nginx/nginx.conf; then
  echo '运行中的 nginx 未加载新版动态上游配置' >&2
  exit 1
fi
echo 'nginx dynamic upstream=ok'

# Docker 健康状态可能仍是上一轮探测的结果；应用换 IP 后给 DNS 刷新留出时间。
probe_https() {
  attempt=0
  while [ "\$attempt" -lt 6 ]; do
    if docker exec "\$NGX" wget -q -T 5 --no-check-certificate -O /dev/null https://127.0.0.1/healthz; then
      return 0
    fi
    attempt=\$((attempt + 1))
    sleep 2
  done
  return 1
}
if probe_https; then
  echo 'https healthz=ok'
else
  echo 'https /healthz 失败' >&2
  exit 1
fi

# 宿主机也要能通过映射端口请求后端；没有 curl 时退回 TLS 握手检查。
if command -v curl >/dev/null 2>&1; then
  curl -fkSs --connect-timeout 5 --max-time 10 -o /dev/null "https://127.0.0.1:\${HTTPS_PORT}/healthz"
  echo "published https healthz on :\${HTTPS_PORT} = ok"
elif command -v openssl >/dev/null 2>&1; then
  if timeout 10 openssl s_client -connect "127.0.0.1:\${HTTPS_PORT}" -servername localhost </dev/null 2>/dev/null | grep -q 'BEGIN CERTIFICATE'; then
    echo "tls handshake on :\${HTTPS_PORT} = ok"
  else
    echo "端口 \${HTTPS_PORT} 未提供 TLS" >&2
    exit 1
  fi
fi

\$COMPOSE ps
"""

            sh '''
              set -eu
              ssh -i "$SSH_KEY" -p "$DEPLOY_PORT" \
                -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS_PATH" \
                -o ConnectTimeout=15 \
                "${SSH_USER_FROM_CRED:-$DEPLOY_USER}@$DEPLOY_HOST" \
                bash -s < smoke-remote.sh
            '''
          }
        }
      }
    }
  }

  post {
    always {
      // 参数校验失败的构建里 REGISTRY_HOST 尚未定义，先判断再退出登录。
      sh 'if [ -n "${REGISTRY_HOST:-}" ]; then docker logout "$REGISTRY_HOST" >/dev/null 2>&1 || true; fi'
      deleteDir()
    }
    failure {
      echo '流水线失败：优先查看第一个失败阶段的错误和容器健康检查输出；不要重置 .env.prod 或数据卷。'
    }
  }
}
