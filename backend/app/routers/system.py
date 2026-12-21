"""系统配置接口。只接收五项配置，不把提交的密钥放进错误响应。"""

import os
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from .. import system_config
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
        return await run_in_threadpool(system_config.apply_updates, settings, body)
    except system_config.SystemConfigError as exc:
        raise HTTPException(400, str(exc)) from None
    except (OSError, UnicodeError):
        raise HTTPException(500, "保存配置失败，请检查存储目录权限") from None
