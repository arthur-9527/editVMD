#!/usr/bin/env bash
# Linux / WSL：源码前后端 + Docker PostgreSQL、text2motion、motioncap
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE="$ROOT/.run"
COMPOSE="$ROOT/docker-compose.yml"
[[ -f "$COMPOSE" ]] || { echo "[dev] 找不到 $COMPOSE" >&2; exit 1; }
export COMPOSE_REMOVE_ORPHANS=0 COMPOSE_IGNORE_ORPHANS=1
mkdir -p "$STATE" || exit 1
exec 9>"$STATE/dev.lock"
info() { echo "[dev] $*"; }
err() { echo "[dev] $*" >&2; }

# 兼容已有 editvmd_pgdata；推理服务另用项目名，以免替换部署版容器。
db() { docker compose -p editvmd -f "$COMPOSE" "$@"; }
inference() { docker compose -p editvmd-dev -f "$COMPOSE" --profile dev "$@"; }
start_db() {
  info '启动 PostgreSQL :55432'
  db up -d --wait --wait-timeout 60 db
}
stop_containers() {
  local failed=0
  info '停止 text2motion、motioncap 和 PostgreSQL，保留数据卷…'
  inference stop text2motion motioncap || failed=1
  db stop db || failed=1
  return "$failed"
}

