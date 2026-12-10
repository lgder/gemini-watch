#!/usr/bin/env bash
# gemini-watch 安装脚本（兼容入口，实际逻辑已统一到 scripts/install.mjs）
#
#   ./install.sh            构建脚本、安装并启动本机后台服务（Linux systemd / macOS launchd）
#   ./install.sh --migrate  （Linux）若旧 chatgpt-watch-relay.service 仍在运行或启用，先停用再安装
#   ./install.sh --dry-run  只打印会做什么
#   ./install.sh --uninstall 停止并卸载后台服务（用户脚本与状态数据保留）
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

command -v node >/dev/null || {
  echo "缺少 node（需要 Node.js 18+）" >&2
  exit 1
}

exec node "$SCRIPT_DIR/scripts/install.mjs" "$@"
