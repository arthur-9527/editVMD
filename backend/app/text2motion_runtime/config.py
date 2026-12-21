"""editVMD 内嵌 text2motion 的运行配置（仅动作 + ONNX int8）。"""
from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent
TOOLS = ROOT / "tools"
DATA = Path(os.environ.get("T2M_DATA", str(ROOT / "data"))).resolve()

VPD_QUAT_FLIP = os.environ.get("T2M_VPD_QUAT_FLIP", "0") in ("1", "true", "True")
STREAM_FPS = int(os.environ.get("T2M_STREAM_FPS", "30"))
CROP_ENABLE = os.environ.get("T2M_CROP", "1") in ("1", "true", "True")
CROP_FRAC = float(os.environ.get("T2M_CROP_FRAC", "0.30"))
CROP_PAD = int(os.environ.get("T2M_CROP_PAD", "2"))
CROP_RISK_DEG = float(os.environ.get("T2M_CROP_RISK_DEG", "12.0"))
TIME_WARP_ENABLE = os.environ.get("T2M_TIME_WARP", "1") in ("1", "true", "True")
TIME_WARP_BODY_FRAC = float(os.environ.get("T2M_WARP_BODY_FRAC", "0.45"))
TIME_WARP_SPEED_BUDGET = float(os.environ.get("T2M_WARP_SPEED_BUDGET", "1.8"))
CROP_SETTLE_FRAMES = int(os.environ.get("T2M_CROP_SETTLE", "6"))
CROP_TAIL_ABS_DEG = float(os.environ.get("T2M_CROP_TAIL_ABS", "0.10"))
SPEED_MAX = float(os.environ.get("T2M_SPEED_MAX", "2.0"))
OVERFLOW_MAX_SEC = float(os.environ.get("T2M_OVERFLOW_MAX", "2.0"))
TRANSITION_MODE = os.environ.get("T2M_TRANSITION", "adaptive")
ENGINE = "v2"
EMB_BACKEND = "onnx"
ONNX_DIR = Path(os.environ.get(
    "T2M_ONNX_DIR", str(DATA / "model" / "onnx" / "bge-large-zh-v1.5")
)).resolve()
ONNX_THREADS = int(os.environ.get("T2M_ONNX_THREADS", "2"))
DISTILL_V2_DIR = Path(os.environ.get(
    "T2M_DISTILL_V2_DIR", str(DATA / "model" / "distill" / "bge_large_v8hs")
)).resolve()

MORPH_ENABLE = False
STREAM_BATCH = 5
COMPOSE_MODE = "auto"
