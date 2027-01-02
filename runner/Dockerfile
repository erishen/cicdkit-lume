# syntax=docker/dockerfile:1
# cicdkit runner —— 只按 argv 执行并流式写日志的内网执行器
#
# 它没有业务逻辑：不拼命令行、不判断发布策略、不碰 HTTP 之外的控制面状态。
# 所有「发什么」都由控制面（lume DSL）决定，这里只负责「跑」。
#
# 关键约束（照抄 main.go 的设计）：
#   * 只监听内网，不映射到宿主机公网端口；对外只暴露 X-Runner-Token。
#   * argv[0] 走白名单（默认 docker,kubectl,ssh,helm,git,scp,sudo），不解释 shell。
#   * 日志目录必须与控制面的 LUME_DATA/logs 是同一个目录（按字节偏移增量读）。
#
# 路径陷阱：runner 用宿主 docker daemon 执行 `docker build <context>` 时，
# daemon 解析的是**宿主机**路径。若把 runner 放进容器，就必须把项目目录
# 以「相同绝对路径」挂进来（-v /workspace/project:/workspace/project），
# 否则 docker 会报 context 不存在。本地开发更推荐直接跑宿主机二进制：
#   make runner
ARG GO_IMAGE=golang:1.22-alpine
ARG RUNTIME_IMAGE=alpine:3.20

FROM ${GO_IMAGE} AS build
WORKDIR /src
# 单条 COPY + 只 COPY 必需文件：避免多 COPY 并发读同一 context（OrbStack buildkit
# 有 checksum 竞态），也让层缓存更稳。
COPY go.mod main.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags '-s -w' -o /out/runner .

FROM ${RUNTIME_IMAGE}
# docker-cli: 构建/推送；kubectl/helm: k8s 部署；openssh-client: ssh/scp 部署；
# git: 少数构建脚本会用；ca-certificates: 私有仓库 HTTPS。
# make/python3: 项目用 build.pre_steps 把自检做成硬门禁（lume-blog 的
# `make pre-publish`：隐私扫描 + llms.txt 漂移 + 线上巡检），这些脚本全是 Python。
# curl: 下面装 lume 时要下载 release 安装脚本。
RUN apk add --no-cache docker-cli docker-cli-buildx kubectl helm openssh-client git ca-certificates make python3 curl \
 && mkdir -p /logs

# lume 解释器(Linux 静态版)。
#
# 2027-01-02:项目门禁(build.pre_steps → make pre-publish)里有些单测是用
# Lume 脚本写的(如 lume-blog 的 `make heading-ids-test` → lume scripts/
# test-heading-ids.lume),而 runner 容器此前只有 make/python3、没有 lume,
# 门禁跑到那一步就报 "lume: not found"。
#
# 此前这些目标在宿主跑(用 ../lume/bin/lume),但 CI 门禁是在**这个 Linux 容器**
# 里执行的,宿主挂载进来的 ../lume/bin/lume 是 macOS Mach-O 二进制,在容器里
# 执行报 "Cannot run macOS (Mach-O) executable in Docker: Exec format error"。
# 故 runner 必须自带一份 Linux 版 lume,项目侧按平台选解释器即可
# (lume-blog/Makefile:macOS 用 ../lume/bin/lume,Linux 用 PATH 上的 lume)。
#
# 版本与 lume-blog/Dockerfile 的 LUME_RELEASE_VERSION 对齐:v0.16.1 之前没有
# url_encode 内建(应用代码在用),钉更低版本会 undefined variable 崩。
ARG LUME_RELEASE_VERSION=v0.16.5
RUN set -eux; \
    curl -sSfL --retry 3 --retry-delay 2 --retry-connrefused \
      -o /tmp/lume-install.sh \
      "https://raw.githubusercontent.com/erishen/lume/${LUME_RELEASE_VERSION}/install.sh"; \
    LUME_VERSION=${LUME_RELEASE_VERSION} LUME_STATIC=1 LUME_PREFIX=/usr/local \
      sh /tmp/lume-install.sh; \
    rm -f /tmp/lume-install.sh; \
    if [ ! -x /usr/local/bin/lume ]; then \
      echo "lume 安装失败: ${LUME_RELEASE_VERSION} 的 install.sh 未装上 /usr/local/bin/lume" >&2; \
      exit 1; \
    fi; \
    lume --version

COPY --from=build /out/runner /usr/local/bin/cicd-runner

ENV RUNNER_BIND=0.0.0.0:8899 \
    RUNNER_LOG_DIR=/logs \
    RUNNER_MAX_JOBS=4

EXPOSE 8899
# /healthz 也要求 X-Runner-Token（runner 对所有端点一视同仁），
# 所以健康检查从环境里读同一个令牌，不再额外开白名单口子。
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD sh -c 'wget -qO- --header="X-Runner-Token: $RUNNER_AUTH" "http://127.0.0.1:8899/healthz" >/dev/null' || exit 1

# 以 root 运行才能读 /var/run/docker.sock（宿主 docker 组）；容器本身不对外暴露。
CMD ["/usr/local/bin/cicd-runner"]
