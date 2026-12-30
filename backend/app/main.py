"""editVMD 后端入口：装配 app、启动建表、挂载路由。

结构
----
    config.py     配置（环境变量 / .env）
    db.py         SQLAlchemy 引擎 / 会话 / 建表 / 等待就绪
    models.py     ORM：模型资源 / VMD 资源 / 单份工作区 / 撤销快照
    schemas.py    API 形状
    storage.py    storage/ 落盘与路径越权校验
    vmd_meta.py   VMD 元信息轻量解析
    routers/
        assets.py      模型与 VMD 的上传 / 保存 / 列表 / 读取
        workspace.py   单份工作区 + 撤销栈的断点继续

启动时先阻塞等待 Postgres 就绪（Docker 里刚起来要几秒），再建表，
避免 `dev.sh` 在 db 未 ready 时把后端判成启动失败。
"""

from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .config import _REPO_ROOT, settings
from .db import init_db, wait_for_db
from .routers import assets, library, media, system, workspace
from .ai import router as ai_router

APP_NAME = "editVMD"
VERSION = "0.1.4"

# 模块级 logger：★ 不要在 lifespan 里写 `import logging` ——
# 那会让 `logging` 在整个函数内变成局部名，函数顶部引用它就 UnboundLocalError。
log = logging.getLogger("editvmd.main")

