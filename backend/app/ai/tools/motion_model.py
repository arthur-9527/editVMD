"""后端本地执行的「动作生成模型」工具（改为调用远端 text2motion 服务）。

与其它编辑器工具的区别（重要）
----------------------------
`tools/server.py` 里的绝大多数工具是**薄转发**：后端把 (tool, args) 经 WS
发给浏览器，由前端 `ai/tools.ts` 执行。但本工具**不走浏览器** —— 它在后端
进程内调用 `app.gen_client`（远端 text2motion HTTP 推理服务）产出 VMD 字节。

★ 去内嵌化
    旧版在进程内加载 `app.motiongen`（onnxruntime + 模型资产）；
    现在只发一次 HTTP 请求给独立的 `text2motion` 服务，本进程零推理依赖。

★ 生成物只进「动作库（L2）」
    本函数**不写 storage/vmd、不建 VmdAsset**（那是用户显式存盘的 L3 冷数据）。
    只把字节 base64 回给 server 层，由 server 层通过桥接工具
    `import_vmd_bytes` 交给浏览器 parseVmd → 动作库（显示「未存盘」）。

「无法生成」的语义
-----------------
远端对非动作指令 / 库外动作返回 ok=False（如「今天天气真不错」「跳个芭蕾」）。
这里不抛异常、不静默降级成参数化拼装，而是把原因如实交给模型，
由模型回复用户「无法生成：…」。

★ 动作 VMD 只含骨骼、不含表情
    带表情的动作由 AI 把描述拆成「动作提示词 + 表情提示词」，动作工具把
    expression 透传给表情工具，按动作帧数生成并覆盖 morph。
    因此本工具返回的 `morph_count` 恒为 0，属正常。
"""

from __future__ import annotations

import logging
import time

from ...config import settings
from ...gen_client import GenError, GenUnavailable, reachable
from ...vmd_meta import parse_vmd_meta

log = logging.getLogger("editvmd.ai.tools.motion_model")


def available() -> bool:
    """配置开关 + 远端服务是否可达。"""
    if not getattr(settings, "gen_enabled", True):
        return False
    return reachable()


def generate(
    text: str,
    *,
    name: str | None = None,
    duration: float | None = None,
) -> dict:
    """调用远端 text2motion 生成动作**字节**（不落盘、不入库）。

    返回（成功）:
        {ok: True, name, frames, bone_count, morph_count, vmd_bytes,
         actions, operation, elapsed_ms}
    返回（无法生成）:
        {ok: False, reason, operation}
    """
    text = (text or "").strip()
    if not text:
        return {"ok": False, "reason": "没有提供动作描述", "operation": "unsupported"}

    if not getattr(settings, "gen_enabled", True):
        return {
            "ok": False,
            "reason": "动作生成服务已在配置中禁用（EDITVMD_GEN_ENABLED=false）",
            "operation": "unavailable",
        }

    from ... import gen_client

    t0 = time.perf_counter()
    try:
        result = gen_client.generate_motion_vmd(text, duration=duration)
    except GenError as exc:
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        log.info("[motion_model] 无法生成 %r: %s", text, exc)
        raw = str(exc).strip()
        # 面向用户的口语化原因（不暴露内部 operation 名）
        if not raw or "unsupported" in raw or "非动作指令" in raw:
            human = "没识别出可以做的动作（可能是舞蹈、杂技这类不支持的动作）"
        else:
            human = raw
        return {
            "ok": False,
            "reason": human,
            "operation": getattr(exc, "operation", None),
            "elapsed_ms": elapsed_ms,
        }
    except GenUnavailable as exc:
        return {
            "ok": False,
            "reason": f"动作生成服务不可用：{exc}",
            "operation": "unavailable",
        }

    elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
    data: bytes = result["vmd_bytes"]
    meta = parse_vmd_meta(data)
    asset_name = (name or "").strip() or _default_name(text)

    log.info(
        "[motion_model] 生成成功 %r frames=%s %.0fms",
        text, result.get("frames") or meta["frame_count"], elapsed_ms,
    )
    return {
        "ok": True,
        "name": asset_name,
        "frames": result.get("frames") or meta["frame_count"],
        "bone_count": meta["bone_count"],
        "morph_count": meta["morph_count"],
        "vmd_bytes": data,
        "actions": result.get("actions", []),
        "operation": result.get("operation"),
        "text": text,
        "elapsed_ms": elapsed_ms,
    }


def _default_name(text: str) -> str:
    """用指令本身当片段名，过长截断。"""
    cleaned = " ".join(text.split())
    if len(cleaned) > 24:
        cleaned = cleaned[:24] + "…"
    return cleaned or "AI 生成动作"


__all__ = ["generate", "available"]
