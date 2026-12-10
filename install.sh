#!/usr/bin/env bash
# gemini-watch 安装脚本（幂等，重复执行安全）
#
#   ./install.sh            构建脚本、复制 systemd unit、启用并重启 relay、打印脚本安装地址
#   ./install.sh --migrate  若旧 chatgpt-watch-relay.service 仍在运行，先停用它再安装新服务
#   ./install.sh --dry-run  只打印会做什么
#   ./install.sh --uninstall 停止并禁用 relay、删除 unit（用户脚本与状态数据保留）
#
# 不做的事：不改 Tampermonkey 配置、不碰 ~/.local/state/gemini-watch 里的数据。
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
UNIT_NAME=gemini-watch-relay.service
LEGACY_UNIT_NAME=chatgpt-watch-relay.service
UNIT_SRC="$SCRIPT_DIR/systemd/$UNIT_NAME"
UNIT_DST="$HOME/.config/systemd/user/$UNIT_NAME"
DRY_RUN=0
UNINSTALL=0
MIGRATE=0
NO_BUILD=0

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --migrate) MIGRATE=1 ;;
    --no-build) NO_BUILD=1 ;;
    -h | --help)
      sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "未知参数: $arg" >&2
      exit 2
      ;;
  esac
done

run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[dry-run] $*"
  else
    "$@"
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  run systemctl --user disable --now "$UNIT_NAME" || true
  run rm -f "$UNIT_DST"
  run systemctl --user daemon-reload
  echo "已卸载 relay unit（用户脚本与状态数据未动）"
  exit 0
fi

command -v node >/dev/null || {
  echo "缺少 node" >&2
  exit 1
}
[ -f "$SCRIPT_DIR/src/relay/index.mjs" ] || {
  echo "缺少 src/relay/index.mjs" >&2
  exit 1
}

if [ "$NO_BUILD" -eq 0 ] || [ ! -f "$SCRIPT_DIR/dist/gemini-watch.user.js" ]; then
  echo "正在构建 dist/gemini-watch.user.js..."
  run node "$SCRIPT_DIR/scripts/build-userscript.mjs"
fi

if systemctl --user is-active --quiet "$LEGACY_UNIT_NAME" 2>/dev/null; then
  if [ "$MIGRATE" -eq 1 ]; then
    echo "检测到旧服务 $LEGACY_UNIT_NAME 正在运行，正在停用..."
    run systemctl --user disable --now "$LEGACY_UNIT_NAME"
  else
    echo "错误：旧服务 $LEGACY_UNIT_NAME 仍在占用 127.0.0.1:8710。" >&2
    echo "请先执行: systemctl --user disable --now $LEGACY_UNIT_NAME" >&2
    echo "或直接运行: ./install.sh --migrate" >&2
    exit 1
  fi
fi

mkdir -p "$(dirname "$UNIT_DST")"
run cp "$UNIT_SRC" "$UNIT_DST"
run systemctl --user daemon-reload
run systemctl --user enable "$UNIT_NAME"
run systemctl --user restart "$UNIT_NAME"
sleep 1

if [ "$DRY_RUN" -eq 0 ]; then
  if ! systemctl --user is-active --quiet "$UNIT_NAME"; then
    echo "relay 未启动，查看: journalctl --user -u $UNIT_NAME -n 50" >&2
    exit 1
  fi
  echo "relay 已启动: $(systemctl --user show -p MainPID --value "$UNIT_NAME")"
  echo "health:      http://127.0.0.1:8710/health"
  echo "用户脚本安装/更新（在浏览器打开，Tampermonkey 会拦截安装）:"
  echo "  http://127.0.0.1:8710/gemini-watch.user.js"
fi
