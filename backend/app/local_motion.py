"""进程内文本生成骨骼 VMD：仅使用内嵌 ONNX int8 运行集。"""
from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

from .config import settings

_RUNTIME = Path(__file__).resolve().parent / "text2motion_runtime"


def _engine():
    """懒加载并复用 text2motion Engine；只允许 ONNX v2，不回退 torch。"""
    os.environ.setdefault("T2M_DATA", str(_RUNTIME / "data"))
    os.environ.setdefault(
        "T2M_ONNX_DIR",
        str(_RUNTIME / "data" / "model" / "onnx" / "bge-large-zh-v1.5"),
    )
    os.environ.setdefault(
        "T2M_DISTILL_V2_DIR",
        str(_RUNTIME / "data" / "model" / "distill" / "bge_large_v8hs"),
    )
    os.environ["T2M_ENGINE"] = "v2"
    os.environ["T2M_EMB_BACKEND"] = "onnx"
    os.environ.setdefault("T2M_ONNX_THREADS", "2")

    runtime = str(_RUNTIME)
    tools = str(_RUNTIME / "tools")
    if runtime not in sys.path:
        sys.path.insert(0, runtime)
    if tools not in sys.path:
        sys.path.insert(0, tools)

    from .text2motion_runtime.bridge import Engine
    return Engine.get(verbose=False)


def generate_motion_vmd(
    text: str,
    *,
    duration: float | None = None,
    model_name: str = "",
) -> dict:
    """文本 -> 骨骼 VMD 字节，不启动 HTTP 服务。"""
    text = (text or "").strip()
    if not text:
        from .gen_client import GenError
        raise GenError("没有提供动作描述", operation="unsupported")

    engine = _engine()
    result = engine.text_to_motion(
        text, use_stage=True, duration=duration, compose="auto"
    )
    if not result.get("ok"):
        from .gen_client import GenError
        operation = result.get("operation")
        if not operation and not result.get("actions"):
            operation = "no_output"
        raise GenError(
            str(result.get("error") or result.get("reply") or "无法生成该动作"),
            operation=operation,
        )

    with tempfile.TemporaryDirectory(prefix="editvmd-motion-") as temp_dir:
        output = Path(temp_dir) / "motion.vmd"
        engine.motion_to_vmd(result["motion"], output, model_name=model_name)
        vmd_bytes = output.read_bytes()

    return {
        "ok": True,
        "vmd_bytes": vmd_bytes,
        "frames": int(result.get("frames") or 0),
        "actions": result.get("actions") or [],
        "operation": result.get("operation"),
        "model_name": model_name,
    }


def reachable(timeout: float = 0.0) -> bool:
    """本地能力检查；不加载模型，避免 health 检查产生内存峰值。"""
    if not getattr(settings, "gen_enabled", True):
        return False
    return (
        (_RUNTIME / "bridge.py").exists()
        and (_RUNTIME / "data" / "clean" / "library_clean.npz").exists()
        and (
            _RUNTIME
            / "data"
            / "model"
            / "onnx"
            / "bge-large-zh-v1.5"
            / "model_int8.onnx"
        ).exists()
    )


__all__ = ["generate_motion_vmd", "reachable"]
