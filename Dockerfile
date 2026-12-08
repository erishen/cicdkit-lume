# syntax=docker/dockerfile:1
# cicdkit-lume —— 控制面镜像（取代 cicdkit 容器）
#
# 两个阶段：
#   ui        node 里把 src/web/*.tsx 打包成 www/app.js（纯静态产物，平台无关）
#   runtime   alpine + lume 静态二进制 + 本项目 lume/docroot，一个进程就是整站
#            （静态文件 + SPA 回退 + 同源 JSON API），不需要 nginx / Node。
#            执行面不在这个镜像里：docker/kubectl/ssh 由同网络的 runner 服务跑。
#
# lume 是静态链接的 C 单二进制。以前这一步靠 FROM 一个私有 lume-bin 镜像
# (lume-bin:0.14.3)，但那镜像是本地构建的、任何 registry 都拉不到，会让
# make docker 在 FROM 阶段卡死。现在改成自包含：把 lume 二进制直接 vendor 进
# 构建上下文 vendor/lume-bin/，构建不再依赖任何 registry / 私有镜像，离线可用。
# 以 docker exec <容器> lume --version 为准（tag 从来不等于二进制版本）。

ARG NODE_IMAGE=node:24-alpine
# 构建/运行目标架构（跟随宿主，Apple Silicon = arm64）。切换产物架构时改这里，
# 并在 vendor/lume-bin/ 放对应文件（lume-linux-arm64 / lume-linux-amd64）。
ARG LUME_BIN_FILE=lume-linux-arm64
ARG RUNTIME_IMAGE=alpine:3.20

# ---------- 阶段 1：React 控制台 ----------
FROM ${NODE_IMAGE} AS ui
WORKDIR /web
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src/web ./src/web
COPY www/index.html www/app.css ./www/
RUN npm run build

# ---------- 阶段 2：运行时 ----------
FROM ${RUNTIME_IMAGE} AS runtime
# ARG 需在本阶段重新声明，否则本 stage 的 RUN 引用不到（会展开成空 → 路径变目录）。
ARG LUME_BIN_FILE=lume-linux-arm64
# 自包含：lume 二进制从 build context 的 vendor/lume-bin/ 直接进镜像，不再 FROM
# 私有 lume-bin 镜像（那镜像任何 registry 都拉不到，会让 make docker 卡在 FROM）。
# 坑：这台 docker 的 COPY 到「文件目标路径」会把二进制塞进 subdir → exec denied
# （且 ARG 未在 stage 内声明时源会退化成 vendor/lume-bin/ 整个目录）。故改用
# bind mount + shell cp（文件→文件，不建目录），再补可执行位并 chown 到 10001。
RUN --mount=type=bind,source=vendor/lume-bin,target=/mnt/lume-bin \
    set -e; \
    rm -rf /usr/local/bin/lume; \
    SRC="/mnt/lume-bin/${LUME_BIN_FILE}"; \
    [ -f "$SRC" ] || { echo "lume binary missing: $SRC" >&2; exit 1; }; \
    cp "$SRC" /usr/local/bin/lume; \
    chmod 0755 /usr/local/bin/lume; \
    chown 10001:10001 /usr/local/bin/lume; \
    [ -f /usr/local/bin/lume ] || { echo "lume not a regular file after install" >&2; exit 1; }; \
    echo "lume installed: $(stat -c '%A %U:%G %s' /usr/local/bin/lume)"

# 非 root 运行（uid 10001，与本家族其他 lume 服务一致）。
# .data 需要可写：store.db（SQLite）与 logs/ 都在这里。
#   sqlite        入口脚本用 CLI 把 store.db 切到 WAL（lume 的 SQL 护栏禁 PRAGMA）
#   ca-certificates  lume 静态二进制编的是 Debian 的 OpenSSL 默认路径
#                 (/usr/lib/ssl)，alpine 只有 /etc/ssl/certs；不显式给
#                 SSL_CERT_FILE 时所有 https 探测都会 "TLS handshake failed"。
RUN apk add --no-cache ca-certificates sqlite \
 && addgroup -S -g 10001 lume \
 && adduser -S -D -H -u 10001 -G lume lume \
 && mkdir -p /app/www /app/.data

WORKDIR /app
# 入口脚本：WAL 初始化后 exec lume。
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
# docroot（含 ui 阶段构建出的 app.js）
COPY --from=ui /web/www/ ./www/
# Lume 入口 + 业务模块（src/guard.lume 按路径 import vendor/lume-core/lib/*.lume）
COPY cicdkit_lume.lume ./
COPY src ./src
COPY vendor/lume-core ./vendor/lume-core
RUN chown -R 10001:10001 /app

# 控制面自己持有状态（SQLite + 日志），执行面是同网络的 runner。
# 端口固定 18107（宿主机侧由 compose 发布）。
# 静态 lume 的 OpenSSL 默认证书目录是 Debian 的 /usr/lib/ssl，alpine 没有；
# 显式指到 alpine 的 CA 包，否则控制面里所有 https 出站（探针、访客统计、
# https 的 LLM 网关）都报 TLS handshake failed。
ENV LUME_BIND=0.0.0.0 \
    LUME_PORT=18107 \
    LUME_DATA=/app/.data \
    RUNNER_BASE=http://runner:8899 \
    CICD_WORK_DIR=/projects \
    CICD_FS_ROOTS=/projects \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    SSL_CERT_DIR=/etc/ssl/certs

USER 10001
EXPOSE 18107

# WAL 初始化（见 entrypoint.sh），随后 exec CMD。
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

# 只看本进程是否在服务；runner 掉线由 /api/health 的 runner_ok 字段体现，不拖垮容器。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:18107/api/health >/dev/null || exit 1

CMD ["/usr/local/bin/lume", "cicdkit_lume.lume"]