# ★ uvicorn 只配置自己的 logger，不配 root —— 我们的 `editvmd.*` 日志会静默。
#   这里显式配置 root（幂等；已配置过则 basicConfig 无副作用）。
#   ★ 动作 / 表情推理已移至独立服务（text2motion），本进程不再加载 onnxruntime；
#     因此这里无需再设置推理线程数相关环境变量。
if not logging.getLogger().handlers:
    logging.basicConfig(
        level=logging.INFO,
        format="%(levelname)s %(name)s: %(message)s",
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    """启动：等库 → 建表 → 确保存储目录；关闭：无需收尾。"""
    settings.ensure_dirs()
    from .media.video_capture import check_encoder
    from .ai.tools.capture_jobs import cleanup
    try:
        check_encoder()
    except Exception as exc:
        log.error('视频分段编码不可用：%s', exc)
    cleanup(settings.ai_workspace_dir)
    wait_for_db()
    init_db()

    # ★ 历史媒体目录迁移：旧版把参考视频 / 生成动作混在 storage/media/videos。
    #   这里把它们搬到 media/capture/{videos,actions}，AI 的 VMD 搬回会话目录。
    #   失败只记日志 —— 接口侧仍保留旧路径回退，不阻断启动。
    try:
        from .media_layout import migrate_legacy_layout

        stats = migrate_legacy_layout()
        log.info("[media] 目录迁移完成：%s", stats)
    except Exception as exc:  # noqa: BLE001
        log.warning("[media] 历史目录迁移失败（继续使用旧路径）：%s", exc)

    # ★ 远端推理服务探活（不加载任何模型；失败只记日志）。
    #   动作/表情生成走 text2motion，视频动捕走 motioncap（offline 模式）。
    _probe_remote_services()

    # ★ L1 后台分析 worker：启动时 reconcile 自愈（含历史补建，重试有上限），
    #   之后每 2s 串行轮询 queued 任务。失败只记日志，不阻断启动。
    try:
        from .motion_index import worker
        await worker.start()
    except Exception as exc:  # noqa: BLE001
        log.warning('[motion] worker 启动失败：%s', type(exc).__name__)

    yield
    # 关闭时停掉所有 AI 会话（子进程），避免 uvicorn --reload 留下僵尸 CLI
    try:
        await ai_router.shutdown_manager()
    except Exception:  # noqa: BLE001 - 收尾失败不应阻止退出
        pass
    # ★ 停 L1 worker（取消轮询任务并等待退出）。
    try:
        from .motion_index import worker
        await worker.stop()
    except Exception:  # noqa: BLE001 - 收尾失败不应阻止退出
        pass


app = FastAPI(title=f"{APP_NAME} API", version=VERSION, lifespan=lifespan)

# 开发期前端跑在 :5173，后端在 :8200，属于跨域。
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(assets.router)
# 动作库（L2）：/api/library/*（列表 / 取字节 / 整份替换 / 新建 / 删除）
app.include_router(library.router)
app.include_router(workspace.router)
# 视频捕捉：/api/media/capture/videos/*（上传 / 列表 / Range 预览 / 生成 / 删除）
app.include_router(media.router)
# 系统设置：/api/system/config（GET 读取 / PUT 部分更新；密钥绝不回显，见 routers/system.py）
app.include_router(system.router)
# 侧边栏 AI：REST /api/ai/* + SSE /api/ai/stream（SDK 不可用时自动降级，不影响其它接口）
app.include_router(ai_router.router)


def _probe_remote_services() -> None:
    """启动时探活远端推理服务（仅日志，不阻断启动）。"""
    if getattr(settings, "gen_enabled", True) and getattr(settings, "gen_warmup", True):
        try:
            from .gen_client import health as gen_health

            info = gen_health()
            log.info(
                "[gen] text2motion 就绪：%s（%s）",
                settings.gen_url, info.get("status", "ok"),
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("[gen] text2motion 探活失败（生成将不可用）：%s", exc)

    if settings.mocap_is_offline:
        try:
            from .media import flowhmr_client

            info = flowhmr_client.health()
            log.info(
                "[mocap] motioncap 就绪：%s（engine.loaded=%s）",
                settings.mocap_url, info.get("engine", {}).get("loaded"),
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("[mocap] motioncap 探活失败（offline 动捕将不可用）：%s", exc)


@app.get("/api/health")
def health() -> dict:
    """存活探针，一键启动脚本用它判断后端是否就绪。"""
    from .ai.options import sdk_available

    # 远端服务状态（可能慢，故仅在探针里简短探测，失败不影响主状态）
    services: dict[str, Any] = {
        "gen": {"url": settings.gen_url, "enabled": bool(settings.gen_enabled)},
        "mocap": {"mode": settings.mocap_mode, "url": settings.mocap_url},
    }
    if settings.gen_enabled:
        try:
            from .gen_client import reachable as _gen_reachable

            services["gen"]["reachable"] = bool(_gen_reachable())
        except Exception:  # noqa: BLE001
            services["gen"]["reachable"] = False
    if settings.mocap_is_offline:
        try:
            from .media import flowhmr_client

            services["mocap"]["reachable"] = bool(flowhmr_client.reachable())
        except Exception:  # noqa: BLE001
            services["mocap"]["reachable"] = False

    return {
        "status": "ok",
        "app": APP_NAME,
        "version": VERSION,
        **({"instance": os.environ["EDITVMD_INSTANCE"]} if os.getenv("EDITVMD_INSTANCE") else {}),
        # 远端推理服务状态（去内嵌化后不再有本地 assets 概念）
        "services": services,
        # 侧边栏 AI 是否可用（需要装 claude-agent-sdk 且启用）
        "ai": bool(settings.ai_enabled and sdk_available()),
    }


@app.get("/api/hello")
def hello() -> dict:
    """HelloWorld 接口：前端页面拿它来验证前后端已连通。"""
    return {
        "message": "Hello from FastAPI 👋",
        "service": APP_NAME,
        "server_time": datetime.now().isoformat(timespec="seconds"),
    }


# ---------------------------------------------------------------- 前端静态资源
# ★ 本地部署（Docker / 单进程）由后端直接托管前端构建产物 dist：
#   页面与 /api 同源，SSE（/api/ai/stream）无需反向代理。
#   dist 不存在时（纯后端开发 / 未构建前端）跳过挂载，不影响 API。
_DIST_DIR = _REPO_ROOT / "frontend" / "dist"
if _DIST_DIR.is_dir():
    from fastapi.staticfiles import StaticFiles

    # mount("/") 必须在所有 API 路由注册之后：Starlette 按注册顺序匹配。
    app.mount("/", StaticFiles(directory=str(_DIST_DIR), html=True), name="web")
