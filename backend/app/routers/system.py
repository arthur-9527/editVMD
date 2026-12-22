"""系统配置接口。只接收五项配置，不把提交的密钥放进错误响应。"""

import os
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from .. import system_config
from ..ai import model_check
from ..config import settings


def check_origin(request: Request) -> None:
    # 全局开发 CORS 允许所有来源；配置接口单独限制浏览器来源。
    origin = request.headers.get("origin")
    if not origin or origin == str(request.base_url).rstrip("/"):
        return
    if origin in {"http://localhost:5173", "http://127.0.0.1:5173"}:
        return
    if (
        origin in {"null", "file://"}
        and os.getenv("EDITVMD_DESKTOP") == "1"
        and "Electron/" in request.headers.get("user-agent", "")
    ):
        return
    raise HTTPException(403, "请从编辑器打开系统配置")


router = APIRouter(prefix="/api/system", tags=["system"], dependencies=[Depends(check_origin)])


@router.get("/config")
def get_system_config() -> dict[str, Any]:
    return system_config.public_snapshot(settings)


@router.put("/config")
async def put_system_config(request: Request) -> dict[str, Any]:
    # 手动解析，避免 FastAPI 默认 422 响应回显原始输入。
    try:
        body = await request.json()
    except ValueError:
        raise HTTPException(400, "需要有效的 JSON 对象") from None
    try:
        snapshot, ai_changed = await run_in_threadpool(system_config.apply_updates_ex, settings, body)
    except system_config.SystemConfigError as exc:
        raise HTTPException(400, str(exc)) from None
    except (OSError, UnicodeError):
        raise HTTPException(500, "保存配置失败，请检查存储目录权限") from None
    if ai_changed:
        # AI 连接项确实变化：后台自动做一次视觉自检（网络请求不占配置锁）。
        model_check.start_check(settings)
    return snapshot


@router.post("/config/check")
async def post_check_system_config() -> dict[str, Any]:
    """手动重测**已保存**的配置；不接受请求体，沿用路由级来源校验。"""
    try:
        return await run_in_threadpool(model_check.perform_check, settings)
    except (OSError, UnicodeError):
        raise HTTPException(500, "自检结果保存失败，请检查存储目录权限") from None
