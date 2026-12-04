#!/bin/sh
# 启动前把 SQLite 切到 WAL。
#
# 为什么不在 store.init() 里做：lume 的 SQL 护栏拒绝 PRAGMA —— sql_write 只放
# INSERT/UPDATE/DELETE/CREATE，sql_query 只放 SELECT，PRAGMA 两条路都过不去。
# journal_mode 是数据库文件头里的持久属性，所以由本脚本在 lume 打开库之前用
# sqlite3 CLI 设一次即可，之后所有连接都沿用；重启时重复设置是无害的 no-op。
#
# 失败不阻塞启动：退回默认的 rollback journal，功能不受影响（write 有 5s
# busy_timeout 兜底）。
set -e

DATA_DIR="${LUME_DATA:-/app/.data}"
mkdir -p "$DATA_DIR"
DB="$DATA_DIR/store.db"

if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$DB" 'PRAGMA journal_mode=WAL;' >/dev/null 2>&1 \
    || echo "entrypoint: 无法把 $DB 切到 WAL，继续用默认 journal 模式" >&2
fi

exec "$@"
