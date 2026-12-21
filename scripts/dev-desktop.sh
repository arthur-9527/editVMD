#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/desktop-env.sh"
if [[ ${1:-start} == ui ]]; then
  desktop_env
  echo '仅预览前端：http://127.0.0.1:5173（不启动后端和桌面窗口，Ctrl+C 退出）'
  exec "$BIN/vite" "$FRONT" --host 127.0.0.1 --port 5173 --strictPort
fi
mkdir -p "$STATE"
lock="$STATE/desktop.lock"
pidfile="$STATE/desktop.pid"
exec 9>"$lock"
case ${1:-start} in
  status)
    if flock -n 9; then echo '桌面开发未运行'; else echo '桌面开发运行中'; fi
    exit 0 ;;
  restart|stop)
    if ! flock -n 9; then
      read -r pid < "$pidfile" || fail '无法读取桌面 PID'
      [[ $pid =~ ^[1-9][0-9]*$ && /proc/$pid/fd/9 -ef $lock ]] || fail '无法确认进程归属'
      kill -TERM "$pid"
      flock -w 30 9 || fail '等待旧实例退出超时'
    fi
    [[ $1 == restart ]] || exit 0 ;;
  start) flock -n 9 || fail '已启动，请使用 restart' ;;
  *) fail '用法：dev-desktop.sh [start|stop|restart|status|ui]' ;;
esac
desktop_env
require curl setsid ss
executable="$FRONT/node_modules/electron/dist/electron"
[[ -x $executable ]] || fail '缺少 Linux Electron 运行时'
[[ -n ${DISPLAY:-}${WAYLAND_DISPLAY:-} ]] || fail '未检测到图形环境，请检查 WSLg'
export EDITVMD_PYTHON="$(command -v "${EDITVMD_PYTHON:-$ROOT/backend/.venv/bin/python}")"
[[ -x $EDITVMD_PYTHON ]] || fail '请配置 EDITVMD_PYTHON 或 backend/.venv'
missing=$(ldd "$executable" | awk '/not found/ {print $1}')
if [[ -n $missing ]]; then printf 'Electron 缺少系统库：\n%s\n' "$missing" >&2; fi
"$EDITVMD_PYTHON" -c 'import uvicorn, fastapi, sqlalchemy, pydantic_settings' || fail '请按 scripts/README.md 准备后端依赖；仅预览前端可用 ./scripts/dev-desktop.sh ui'
[[ -z $missing ]] || fail '请先补齐 Electron 系统库，或使用 ui 模式'
export ELECTRON_RENDERER_URL=http://127.0.0.1:5173 EDITVMD_DESKTOP_PORT=8200
for port in 5173 8200; do
  occupied=$(ss -H -ltn "sport = :$port")
  [[ -z $occupied ]] || fail "端口 $port 已被占用，请先关闭对应服务"
done
vite='' app=''
stop_group() {
  local pid=$1
  [[ -n $pid ]] || return 0
  kill -TERM -- "-$pid" 2>/dev/null || return 0
  for _ in {1..60}; do
    kill -0 -- "-$pid" 2>/dev/null || return 0
    sleep .1
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
}
cleanup() {
  trap '' INT TERM HUP
  stop_group "$app"
  stop_group "$vite"
  rm -f -- "$pidfile"
}
trap cleanup EXIT
trap 'exit 0' TERM INT HUP
echo $$ > "$pidfile"
# 直接使用项目本地工具；Vite 的 root 和 Electron 的入口都指向 frontend。
compile() { "$BIN/tsc" -p "$FRONT/tsconfig.electron.json" --noEmitOnError 9>&-; }
stamp() { stat -c '%n %y' "$FRONT"/electron/*.ts "$FRONT"/electron/*.cts "$FRONT/tsconfig.electron.json"; }
launch() {
  setsid "$executable" "$FRONT" --dev 9>&- &
  app=$!
}
last=$(stamp)
compile
setsid "$BIN/vite" "$FRONT" --host 127.0.0.1 --port 5173 --strictPort 9>&- &
vite=$!
ready() { curl --noproxy '*' -fsS --max-time 1 "$ELECTRON_RENDERER_URL/" >/dev/null 2>&1; }
for _ in {1..100}; do
  kill -0 "$vite" 2>/dev/null || fail 'Vite 已退出'
  ready && break
  sleep .2
done
ready || fail 'Vite 启动超时'
launch
echo '桌面开发：UI 保存后热更新；修改 Electron 会重启窗口。Ctrl+C 退出。'
while kill -0 "$app" 2>/dev/null; do
  kill -0 "$vite" 2>/dev/null || fail 'Vite 意外退出'
  sleep .6
  current=$(stamp)
  if [[ $current != "$last" ]]; then
    last=$current
    if compile; then
      stop_group "$app"
      launch
    else
      echo 'Electron 编译失败，保留原窗口，等待修正。' >&2
    fi
  fi
done
wait "$app"
