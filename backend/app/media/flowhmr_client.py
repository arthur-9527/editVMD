"""motioncap（FlowHMR）视频动捕服务客户端：mp4 → VMD 字节。

对接的独立服务（`../motionCap`，容器 `motioncap:cu118`，需 NVIDIA GPU）：

    POST   /api/tasks                multipart 上传 mp4 → {task_id, status:"queued", ...}
    GET    /api/tasks/{id}           轮询：status ∈ queued/running/done/failed/interrupted
    GET    /api/tasks/{id}/vmd       下载最终 VMD（仅 status=="done" 可用，否则 409）
    DELETE /api/tasks/{id}           清理（任务目录 + 上传目录）

★ 与 `animchar.py` 的区别
    AnimChar 云端只回 Mixamo `.glb`，还需本地 glb2vmd 用当前模型 PMX 转一次；
    motioncap **直接在服务内按 PMX 导出 VMD**，因此本客户端直接拿到可用 VMD 字节，
    不经过 glb2vmd。

★ PMX 路径
    motioncap 的 `pmx` 是**容器内路径字符串**（multipart 表单字段），不是文件上传。
    本项目 storage 与 motioncap 通过 bind mount 共享（compose 里常量映射），
    由 `settings.mocap_pmx_path_map`（"本机路径=容器路径"）换算。
"""

from __future__ import annotations

import logging
import time
from pathlib import Path

import requests

from ..config import settings
from .errors import MediaError

log = logging.getLogger("editvmd.media.flowhmr")

# 轮询节奏：前段密集，后段放缓（长视频动捕可能数分钟）
POLL_FIRST = 1.0
POLL_MAX = 5.0
CREATE_TIMEOUT = 60
DOWNLOAD_TIMEOUT = 300

_TERMINAL_OK = "done"
_TERMINAL_BAD = {"failed", "interrupted", "canceled", "cancelled", "error"}


def _base() -> str:
    url = (settings.mocap_url or "").strip().rstrip("/")
    if not url:
        raise MediaError(
            "未配置 motioncap 地址（EDITVMD_MOCAP_URL），无法进行本地动捕",
            code="missing_config",
        )
    return url


def _timeout_seconds() -> float:
    return float(getattr(settings, "mocap_timeout", 1800) or 1800)


def health(timeout: float = 5.0) -> dict:
    """探活，返回远端 health（engine.loaded / queue / default_pmx）。"""
    try:
        res = requests.get(f"{_base()}/api/health", timeout=timeout)
        res.raise_for_status()
        return res.json()
    except requests.RequestException as exc:
        raise MediaError(f"motioncap 不可达：{exc}", code="unreachable") from None


def reachable(timeout: float = 3.0) -> bool:
    """轻量探活，永不抛异常（供 /api/health 汇总）。"""
    try:
        return health(timeout=timeout).get("status") == "ok"
    except Exception:  # noqa: BLE001
        return False


def _map_pmx(pmx: str | None) -> str | None:
    """把本机 PMX 绝对路径换算成 motioncap 容器内路径。

    映射格式（EDITVMD_MOCAP_PMX_PATH_MAP）: "本机前缀=容器前缀"，可用分号分隔多条。
    未命中映射时返回 None（交给 motioncap 用它自己的 default_pmx）。
    """
    if not pmx:
        return None
    raw = (getattr(settings, "mocap_pmx_path_map", "") or "").strip()
    if not raw:
        return None
    p = str(pmx)
    for pair in raw.split(";"):
        pair = pair.strip()
        if not pair or "=" not in pair:
            continue
        local, remote = pair.split("=", 1)
        local, remote = local.strip().rstrip("/"), remote.strip().rstrip("/")
        if local and p.startswith(local):
            return remote + p[len(local):]
    return None


