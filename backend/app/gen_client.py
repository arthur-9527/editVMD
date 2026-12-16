"""text2motion 远端推理服务客户端（HTTP）。

对接的独立服务（`../text2motion`，容器 `text2motion:0.1`）提供两类能力：

    POST /api/generate_vmd      文本 → 骨骼 VMD（+ 可选表情），文件落在 /outputs/<job_id>/
    POST /api/expression_vmd    文本 → **仅 morph** 记录（tracks）+ 单独的 expression.vmd

本模块只做「取字节 / 取记录」，**不做 VMD 合并**（合并留在本地 `app.vmd_ops`，
因为 blink / seed / frames 等控制项必须在本项目侧掌握）。

文件取回方式
-----------
text2motion 把产物写成静态文件 `/outputs/<job_id>/<name>.vmd`，
响应体 `files.{motion_vmd,vmd}` 给的是（可能带容器前缀的）路径；
我们取其 basename 拼到 ``{base_url}/outputs/<job_id>/<basename>`` 拉字节。

★ 全程只用 `requests`（已在本项目依赖里），不引入任何推理栈。
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field

import requests

from .config import settings

log = logging.getLogger("editvmd.gen_client")


class GenUnavailable(RuntimeError):
    """远端 text2motion 不可达 / 未配置。"""


@dataclass
class GenError(RuntimeError):
    """远端返回了失败（ok=false）。"""

    reason: str
    operation: str | None = None

    def __str__(self) -> str:  # pragma: no cover - 展示用
        return self.reason


def _base() -> str:
    url = (settings.gen_url or "").strip().rstrip("/")
    if not url:
        raise GenUnavailable("未配置 text2motion 地址（EDITVMD_GEN_URL）")
    return url


def _timeout() -> tuple[float, float]:
    t = float(getattr(settings, "gen_timeout", 120) or 120)
    return (min(10.0, t), t)


def health(timeout: float = 5.0) -> dict:
    """探活。可达返回远端 health 字典；不可达抛 GenUnavailable。"""
    try:
        res = requests.get(f"{_base()}/api/health", timeout=timeout)
        res.raise_for_status()
        return res.json()
    except requests.RequestException as exc:
        raise GenUnavailable(f"text2motion 不可达：{exc}") from None


def reachable(timeout: float = 3.0) -> bool:
    """轻量探活，永不抛异常（供 /api/health 汇总使用）。"""
    try:
        return health(timeout=timeout).get("status") == "ok"
    except Exception:  # noqa: BLE001 - 探活失败一律视为不可达
        return False


def _fetch_output(job_id: str, file_path: str) -> bytes:
    """按 files 里的路径取回静态产物字节。

    file_path 形如 `/outputs/<job_id>/motion.vmd` 或
    `/app/output/<job_id>/motion.vmd`；只取 basename 再拼 URL。
    """
    if not job_id:
        raise GenError("响应缺少 job_id，无法定位产物文件", operation="no_output")
    name = (file_path or "").rsplit("/", 1)[-1]
    if not name:
        raise GenError(f"响应缺少产物文件名：{file_path!r}", operation="no_output")
    url = f"{_base()}/outputs/{job_id}/{name}"
    try:
        res = requests.get(url, timeout=_timeout())
        res.raise_for_status()
    except requests.RequestException as exc:
        raise GenError(f"取回产物失败（{name}）：{exc}") from None
    if not res.content:
        raise GenError(f"取回的产物为空：{name}", operation="no_output")
    return res.content


def _post(path: str, payload: dict) -> dict:
    try:
        res = requests.post(f"{_base()}{path}", json=payload, timeout=_timeout())
    except requests.RequestException as exc:
        raise GenUnavailable(f"text2motion 请求失败：{exc}") from None
    if res.status_code >= 400:
        raise GenError(f"text2motion 返回 HTTP {res.status_code}: {res.text[:200]}")
    if not res.content.strip():
        raise GenError("text2motion 响应为空", operation="no_output")
    try:
        return res.json()
    except ValueError:
        raise GenError(f"text2motion 响应不是 JSON：{res.text[:200]}") from None


# ------------------------------------------------------------------ 骨骼 VMD
def generate_motion_vmd(
    text: str,
    *,
    duration: float | None = None,
    model_name: str = "",
) -> dict:
    """文本 → **仅骨骼**的 VMD 字节。

    走 `/api/generate_vmd`（expression=false），取 `files.motion_vmd`。
    返回 motion_model 兼容的结果字典：
        {ok, vmd_bytes, frames, actions, operation, model_name}
    失败（远端 ok=false）抛 GenError。
    """
    payload: dict = {
        "text": text,
        "expression": False,
        "include_frames": False,
        "compose": "auto",
    }
    if duration:
        payload["duration"] = float(duration)
    if model_name:
        payload["model_name"] = model_name

    data = _post("/api/generate_vmd", payload)
    if not data:
        raise GenError("动作生成结果为空", operation="no_output")
    if not data.get("ok"):
        operation = data.get("operation")
        if not operation and data.get("actions") == []:
            operation = "no_output"
        raise GenError(
            str(data.get("message") or "远端无法生成该动作").strip()
            or "远端无法生成该动作",
            operation=operation,
        )

    job_id = data.get("job_id") or ""
    files = data.get("files") or {}
    motion_path = files.get("motion_vmd") or files.get("vmd")
    vmd_bytes = _fetch_output(job_id, motion_path)

    return {
        "ok": True,
        "vmd_bytes": vmd_bytes,
        "frames": int(data.get("frames") or 0),
        "actions": data.get("actions") or [],
        "operation": data.get("operation"),
        "model_name": data.get("model_name") or model_name,
        "job_id": job_id,
    }


# --------------------------------------------------------------- morph 记录
def generate_morph_records(
    text: str,
    frames: int,
    *,
    blink: bool = True,
    seed: int | None = None,
    model_name: str = "expression",
) -> dict:
    """情绪文本 → morph 关键帧记录。

    走 `/api/expression_vmd`，把响应的 `tracks`
    （``{"にこり": [[frame, weight], ...]}``）展开成
    ``[(morph_name_jp, frame, weight), ...]``。

    返回:
        {ok, records, backend, timeline_source, states, dropped, warnings}
    失败抛 GenError。
    """
    payload: dict = {
        "text": text,
        "frames": max(1, int(frames)),
        "blink": bool(blink),
        "model_name": model_name,
    }
    if seed is not None:
        payload["seed"] = int(seed)

    data = _post("/api/expression_vmd", payload)
    if not data.get("ok"):
        raise GenError(str(data.get("message") or "远端无法解析该表情").strip())

    tracks = data.get("tracks") or {}
    records: list[tuple[str, int, float]] = []
    for name, keyframes in tracks.items():
        for pair in keyframes or []:
            try:
                f, w = pair[0], pair[1]
            except (TypeError, IndexError):
                continue
            records.append((str(name), int(f), float(w)))

    return {
        "ok": True,
        "records": records,
        "backend": data.get("backend"),
        "timeline_source": data.get("timeline_source"),
        "states": data.get("states") or [],
        "dropped": data.get("dropped") or [],
        "warnings": data.get("warnings") or [],
    }


# --------------------------------------------------- morph-only VMD（字节）
def generate_expression_vmd(
    text: str,
    *,
    frames: int | None = None,
    duration: float | None = None,
    blink: bool = True,
    seed: int | None = None,
    model_name: str = "expression",
) -> dict:
    """情绪文本 → **仅 morph 段**的 VMD 字节。

    走 `/api/expression_vmd`，取 `files.vmd`（expression.vmd）。
    返回 expression_model 兼容的结果字典：
        {ok, vmd_bytes, frames, morph_count, backend, timeline_source,
         states, dropped, warnings}
    """
    payload: dict = {"text": text, "blink": bool(blink), "model_name": model_name}
    if frames:
        payload["frames"] = int(frames)
    if duration:
        payload["duration"] = float(duration)
    if seed is not None:
        payload["seed"] = int(seed)

    data = _post("/api/expression_vmd", payload)
    if not data.get("ok"):
        raise GenError(str(data.get("message") or "远端无法解析该表情").strip())

    job_id = data.get("job_id") or ""
    files = data.get("files") or {}
    vmd_bytes = _fetch_output(job_id, files.get("vmd"))

    return {
        "ok": True,
        "vmd_bytes": vmd_bytes,
        "frames": int(data.get("total") or frames or 0),
        "morph_count": int(data.get("morph_records") or 0),
        "backend": data.get("backend"),
        "timeline_source": data.get("timeline_source"),
        "states": data.get("states") or [],
        "dropped": data.get("dropped") or [],
        "warnings": data.get("warnings") or [],
        "job_id": job_id,
    }


__all__ = [
    "GenUnavailable",
    "GenError",
    "health",
    "reachable",
    "generate_motion_vmd",
    "generate_morph_records",
    "generate_expression_vmd",
]
