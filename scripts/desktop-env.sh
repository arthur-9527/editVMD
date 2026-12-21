#!/usr/bin/env bash
# 供桌面开发和打包脚本共用；只调整当前脚本的环境。
ROOT=$(realpath "$(dirname "${BASH_SOURCE[0]}")/..")
FRONT="$ROOT/frontend"
BIN="$FRONT/node_modules/.bin"
STATE="$ROOT/.run"
USER_DIR=$(getent passwd "$(id -u)" | cut -d: -f6)
fail() { echo "[editVMD] $*" >&2; exit 1; }
require() {
  local tool
  for tool in "$@"; do command -v "$tool" >/dev/null || fail "找不到 $tool"; done
}
node_ok() {
  node -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(process.platform==="linux" && (major>22 || major===22 && minor>=12 || major===20 && minor>=19) ? 0 : 1)' 2>/dev/null
}
desktop_env() {
  local exe
  export PATH="$USER_DIR/.bun/bin:$PATH"
  if ! node_ok; then
    while IFS= read -r exe; do
      [[ -x "$exe" ]] || continue
      export PATH="${exe%/*}:$PATH"
      node_ok && break
    done < <(printf '%s\n' "${NVM_DIR:-$USER_DIR/.nvm}"/versions/node/v*/bin/node | sort -Vr)
  fi
  node_ok || fail '需要 Linux Node.js 22.12+ 或 20.19+'
  require flock "$BIN/tsc" "$BIN/vite"
  mkdir -p "$STATE"
  echo "[editVMD] Node $(node -v) ($(command -v node))"
}
