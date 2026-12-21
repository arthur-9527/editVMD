"""为 AI 视频分析生成时间有序的九宫格观察图。"""
from __future__ import annotations

import base64
import math
from pathlib import Path
from typing import Any

from .errors import MediaError


def create_contact_sheets(
    path: Path,
    *,
    max_seconds: float = 30.0,
    window_seconds: float = 10.0,
    frames_per_window: int = 9,
) -> dict[str, Any]:
    """最多取前 30 秒，每 10 秒 9 帧，返回最多三张 3x3 PNG。"""
    try:
        import cv2
        import numpy as np
    except ImportError as exc:  # pragma: no cover - 环境依赖错误
        raise MediaError("视频分析需要 OpenCV 依赖") from exc

    video = cv2.VideoCapture(str(path))
    try:
        if not video.isOpened():
            raise MediaError("视频无法解码")
        fps = float(video.get(cv2.CAP_PROP_FPS))
        count = int(video.get(cv2.CAP_PROP_FRAME_COUNT))
        width = int(video.get(cv2.CAP_PROP_FRAME_WIDTH))
        height = int(video.get(cv2.CAP_PROP_FRAME_HEIGHT))
        if not math.isfinite(fps) or fps <= 0 or count < 1:
            raise MediaError("视频帧率或帧数无效")
        duration = count / fps
        analyzed = min(duration, max_seconds)
        sheet_count = max(1, min(3, math.ceil(analyzed / window_seconds)))
        sheets: list[dict[str, Any]] = []

        for sheet_index in range(sheet_count):
            start = sheet_index * window_seconds
            end = min(analyzed, (sheet_index + 1) * window_seconds)
            if end <= start:
                continue
            # 取每个窗口内部的中心采样点，避免重复使用边界帧。
            times = [
                start + (end - start) * (i + 0.5) / frames_per_window
                for i in range(frames_per_window)
            ]
            tiles = []
            frame_times: list[float] = []
            for timestamp in times:
                frame_index = min(count - 1, max(0, round(timestamp * fps)))
                video.set(cv2.CAP_PROP_POS_FRAMES, frame_index)
                ok, image = video.read()
                if not ok:
                    continue
                ih, iw = image.shape[:2]
                scale = min(320 / max(iw, 1), 180 / max(ih, 1))
                tile_w = max(1, round(iw * scale))
                tile_h = max(1, round(ih * scale))
                tile = cv2.resize(image, (tile_w, tile_h))
                box = np.zeros((216, 320, 3), dtype=np.uint8)
                x = (320 - tile_w) // 2
                y = 4 + (180 - tile_h) // 2
                box[y:y + tile_h, x:x + tile_w] = tile
                cv2.putText(
                    box, f"{frame_index / fps:.2f}s", (6, 207),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.48, (255, 255, 255), 1,
                    cv2.LINE_AA,
                )
                tiles.append(box)
                frame_times.append(round(frame_index / fps, 3))

            if not tiles:
                continue
            blank = np.zeros_like(tiles[0])
            tiles.extend([blank] * (frames_per_window - len(tiles)))
            sheet = np.vstack([
                np.hstack(tiles[i:i + 3])
                for i in range(0, frames_per_window, 3)
            ])
            ok, encoded = cv2.imencode(".png", sheet)
            if not ok:
                raise MediaError("九宫格图片编码失败")
            sheets.append({
                "index": sheet_index,
                "start_ms": round(start * 1000),
                "end_ms": round(end * 1000),
                "frame_times_ms": [round(t * 1000) for t in frame_times],
                "image_base64": base64.b64encode(encoded).decode("ascii"),
            })
    finally:
        video.release()

    if not sheets:
        raise MediaError("视频没有可读取的画面")
    return {
        "media": {
            "width": width,
            "height": height,
            "fps": round(fps, 3),
            "frame_count": count,
            "duration_ms": round(duration * 1000),
            "analyzed_seconds": round(analyzed, 3),
        },
        "sheets": sheets,
        "sample_rule": "每10秒抽9帧，最多分析前30秒；图片按时间顺序排列",
    }
