"""后端本地执行的「情绪生成模型」工具（改为调用远端 text2motion 服务）。

本工具**不走浏览器**：它在后端进程内调用 `app.gen_client`（远端 text2motion），
拿到**仅 morph 段**的 VMD 字节 / morph 关键帧记录。

★ 去内嵌化
    旧版在进程内加载 `app.expressiongen`（onnxruntime + 模型资产）；
    现在只发 HTTP 请求，本进程零推理依赖。

★ 生成物只进「动作库（L2）」
    不写 storage/vmd、不建 VmdAsset；字节由 server 层通过桥接工具
    `import_emotion_vmd_bytes` 交给浏览器 parseVmd → 动作库。

与 `motion_model.py` 对称：
    available()          配置开关 + 远端可达
    generate()           情绪文本 -> morph-only VMD 字节
    render_records()     情绪文本 -> morph 关键帧记录（供 generate_vmd 合并）
"""

from __future__ import annotations

import logging
import time

from ...config import settings
from ...gen_client import GenError, GenUnavailable, reachable
from ...vmd_meta import parse_vmd_meta
from .expression_peaks import normalize_records, normalize_vmd

log = logging.getLogger("editvmd.ai.tools.expression_model")


def available() -> bool:
    """配置开关 + 远端服务是否可达。"""
    if not getattr(settings, "gen_enabled", True):
        return False
    return reachable()


def generate(
    text: str,
    *,
    name: str | None = None,
    peaks: dict[str, float] | None = None,
    frames: int | None = None,
    duration: float | None = None,
    blink: bool = True,
    seed: int | None = None,
) -> dict:
    """情绪文本 -> morph-only VMD 的**字节**（不落盘、不入库）。"""
    text = (text or "").strip()
    if not text:
        return {"ok": False, "reason": "没有提供情绪/表情描述"}

    if not getattr(settings, "gen_enabled", True):
        return {
            "ok": False,
            "reason": "表情生成服务已在配置中禁用（EDITVMD_GEN_ENABLED=false）",
        }

    from ... import gen_client

    t0 = time.perf_counter()
    try:
        result = gen_client.generate_expression_vmd(
            text,
            frames=(int(frames) if frames else None),
            duration=(float(duration) if duration else None),
            blink=bool(blink),
            seed=seed,
        )
    except GenError as exc:
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        raw = str(exc).strip()
        log.info("[expression_model] 无法生成 %r: %s", text, raw)
        return {
            "ok": False,
            "reason": raw or "没有识别出可用的表情",
            "elapsed_ms": elapsed_ms,
        }
    except GenUnavailable as exc:
        return {"ok": False, "reason": f"表情生成服务不可用：{exc}"}

    elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
    data = normalize_vmd(result["vmd_bytes"], text, peaks)
    meta = parse_vmd_meta(data)
    asset_name = (name or "").strip() or _default_name(text)

    log.info(
        "[expression_model] 生成成功 %r frames=%s morphs=%s %.0fms",
        text, result.get("frames") or meta["frame_count"],
        meta["morph_count"], elapsed_ms,
    )
    return {
        "ok": True,
        "name": asset_name,
        "frames": result.get("frames") or meta["frame_count"],
        "bone_count": 0,
        "morph_count": meta["morph_count"] or result.get("morph_count", 0),
        "vmd_bytes": data,
        "backend": result.get("backend"),
        "timeline_source": result.get("timeline_source"),
        "states": result.get("states") or [],
        "dropped": result.get("dropped") or [],
        "warnings": result.get("warnings") or [],
        "text": text,
        "elapsed_ms": elapsed_ms,
    }


def render_records(
    text: str,
    frames: int,
    *,
    peaks: dict[str, float] | None = None,
    blink: bool = True,
    seed: int | None = None,
) -> dict:
    """情绪文本 -> morph 关键帧记录（供 `generate_vmd` 合并到动作 VMD）。"""
    text = (text or "").strip()
    if not text:
        return {"ok": False, "reason": "没有提供情绪/表情描述", "records": []}
    if not getattr(settings, "gen_enabled", True):
        return {"ok": False, "reason": "表情生成服务已在配置中禁用", "records": []}

    from ... import gen_client

    try:
        res = gen_client.generate_morph_records(
            text, max(1, int(frames)), blink=bool(blink), seed=seed,
        )
    except GenError as exc:
        return {
            "ok": False,
            "reason": str(exc).strip() or "没有识别出可用的表情",
            "records": [],
        }
    except GenUnavailable as exc:
        return {
            "ok": False,
            "reason": f"表情生成服务不可用：{exc}",
            "records": [],
        }

    records = res.get("records") or []
    if not records:
        return {
            "ok": False,
            "reason": "没有识别出可用的表情",
            "records": [],
            "backend": res.get("backend"),
            "states": res.get("states") or [],
        }
    return {
        "ok": True,
        "records": normalize_records(records, text, peaks),
        "backend": res.get("backend"),
        "timeline_source": res.get("timeline_source"),
        "states": res.get("states") or [],
        "dropped": res.get("dropped") or [],
        "warnings": res.get("warnings") or [],
    }


def _default_name(text: str) -> str:
    cleaned = " ".join(text.split())
    if len(cleaned) > 24:
        cleaned = cleaned[:24] + "…"
    return cleaned or "AI 生成表情"


__all__ = ["available", "generate", "render_records"]
