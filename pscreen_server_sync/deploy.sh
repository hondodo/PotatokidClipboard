#!/usr/bin/env bash
# 把 pscreen_server_sync 从源码目录部署到运行目录，并重启 pm2 进程。
# 只覆盖代码与前端资源，不动 config.json / state.json。
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DST="${SYNC_DEPLOY_DIR:-$HOME/services/tool_sync}"
PM2="$HOME/.npm-global/bin/pm2"

if [ "$SRC" = "$DST" ]; then
  echo "当前就在部署目录，禁止从部署目录部署；请从源码目录执行。" >&2
  exit 1
fi

mkdir -p "$DST"
cp -f "$SRC/server.js" "$SRC/sync.js" "$SRC/package.json" "$SRC/deploy.sh" "$DST/"
rm -rf "$DST/public"
cp -r "$SRC/public" "$DST/public"
chmod +x "$DST/deploy.sh"
echo "已复制到 $DST"

if "$PM2" describe pscreen-sync >/dev/null 2>&1; then
  "$PM2" restart pscreen-sync --update-env >/dev/null
  echo "已重启 pscreen-sync"
else
  "$PM2" start "$DST/server.js" --name pscreen-sync --cwd "$DST" --time >/dev/null
  echo "已启动 pscreen-sync"
fi