# 不能只看 HTTP 响应：其他项目也可能在同一端口提供相同的健康接口。
check_port() {
  local service="$1" port="$2"
  if [[ "$(inference port "$service" "$port" 2>/dev/null)" != "127.0.0.1:$port" ]]; then
    err "$service 未发布 127.0.0.1:$port，请检查开发容器的网络和端口映射。"
    return 1
  fi
}
http_ok() { curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$1$2" >/dev/null; }
wait_http() {
  local name="$1" port="$2" path="$3" pid="${4:-}" deadline=$((SECONDS + 30))
  while (( SECONDS < deadline )); do
    if [[ -n "$pid" ]] && ! kill -0 "$pid" 2>/dev/null; then
      err "$name 进程已退出，请检查日志。"; return 1
    fi
    if http_ok "$port" "$path" 2>/dev/null; then info "$name :$port 就绪"; return 0; fi
    sleep .3
  done
  # 最后一次保留 curl 错误，区分拒绝连接、超时和 HTTP 错误。
  if http_ok "$port" "$path"; then info "$name :$port 就绪"; return 0; fi
  err "$name 宿主机健康检查超时：http://127.0.0.1:$port$path"; return 1
}

# setsid 创建独立进程组，仅清理本次启动的服务和 reload 子进程。
back='' front=''
stop_group() {
  local pid="$1"
  [[ -n "$pid" ]] || return 0
  kill -TERM -- "-$pid" 2>/dev/null || return 0
  for _ in {1..100}; do
    kill -0 -- "-$pid" 2>/dev/null || return 0
    sleep .1
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
}
cleanup() {
  trap - EXIT
  trap '' INT TERM HUP
  info '停止本地前后端…'
  stop_group "$front"
  stop_group "$back"
  rm -f "$STATE/dev.pid"
  stop_containers || exit 1
}

cmd_stop() {
  # 由持锁的前台脚本执行清理；等它释放锁后才允许 restart。
  if ! flock -n 9; then
    local pid=''
    [[ -f "$STATE/dev.pid" ]] && read -r pid < "$STATE/dev.pid"
    if [[ "$pid" =~ ^[1-9][0-9]*$ && /proc/$pid/fd/9 -ef "$STATE/dev.lock" ]]; then
      kill -TERM "$pid" || return 1
    fi
    flock -w 60 9 || { err '等待旧实例退出超时'; return 1; }
    # 前台清理失败时重试，避免留下运行中的容器。
    if [[ -z "$(inference ps -q text2motion motioncap)" && -z "$(db ps -q db)" ]]; then return 0; fi
  fi
  stop_containers
}

cmd_start() {
  flock -n 9 || { err '已有开发实例，使用 ./scripts/dev.sh restart 重启'; return 1; }
  local py="$ROOT/backend/.venv/bin/python" tool port model
  [[ -x "$py" ]] || py=python3
  for tool in "$py" pnpm docker setsid curl ss; do
    command -v "$tool" >/dev/null || { err "缺少 $tool"; return 1; }
  done
  for port in 8200 5173; do
    if [[ -n "$(ss -H -ltn "sport = :$port")" ]]; then
      err "端口 $port 已被占用，请先停止对应服务。"; return 1
    fi
  done
  if [[ -z "${DEV_ASSETS:-}" ]]; then
    DEV_ASSETS="$ROOT/test"
    [[ -d "$DEV_ASSETS/mocap_models" ]] || DEV_ASSETS="$ROOT"
  fi
  export DEV_ASSETS="$(realpath -m -- "$DEV_ASSETS")"
  for model in body_models mano_v1_2 hamer; do
    [[ -d "$DEV_ASSETS/mocap_models/$model" ]] || { err "缺少 $DEV_ASSETS/mocap_models/$model"; return 1; }
  done
  [[ -f "$DEV_ASSETS/tools/lowvram/sitecustomize.py" ]] || { err "缺少 $DEV_ASSETS/tools/lowvram/sitecustomize.py"; return 1; }
  cd "$ROOT/backend" || return 1
  DEV_STORAGE="$("$py" -c 'import fastapi, uvicorn; from app.config import settings; print(settings.storage_root.resolve())')" || return 1
  export DEV_STORAGE
  export EDITVMD_GEN_URL=http://127.0.0.1:8100 EDITVMD_MOCAP_URL=http://127.0.0.1:8300
  export EDITVMD_MOCAP_MODE=offline EDITVMD_MOCAP_PMX_PATH_MAP="$DEV_STORAGE=/shared/editvmd-storage"
  inference config -q || return 1
  if [[ ! -x "$ROOT/frontend/node_modules/.bin/vite" ]]; then
    pnpm --dir "$ROOT/frontend" install || return 1
  fi

  trap cleanup EXIT
  trap 'exit 0' INT TERM HUP
  echo "$$" > "$STATE/dev.pid"
  start_db || return 1
  info '启动 text2motion 和 motioncap，等待容器健康检查（最多 360 秒）…'
  if ! inference up -d --wait --wait-timeout 360 text2motion motioncap; then
    err '推理服务未就绪，请检查镜像、端口、GPU 和模型挂载。'
    inference ps -a text2motion motioncap
    return 1
  fi
  info '检查开发容器的端口映射和宿主机 HTTP 访问…'
  check_port text2motion 8100 || return 1
  check_port motioncap 8300 || return 1
  wait_http text2motion 8100 /api/health || return 1
  wait_http motioncap 8300 /api/health || return 1

  # 给 Uvicorn 留出取消长期 SSE 连接、执行应用清理的时间。
  setsid "$py" -m uvicorn app.main:app --host 0.0.0.0 --port 8200 --reload \
    --timeout-graceful-shutdown 3 9>&- &
  back=$!
  wait_http 后端 8200 /api/health "$back" || return 1
  cd "$ROOT/frontend" || return 1
  setsid ./node_modules/.bin/vite --strictPort --port 5173 --host 0.0.0.0 9>&- &
  front=$!
  wait_http 前端 5173 / "$front" || return 1
  info '前端 http://localhost:5173  文档 http://localhost:8200/docs  动捕 offline'
  info '停止：Ctrl+C 或 ./scripts/dev.sh stop'
  wait -n "$back" "$front" || true
  err '前端或后端意外退出。'
  return 1
}

case "${1:-start}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  restart) cmd_stop && cmd_start ;;
  status)
    db ps -a db
    inference ps -a text2motion motioncap
    for port in 8100 8300 8200 5173; do
      path=/api/health; [[ "$port" == 5173 ]] && path=/
      case "$port" in
        8100) check_port text2motion "$port" || continue ;;
        8300) check_port motioncap "$port" || continue ;;
      esac
      if http_ok "$port" "$path" 2>/dev/null; then info ":$port 就绪"; else info ":$port 不可达"; fi
    done ;;
  db-up) start_db ;;
  db-down) db stop db ;;
  db-reset)
    info '删除开发数据库容器和数据卷（不删除推理数据）'
    db rm -sf db && docker volume rm editvmd_pgdata ;;
  *) err '用法: ./scripts/dev.sh [start|stop|restart|status|db-up|db-down|db-reset（删除数据库）]'; exit 1 ;;
esac
