# syntax=docker/dockerfile:1
# cicdkit-lume —— 控制面镜像（取代 cicdkit 容器）
#
# 两个阶段：
#   ui        node 里把 src/web/*.tsx 打包成 www/app.js（纯静态产物，平台无关）
#   runtime   alpine + lume 静态二进制 + 本项目 lume/docroot，一个进程就是整站
#            （静态文件 + SPA 回退 + 同源 JSON API），不需要 nginx / Node。
#            执行面不在这个镜像里：docker/kubectl/ssh 由同网络的 runner 服务跑。
#
# lume 是静态链接的 C 单二进制。默认从已有的 lume 镜像里取（离线可用），
# 想换成自编版本：--build-arg LUME_BIN_IMAGE=<含 /usr/local/bin/lume 的镜像>。
# 注意 tag 不等于二进制版本：0.14.3 里实际是 lume 0.15.0（TLS 支持），
# 0.14.2 里是 0.14.0（无 TLS）。以 docker exec <容器> lume --version 为准。

ARG NODE_IMAGE=node:24-alpine
ARG LUME_BIN_IMAGE=lume-bin:0.14.3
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

# ---------- 阶段 1b：只借 lume 二进制 ----------
FROM ${LUME_BIN_IMAGE} AS lume-bin

# ---------- 阶段 2：运行时 ----------
FROM ${RUNTIME_IMAGE} AS runtime
COPY --from=lume-bin /usr/local/bin/lume /usr/local/bin/lume

# 非 root 运行（uid 10001，与本家族其他 lume 服务一致）。
# .data 需要可写：store.db（SQLite）与 logs/ 都在这里。
RUN addgroup -S -g 10001 lume \
 && adduser -S -D -H -u 10001 -G lume lume \
 && mkdir -p /app/www /app/.data

WORKDIR /app
# docroot（含 ui 阶段构建出的 app.js）
COPY --from=ui /web/www/ ./www/
# Lume 入口 + 业务模块（src/guard.lume 按路径 import vendor/lume-core/lib/*.lume）
COPY cicdkit_lume.lume ./
COPY src ./src
COPY vendor/lume-core ./vendor/lume-core
RUN chown -R 10001:10001 /app

# 控制面自己持有状态（SQLite + 日志），执行面是同网络的 runner。
# 端口固定 18107（宿主机侧由 compose 发布）。
ENV LUME_BIND=0.0.0.0 \
    LUME_PORT=18107 \
    LUME_DATA=/app/.data \
    RUNNER_BASE=http://runner:8899 \
    CICD_WORK_DIR=/projects \
    CICD_FS_ROOTS=/projects

USER 10001
EXPOSE 18107

# 只看本进程是否在服务；runner 掉线由 /api/health 的 runner_ok 字段体现，不拖垮容器。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:18107/api/health >/dev/null || exit 1

CMD ["/usr/local/bin/lume", "cicdkit_lume.lume"]