def _upload(video: Path, pmx: str | None) -> str:
    """上传 mp4，返回 task_id。"""
    if not video.is_file():
        raise MediaError(f"视频不存在：{video}", code="missing_video")

    data = {"device": str(getattr(settings, "mocap_device", "cuda") or "cuda")}
    mapped = _map_pmx(pmx)
    if mapped:
        data["pmx"] = mapped
    elif pmx:
        log.warning("[flowhmr] PMX 未命中路径映射，使用 motioncap 默认模型：%s", pmx)

    try:
        with video.open("rb") as fh:
            res = requests.post(
                f"{_base()}/api/tasks",
                files={"video": (video.name, fh, "video/mp4")},
                data=data,
                timeout=CREATE_TIMEOUT,
            )
    except requests.RequestException as exc:
        raise MediaError(f"上传视频到 motioncap 失败：{exc}", code="upload_failed") from None

    if res.status_code >= 400:
        raise MediaError(
            f"上传视频到 motioncap 失败：HTTP {res.status_code} {res.text[:200]}",
            code="upload_failed",
        )
    try:
        body = res.json()
    except ValueError:
        raise MediaError("motioncap 上传响应不是 JSON", code="upload_failed") from None

    task_id = str(body.get("task_id") or "").strip()
    if not task_id:
        raise MediaError(f"motioncap 未返回 task_id：{body}", code="upload_failed")
    log.info("[flowhmr] 任务已入队 task_id=%s", task_id)
    return task_id


def _poll(task_id: str) -> dict:
    """轮询到终态，返回最终 task 字典。"""
    deadline = time.time() + _timeout_seconds()
    interval = POLL_FIRST
    last_stage = None
    while True:
        if time.time() > deadline:
            raise MediaError(
                f"动捕超时（>{int(_timeout_seconds())}s，task={task_id}）",
                code="timeout",
            )
        try:
            res = requests.get(f"{_base()}/api/tasks/{task_id}", timeout=15)
        except requests.RequestException as exc:
            log.warning("[flowhmr] 轮询网络抖动（继续重试）：%s", exc)
            time.sleep(interval)
            interval = min(POLL_MAX, interval * 1.5)
            continue

        if res.status_code == 404:
            raise MediaError(f"动捕任务不存在：{task_id}", code="task_not_found")
        if res.status_code >= 400:
            raise MediaError(
                f"查询动捕状态失败：HTTP {res.status_code}", code="poll_failed"
            )
        try:
            task = res.json()
        except ValueError:
            raise MediaError("动捕状态响应不是 JSON", code="poll_failed") from None

        status = str(task.get("status") or "")
        stage = task.get("stage_label") or task.get("stage")
        if stage and stage != last_stage:
            log.info(
                "[flowhmr] %s 进度 %s%% %s",
                task_id[:8], task.get("progress", 0), stage,
            )
            last_stage = stage

        if status == _TERMINAL_OK:
            return task
        if status in _TERMINAL_BAD:
            msg = str(task.get("error") or task.get("message") or status)
            raise MediaError(f"动捕任务失败：{msg}", code="task_failed")

        time.sleep(interval)
        interval = min(POLL_MAX, interval * 1.5)


def _download(task_id: str) -> bytes:
    try:
        res = requests.get(
            f"{_base()}/api/tasks/{task_id}/vmd", timeout=DOWNLOAD_TIMEOUT
        )
    except requests.RequestException as exc:
        raise MediaError(f"下载动捕 VMD 失败：{exc}", code="download_failed") from None
    if res.status_code >= 400:
        raise MediaError(
            f"下载动捕 VMD 失败：HTTP {res.status_code} {res.text[:200]}",
            code="download_failed",
        )
    if not res.content:
        raise MediaError("下载到的动捕 VMD 为空", code="download_failed")
    return res.content


def _delete(task_id: str) -> None:
    """尽力清理远端任务目录（失败只记日志）。"""
    try:
        requests.delete(f"{_base()}/api/tasks/{task_id}", timeout=15)
    except requests.RequestException as exc:  # noqa: BLE001
        log.warning("[flowhmr] 清理任务失败 %s: %s", task_id, exc)


def video_to_vmd(video: Path, *, pmx: str | None = None, cleanup: bool = True) -> bytes:
    """mp4 → VMD 字节（motioncap 内部完成动捕 + 按 PMX 导出）。

    Args:
        video: 本地 mp4 路径（会被上传）。
        pmx: 本机 PMX 绝对路径（可选；经 path map 换算成容器路径）。
        cleanup: 完成后删除远端任务目录。
    """
    task_id = _upload(video, pmx)
    task: dict = {}
    try:
        task = _poll(task_id)
        data = _download(task_id)
    finally:
        if cleanup:
            _delete(task_id)

    log.info(
        "[flowhmr] 动捕完成 %s → %d KB（pmx=%s）",
        task_id[:8], len(data) // 1024, task.get("pmx"),
    )
    return data


__all__ = ["video_to_vmd", "health", "reachable"]
