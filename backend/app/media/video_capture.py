"""上传视频的标准化、过程切片与分段动捕工具。

片段和中间 VMD 只存在于会话临时目录；最终只返回合并后的 VMD 字节，
不会创建 VideoAsset，也不会把片段暴露给视频列表或动作片段库。
"""
from __future__ import annotations

import logging
import math
import tempfile
from pathlib import Path

from .errors import MediaError
from ..vmd_ops import vmd_export, vmd_lib

log = logging.getLogger("editvmd.media.video_capture")

TARGET_WIDTH = 1280
TARGET_HEIGHT = 720
TARGET_FPS = 30.0
MAX_SECONDS = 30.0


def segment_durations(seconds: float) -> list[float]:
    """返回 10 秒目标切片，最后 10~20 秒均分。

    例：15 -> 8+7，35 -> 10+10+8+7。小于等于 10 秒不再切分。
    """
    if not math.isfinite(seconds) or seconds <= 0:
        raise MediaError("视频时长无效")
    if seconds <= 10:
        return [seconds]
    full, remainder = divmod(seconds, 10)
    full = int(full)
    if remainder < 1e-6:
        return [10.0] * full
    if full <= 1:
        parts = 2
        base = seconds / parts
        return [round(base + (0.5 if i == 0 else -0.5), 6) for i in range(parts)]
    tail = 10.0 + remainder
    a = math.ceil(tail / 2)
    b = tail - a
    return [10.0] * (full - 1) + [float(a), float(b)]


def _cv2():
    try:
        import cv2
    except ImportError as exc:  # pragma: no cover - environment dependent
        raise MediaError("视频处理需要安装 OpenCV") from exc
    return cv2


def _open(path: Path):
    cv2 = _cv2()
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        cap.release()
        raise MediaError("视频无法解码")
    fps = float(cap.get(cv2.CAP_PROP_FPS))
    count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    if not math.isfinite(fps) or fps <= 0 or count <= 0 or width <= 0 or height <= 0:
        cap.release()
        raise MediaError("视频元数据无效")
    return cap, fps, count, width, height


def _output_size(width: int, height: int) -> tuple[int, int]:
    # 只处理竖屏/横屏 16:9；保持方向并缩放到不超过 1280x720 或 720x1280。
    portrait = height > width
    max_w, max_h = (TARGET_HEIGHT, TARGET_WIDTH) if portrait else (TARGET_WIDTH, TARGET_HEIGHT)
    scale = min(max_w / width, max_h / height, 1.0)
    out_w = max(2, int(round(width * scale / 2) * 2))
    out_h = max(2, int(round(height * scale / 2) * 2))
    return out_w, out_h


def normalize_video(source: Path, work_dir: Path) -> tuple[Path, dict]:
    """转成 30fps、最长边不超过 720p 的 mp4，并返回事实。"""
    cv2 = _cv2()
    cap, fps, count, width, height = _open(source)
    out_w, out_h = _output_size(width, height)
    seconds = count / fps
    normalized = work_dir / "normalized.mp4"
    work_dir.mkdir(parents=True, exist_ok=True)
    writer = cv2.VideoWriter(str(normalized), cv2.VideoWriter_fourcc(*"mp4v"), TARGET_FPS, (out_w, out_h))
    if not writer.isOpened():
        cap.release()
        raise MediaError("无法创建标准化视频（当前 OpenCV 缺少 mp4 编码器）")
    try:
        # 目标帧时间采样，避免输入高帧率时重复写入过多帧。
        out_count = max(1, int(round(seconds * TARGET_FPS)))
        for index in range(out_count):
            source_index = min(count - 1, int(round(index * fps / TARGET_FPS)))
            cap.set(cv2.CAP_PROP_POS_FRAMES, source_index)
            ok, frame = cap.read()
            if not ok:
                continue
            if (frame.shape[1], frame.shape[0]) != (out_w, out_h):
                frame = cv2.resize(frame, (out_w, out_h), interpolation=cv2.INTER_AREA)
            writer.write(frame)
    finally:
        cap.release()
        writer.release()
    if not normalized.is_file() or normalized.stat().st_size == 0:
        raise MediaError("视频标准化失败")
    return normalized, {"width": out_w, "height": out_h, "fps": 30.0, "seconds": round(out_count / TARGET_FPS, 3), "frames": out_count}


