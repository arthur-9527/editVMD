"""视频采样。图片只交给调用方的缓存，不作为工具返回值。"""
from __future__ import annotations

import math
from contextlib import contextmanager
from pathlib import Path
from typing import Callable

from .errors import MediaError


@contextmanager
def open_video(path: Path):
    try:
        import cv2
    except (ImportError, OSError) as exc:
        raise MediaError('视频分析需要 OpenCV 依赖') from exc
    video = cv2.VideoCapture(str(path))
    try:
        fps = video.get(cv2.CAP_PROP_FPS)
        count = int(video.get(cv2.CAP_PROP_FRAME_COUNT))
        if not video.isOpened() or not math.isfinite(fps) or fps <= 0 or count < 1:
            raise MediaError('视频无法解码或帧率无效')
        yield video, {'fps': fps, 'frame_count': count, 'duration_ms': round(count / fps * 1000),
                      'width': int(video.get(cv2.CAP_PROP_FRAME_WIDTH)),
                      'height': int(video.get(cv2.CAP_PROP_FRAME_HEIGHT))}
    finally:
        video.release()


def _read(video, index):
    import cv2
    if not video.set(cv2.CAP_PROP_POS_FRAMES, index):
        raise MediaError('视频不支持定位到指定帧')
    ok, image = video.read()
    if not ok or round(video.get(cv2.CAP_PROP_POS_FRAMES)) != index + 1:
        raise MediaError('指定帧读取失败，请调整采样位置')
    return image


def _seconds(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise MediaError('时间必须是非负秒数')
    return value


def extract_frames(path: Path, save: Callable, *, seconds=None, frames=None):
    if (seconds is None) == (frames is None):
        raise MediaError('请只指定 seconds 或 frames 之一')
    positions = seconds if seconds is not None else frames
    if not isinstance(positions, list) or not 1 <= len(positions) <= 6:
        raise MediaError('每次指定 1 到 6 个位置')
    with open_video(path) as (video, media):
        fps, count = media['fps'], media['frame_count']
        indices = [math.floor(_seconds(t) * fps) for t in positions] if seconds is not None else frames
        if any(type(i) is not int or not 0 <= i < count for i in indices):
            raise MediaError('采样位置超出视频范围或帧号不是整数')
        return {'media': media, 'frames': [
            {'frame': i, 'time_ms': round(i / fps * 1000), 'path': save(_read(video, i))}
            for i in indices]}


def create_contact_sheets(path: Path, *, save: Callable | None = None,
                          start_seconds=0, end_seconds=None, overview=False) -> dict:
    """默认兼容动捕预览（前三个十秒窗口）；overview 为指定范围的一张图。"""
    with open_video(path) as (video, media):
        import cv2
        import numpy as np
        fps, count = media['fps'], media['frame_count']
        duration = count / fps
        start = _seconds(start_seconds)
        end = duration if end_seconds is None else min(duration, _seconds(end_seconds))
        if not overview:
            end = min(end, start + 30)
        if start >= end:
            raise MediaError('请指定视频内有效的起止时间')
        media['analyzed_seconds'] = round(end - start, 3)
        sheets = []
        while start < end:
            stop = end if overview else min(start + 10, end)
            first, last = math.ceil(start * fps), min(count, math.ceil(stop * fps)) - 1
            if first > last:
                if not sheets:
                    raise MediaError('指定区间内没有采样帧')
                break
            sheet = np.zeros((648, 960, 3), dtype=np.uint8)
            times = []
            for i in range(9):
                index = min(last, max(first, round((start + (stop - start) * (i + .5) / 9) * fps)))
                image = _read(video, index)
                h, w = image.shape[:2]
                scale = min(320 / w, 180 / h)
                tw, th = max(1, round(w * scale)), max(1, round(h * scale))
                x, y = i % 3 * 320, i // 3 * 216
                left, top = x + (320 - tw) // 2, y + 4 + (180 - th) // 2
                sheet[top:top+th, left:left+tw] = cv2.resize(image, (tw, th))
                cv2.putText(sheet, f'{index / fps:.2f}s', (x + 6, y + 207),
                            cv2.FONT_HERSHEY_SIMPLEX, .48, (255, 255, 255), 1, cv2.LINE_AA)
                times.append(round(index / fps * 1000))
            item = {'index': len(sheets), 'start_ms': round(start * 1000),
                    'end_ms': round(stop * 1000), 'frame_times_ms': times}
            if save is not None:
                item['path'] = save(sheet)
            sheets.append(item)
            start = stop
        return {'media': media, 'sheets': sheets, 'sample_rule': '每张图按行从左到右，时间按源帧率估算'}
