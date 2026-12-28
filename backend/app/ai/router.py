"""SSE /api/ai/stream + REST /api/ai/*。

★ 为什么不再用 WebSocket
------------------------
单机部署下 WS 的唯一优势是「服务端主动推 + 客户端发命令」共存于一条长连接。
但代价很实在：`curl` 调试不了、proxy 要显式放行 Upgrade、连接半开时
前端拿不到可靠错误。SSE（`text/event-stream`）只保留「服务端推」这半边，
另一半用普通 HTTP 命令端点替代，语义完全等价且可 `curl -N` 直接观察。

协议（事件名与旧 WS 版**逐一对应**，前端 handler 无需改名）
------------------------------------------------------------
    服务端 -> 前端（SSE，data 是 {"type": ..., "data": {...}}）:
        system:status / session:status / session:created / session:list
        session:messages / session:switch / session:delete
        message:start|text|thinking|tool_use|tool_result|complete
        message:task_started|task_progress|task_notification
        tool:call / system:error

    前端 -> 后端（REST）:
        POST   /api/ai/messages               message:send
        POST   /api/ai/messages/cancel        message:cancel
        POST   /api/ai/tool-result            tool:result（反向 RPC 应答）
        POST   /api/ai/tasks/{task_id}/stop   task:stop
        POST   /api/ai/sessions               session:new
        GET    /api/ai/sessions               session:list
        GET    /api/ai/sessions/{id}/messages session:switch / session:messages
        PATCH  /api/ai/sessions/{id}          session:rename
        DELETE /api/ai/sessions/{id}          session:delete

★ 为什么前端还需要 client_id
    反向 RPC（`tool:call`）必须只发给**订阅了该会话**的标签页，否则别的
    标签页会去执行不属于它的工具调用。所以 SSE 连接用 client_id 标识，
    浏览器发 `session:switch` / `message:send` 时登记订阅关系。
    这与旧版 `_session_clients: dict[session_id, set[WebSocket]]` 完全同构。
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, AsyncIterator

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse

from ..config import settings
from . import model_check
from . import options as opt
from . import store
from .manager import AISessionManager

log = logging.getLogger("editvmd.ai.router")

router = APIRouter(prefix="/api/ai", tags=["ai"])

# 心跳间隔（秒）。★ 必须有：SSE 半开连接不会主动报错，靠注释行探活。
HEARTBEAT_SECONDS = 15.0


class AIChannelHub:
    """client_id → 消息队列 的扇出中心（替代旧的 set[WebSocket]）。

    ★ 队列满即丢弃该 client（背压保护）：慢客户端不该拖死整个进程。
      丢弃后 SSE 生成器仍会继续尝试，客户端重连即可（EventSource 自动重连）。
    """

    MAX_QUEUE = 512

    def __init__(self) -> None:
        self._queues: dict[str, asyncio.Queue[str]] = {}
        # session_id -> 订阅了该会话的 client_id 集合
        self._session_clients: dict[str, set[str]] = {}
        self._lock = asyncio.Lock()

    # ------------------------------------------------------------ 连接管理

    async def register(self, client_id: str) -> asyncio.Queue[str]:
        """登记一条 SSE 连接，返回它的消息队列（重复 id 会替换旧队列）。"""
        queue: asyncio.Queue[str] = asyncio.Queue(maxsize=self.MAX_QUEUE)
        async with self._lock:
            self._queues[client_id] = queue
        return queue

    async def unregister(self, client_id: str) -> None:
        async with self._lock:
            self._queues.pop(client_id, None)
            for subs in self._session_clients.values():
                subs.discard(client_id)
            for sid in [s for s, subs in self._session_clients.items() if not subs]:
                self._session_clients.pop(sid, None)

    async def subscribe(self, client_id: str, session_id: str | None) -> None:
        """登记「该 client 正在看这个会话」，决定 tool:call 的投递范围。"""
        if not client_id or not session_id:
            return
        async with self._lock:
            self._session_clients.setdefault(session_id, set()).add(client_id)

    def count(self) -> int:
        return len(self._queues)

    # ------------------------------------------------------------ 投递

    def _enqueue(self, client_id: str, payload: str) -> None:
        """同步入队（调用方已持有 self._lock 或接受弱一致）。"""
        queue = self._queues.get(client_id)
        if queue is None:
            return
        try:
            queue.put_nowait(payload)
        except asyncio.QueueFull:
            log.warning("[ai.sse] 客户端队列已满，丢弃消息: %s", client_id)

    async def send_to(self, client_id: str, msg_type: str, data: dict[str, Any]) -> None:
        """只发给指定 client（握手 / 定向回执用）。

        ★ 必须用 `_sse_frame` 生成帧（带 `data: ` 前缀 + 结尾空行）。
          裸 JSON 入队时 EventSource 会把它当成「未知字段行」静默丢弃 ——
          这正是「发送后不实时显示、刷新才看到」的根因。
        """
        payload = _sse_frame(msg_type, data)
        async with self._lock:
            self._enqueue(client_id, payload)

    async def __call__(self, msg_type: str, data: dict[str, Any]) -> None:
        """session.py / manager.py 注入的 BroadcastFn。

        ★ `tool:call` 只发给本轮消息的发起页，避免多个标签页重复入库。
        ★ 同样必须套 `_sse_frame`：否则 message:*/tool:call 全被浏览器丢弃。
        """
        payload = _sse_frame(msg_type, data)
        async with self._lock:

            if msg_type == "tool:call":
                owner = data.get('client_id')
                if not owner or owner not in self._queues:
                    raise RuntimeError('发起请求的编辑器已断开，请重新连接。')
                targets = {owner}
            else:
                targets = set(self._queues)
            for client_id in targets:
                self._enqueue(client_id, payload)


# ---------------------------------------------------------------- 运行期单例

_hub = AIChannelHub()
_manager: AISessionManager | None = None

# 兼容旧引用名（别的模块 / 测试里可能 import 过）
_broadcaster = _hub


def get_manager() -> AISessionManager:
    global _manager
    if _manager is None:
        _manager = AISessionManager(_hub)
    return _manager


async def shutdown_manager() -> None:
    global _manager
    if _manager is not None:
        await _manager.shutdown()
        _manager = None


# ---------------------------------------------------------------- 模型自检推送

# 记录最近一条 SSE 所在的事件循环，供后台自检线程把状态变化调度回循环内广播。
_stream_loop: asyncio.AbstractEventLoop | None = None


def _publish_model_check(check: dict[str, Any]) -> None:
    """自检状态变化时经 SSE 推给所有在线客户端（无循环连接时静默跳过）。"""
    loop = _stream_loop
    if loop is None or loop.is_closed():
        return
    try:
        asyncio.run_coroutine_threadsafe(_hub("system:model_check", {"model_check": check}), loop)
    except RuntimeError:
        pass


model_check.set_notifier(_publish_model_check)


def _db_diagnostics() -> dict[str, Any]:
    """镜像库诊断信息：schema 版本 + 最近一次写/读失败。

    ★ 为什么要暴露：store 里的异常只记日志会让前端以为「没有历史」，
      而不是「数据库结构不对」。把原因透出去，侧边栏能直接提示。
    """
    info: dict[str, Any] = {}
    try:
        from ..migrations import schema_info

        info.update(schema_info())
    except Exception as exc:  # noqa: BLE001
        info["schema_version"] = None
        info["schema_error"] = str(exc)
    info["db_error"] = store.last_error
    return info


def availability() -> dict[str, Any]:
    """统一的可用性判断（REST 与 SSE 共用）。"""
    diag = _db_diagnostics()
    # 模型视觉自检状态（公开视图，不含指纹 / 密钥 / 上游内容）。
    check = model_check.state(settings)

    if not settings.ai_enabled:
        return {"enabled": False, "available": False, "error": "AI 已在配置中禁用",
                "model_check": check, **diag}
    if not opt.sdk_available():
        return {
            "enabled": True,
            "available": False,
            "error": "未安装 claude-agent-sdk，请执行 scripts/setup-ai.sh",
            "model_check": check,
            **diag,
        }
    if error := opt.configuration_error():
        return {"enabled": True, "available": False, "error": error,
                "model_check": check, **diag}
    return {
        "enabled": True,
        "available": True,
        "error": None,
        "model": settings.ai_model,
        "base_url": settings.ai_base_url,
        "workdir": str(settings.ai_workdir),
        "permission_mode": settings.ai_permission_mode,
        "max_turns": settings.ai_max_turns,
        "model_check": check,
        **diag,
    }


def _sse_frame(msg_type: str, data: dict[str, Any]) -> str:
    """SSE 帧：`data:` 里放与旧 WS 版逐字相同的 {"type", "data"} 结构。

    ★ 不用 `event:` 命名事件：前端按 `type` 分发（`on/off`），
      用 onmessage 统一收，与旧 WS handler 一一对应，改造面最小。
    """
    body = json.dumps({"type": msg_type, "data": data}, ensure_ascii=False, default=str)
    return f"data: {body}\n\n"


# ---------------------------------------------------------------- REST：状态 / 会话

@router.get("/status")
def ai_status() -> dict[str, Any]:
    """前端启动探测：AI 是否可用、模型名、工作目录。"""
    info = availability()
    manager = get_manager()
    info["active_sessions"] = len(manager.active_snapshot())
    info["clients"] = _hub.count()
    return info


@router.get("/sessions")
def ai_sessions(limit: int = 50, offset: int = 0) -> dict[str, Any]:
    return {"sessions": get_manager().list(limit=limit, offset=offset)}


@router.post("/sessions")
async def ai_new_session(client_id: str | None = None) -> dict[str, Any]:
    """`session:new`：新建一个空会话，并把结果定向推给发起方。"""
    manager = get_manager()
    sess = await manager.new_session()
    data = {"session_id": sess.session_id, "success": True}
    if client_id:
        await _hub.send_to(client_id, "session:created", data)
    else:
        await _hub("session:created", data)
    return data


@router.get("/sessions/{session_id}/messages")
async def ai_messages(
    session_id: str,
    limit: int = 200,
    offset: int = 0,
    client_id: str | None = None,
) -> dict[str, Any]:
    """`session:switch` / `session:messages`：取历史消息。

    ★ 带 client_id 时同时登记订阅关系（之后本会话的工具调用会投给它），
      并回推一条 session:status 让「停止」按钮状态与后端对齐。
    """
    manager = get_manager()
    if client_id:
        await _hub.subscribe(client_id, session_id)
    msgs = manager.messages(session_id, limit=limit, offset=offset)
    runtime = manager.runtime_state(session_id) or {"is_streaming": False}
    return {
        **msgs,
        "is_streaming": bool(runtime.get("is_streaming", False)),
        "tool_progress": runtime.get("tool_progress"),
    }


@router.patch("/sessions/{session_id}")
def ai_rename(session_id: str, body: dict[str, Any]) -> dict[str, Any]:
    ok = get_manager().rename(session_id, str(body.get("title", "")))
    return {"success": ok, "session_id": session_id}


@router.delete("/sessions/{session_id}")
async def ai_delete(session_id: str) -> dict[str, Any]:
    ok = await get_manager().delete(session_id)
    # 删除后广播最新列表（与旧 WS 版一致：不处理就得刷新页面才看得到）
    await _hub("session:delete", {"session_id": session_id, "success": ok, "sessions": get_manager().list(limit=50)})
    return {"success": ok, "session_id": session_id}


# ---------------------------------------------------------------- REST：消息

@router.post("/messages")
async def ai_send_message(body: dict[str, Any]) -> dict[str, Any]:
    """`message:send`：发送一轮对话（流式内容经 SSE 推给订阅者）。"""
    info = availability()
    if not info["available"]:
        raise HTTPException(503, str(info["error"]))

    prompt = str(body.get("prompt", "")).strip()
    if not prompt:
        raise HTTPException(400, "prompt 不能为空")

    client_id = str(body.get("client_id") or "")
    session_id = body.get("session_id") or None
    editor_context = str(body.get("editor_context", "") or "")

    manager = get_manager()
    try:
        used_sid = await manager.send(prompt, editor_context, session_id, client_id=client_id)
    except Exception as exc:  # noqa: BLE001 - 含「上一轮未结束」的串行拒绝
        log.exception("[ai.http] 发送失败: %s", exc)
        # 把运行态回给前端，避免按钮卡在「执行中」
        runtime = manager.runtime_state(session_id) or {
            "session_id": session_id or "",
            "is_streaming": False,
            "active_tasks": [],
        }
        if client_id:
            await _hub.send_to(client_id, "session:status", runtime)
        raise HTTPException(409, f"发送失败：{exc}") from exc

    # 登记订阅：之后该会话的 tool:call 只会投给这些 client
    await _hub.subscribe(client_id, used_sid)

    # 新会话：把真实 session_id 回给前端，避免「每条消息新建一个会话」
    if session_id is None and client_id:
        await _hub.send_to(client_id, "session:switch", {"session_id": used_sid})
        # 首个工具可能在浏览器收到新会话 ID 前就已开始。
        runtime = manager.runtime_state(used_sid)
        if runtime:
            await _hub.send_to(client_id, "session:status", runtime)
        await _hub.send_to(
            client_id, "session:list", {"sessions": manager.list(limit=50)}
        )

    return {"session_id": used_sid, "ok": True}


@router.post("/messages/cancel")
async def ai_cancel_message(body: dict[str, Any] | None = None) -> dict[str, Any]:
    """`message:cancel`：停止当前流式输出。"""
    sid = (body or {}).get("session_id") or None
    manager = get_manager()
    stopped = await manager.interrupt(sid)
    # ★ 校准：无论是否真的在跑，都把运行态推回去（避免「停止」点不动）
    await manager.resync_status(sid)
    return {"ok": True, "session_id": stopped}


@router.post("/tool-result")
def ai_tool_result(body: dict[str, Any]) -> dict[str, Any]:
    """`tool:result`：浏览器执行完编辑器工具后的回执（反向 RPC 的应答）。

    ★ 按 request_id 在全量会话里找（request_id 全局唯一，不必猜是哪个会话）。
      这会唤醒 `ToolBridge` 里 `await` 的 asyncio.Future。
    """
    request_id = str(body.get("request_id", ""))
    if not request_id:
        raise HTTPException(400, "request_id 不能为空")
    ok = bool(body.get("ok", False))
    resolved = get_manager().resolve_tool_result(
        request_id, ok, body.get("data"), body.get("error")
    )
    if not resolved:
        log.debug("[ai.http] tool:result 无匹配请求: %s", request_id)
    return {"ok": resolved}


@router.post("/tasks/{task_id}/stop")
async def ai_stop_task(task_id: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    """`task:stop`：停止单个后台任务（监管兜底）。"""
    sid = (body or {}).get("session_id") or None
    manager = get_manager()
    ok = await manager.stop_task(task_id, sid)
    await _hub(
        "session:status",
        manager.runtime_state(sid)
        or {
            "session_id": sid or "",
            "is_streaming": False,
            "active_tasks": [],
            "task_stopped": ok,
        },
    )
    return {"ok": ok, "task_id": task_id}


# ---------------------------------------------------------------- 标准骨骼 / 映射

@router.get("/standard-skeleton")
def ai_standard_skeleton() -> dict[str, Any]:
    """标准骨架（youla 抽取，机器可读版）。前端启动时拉一次备用。"""
    from .tools import standard_skeleton as std

    data = std.load()
    return {"ok": True, "source": std.source_text(), "key_bones": std.key_bones(), "data": data}


@router.post("/bone-map")
async def ai_bone_map(body: dict[str, Any]) -> dict[str, Any]:
    """把非标准模型骨骼映射到标准骨骼（一次 LLM，带缓存；失败退化为启发式）。

    body: {model_name?: str, bones: [{name,nameEn?,parent?,pos?,ik?}], pmx_sha256?, asset_id?}
    返回: {ok, human, reason, mapping, unmapped, invalid, source}
    """
    from . import bone_map

    model_name = str(body.get("model_name") or "")
    raw_bones = body.get("bones")
    bones = [b for b in raw_bones if isinstance(b, dict)] if isinstance(raw_bones, list) else []
    pmx_sha256 = body.get("pmx_sha256")
    asset_id = body.get("asset_id")
    try:
        result = await bone_map.map_bones(
            model_name,
            bones,
            pmx_sha256=str(pmx_sha256) if pmx_sha256 else None,
            asset_id=str(asset_id) if asset_id else None,
        )
    except Exception as exc:  # noqa: BLE001 - 映射失败不该 500 掉载入链路
        log.warning("[ai] bone-map 失败：%s", exc)
        return {
            "ok": False,
            "human": True,
            "reason": f"骨骼映射失败：{exc}",
            "mapping": {},
            "unmapped": [],
            "invalid": [],
            "source": "error",
        }

    return result


@router.post("/model-dimensions")
async def ai_model_dimensions(body: dict[str, Any]) -> dict[str, Any]:
    """前端换模型后预热当前模型的尺寸缓存（values_for_model，与每轮注入同键）。

    body: {assetId: str | None, boneMap?: dict}
    ★ assetId 为 null（显式空模型）时只返回、不预热，也绝不回退工作区 ——
      只有「无 model 条目」的老客户端才回退（见 dimensions.model_context）。
    实际计算是同步文件 IO，经 asyncio.to_thread 放线程里；命中缓存则立即返回。
    """
    from . import dimensions

    asset_id = body.get("assetId")
    if not isinstance(asset_id, str) or not asset_id:
        return {"ok": True, "warmed": False}
    mapping = body.get("boneMap")
    values = await asyncio.to_thread(dimensions.values_for_model, asset_id, mapping)
    return {"ok": True, "warmed": values is not None}


# ---------------------------------------------------------------- SSE 流

@router.get("/stream")
async def ai_stream(client_id: str) -> StreamingResponse:
    """服务端推送通道（替代旧 /api/ai/ws）。

    用法：`new EventSource('/api/ai/stream?client_id=xxx')`
    心跳：每 15s 一行 `: ping` 注释（客户端忽略，proxy 视为活跃）。
    """
    if not client_id:
        raise HTTPException(400, "client_id 不能为空")

    # 记录事件循环：模型自检后台线程完成后经它把状态推给客户端。
    global _stream_loop
    _stream_loop = asyncio.get_running_loop()

    manager = get_manager()

    async def event_source() -> AsyncIterator[str]:
        queue = await _hub.register(client_id)
        try:
            # 握手：先告诉前端能不能用 + 初始会话列表
            info = availability()
            yield _sse_frame(
                "system:status",
                {
                    **info,
                    "active_sessions": manager.active_snapshot(),
                    "sessions": manager.list(limit=50),
                },
            )

            while True:
                try:
                    payload = await asyncio.wait_for(
                        queue.get(), timeout=HEARTBEAT_SECONDS
                    )
                except asyncio.TimeoutError:
                    # 注释行：合法 SSE，客户端忽略；作用是让中间层看到流量
                    yield ": ping\n\n"
                    continue
                yield payload
        finally:
            await _hub.unregister(client_id)

    return StreamingResponse(
        event_source(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            # 关掉 nginx 缓冲（若将来挂反代）；对 uvicorn 直连无副作用
            "X-Accel-Buffering": "no",
        },
    )


__all__ = ["router", "get_manager", "shutdown_manager", "availability"]