def split_video(normalized: Path, work_dir: Path) -> list[tuple[Path, float]]:
    """按规则切片；返回过程文件及其秒数。"""
    cv2 = _cv2()
    cap, fps, count, width, height = _open(normalized)
    total = count / fps
    durations = segment_durations(total)
    result: list[tuple[Path, float]] = []
    frame_start = 0
    try:
        for number, duration in enumerate(durations):
            frame_count = count - frame_start if number == len(durations) - 1 else max(1, round(duration * fps))
            frame_end = min(count, frame_start + frame_count)
            path = work_dir / f"segment-{number:03d}.mp4"
            writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), TARGET_FPS, (width, height))
            if not writer.isOpened():
                raise MediaError("无法写入视频片段")
            try:
                cap.set(cv2.CAP_PROP_POS_FRAMES, frame_start)
                for _ in range(frame_start, frame_end):
                    ok, frame = cap.read()
                    if not ok:
                        break
                    writer.write(frame)
            finally:
                writer.release()
            if not path.is_file() or path.stat().st_size == 0:
                raise MediaError(f"视频片段 {number + 1} 写入失败")
            actual = (frame_end - frame_start) / TARGET_FPS
            result.append((path, actual))
            frame_start = frame_end
    finally:
        cap.release()
    return result


def _shift_vmd(data: bytes, offset: int) -> list[tuple]:
    with tempfile.TemporaryDirectory() as td:
        path = Path(td) / "part.vmd"
        path.write_bytes(data)
        parsed = vmd_lib.parse_vmd(path)
    records = []
    for name, keys in parsed.bones.items():
        for key in keys:
            records.append((name, key.frame + offset, key.pos, key.rot, key.interp))
    return records


def merge_segment_vmds(vmds: list[bytes]) -> tuple[bytes, dict]:
    """按 30fps 帧偏移合并分段 VMD，保留骨骼轨道。"""
    if not vmds:
        raise MediaError("没有可合并的动捕结果")
    records: list[tuple] = []
    offset = 0
    source_bones = set()
    for data in vmds:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "part.vmd"
            p.write_bytes(data)
            parsed = vmd_lib.parse_vmd(p)
            source_bones.update(parsed.bones)
            max_frame = parsed.max_frame
            for name, keys in parsed.bones.items():
                for key in keys:
                    records.append((name, key.frame + offset, key.pos, key.rot, key.interp))
            offset += max_frame + 1
    with tempfile.TemporaryDirectory() as td:
        out = Path(td) / "merged.vmd"
        vmd_export.write_vmd(records, out)
        data = out.read_bytes()
    return data, {"segments": len(vmds), "frames": offset, "bone_records": len(records), "bones": len(source_bones)}


def capture_segments(session, source: Path, video_id: str, name: str) -> dict:
    """标准化、切片、逐段复用现有动捕，再合并；所有过程文件在 finally 清理。"""
    with tempfile.TemporaryDirectory(prefix=f"capture-{video_id}-") as td:
        work = Path(td)
        normalized, media = normalize_video(source, work)
        segments = split_video(normalized, work)
        vmds = []
        from . import pipeline
        for segment, _duration in segments:
            vmds.append(pipeline._video_to_vmd_bytes(session, segment))
        merged, stats = merge_segment_vmds(vmds)
    return {"vmd_bytes": merged, "media": media, "segments": stats["segments"], "frames": stats["frames"], "bones": stats["bones"], "name": name}


__all__ = ["segment_durations", "normalize_video", "split_video", "merge_segment_vmds", "capture_segments"]
