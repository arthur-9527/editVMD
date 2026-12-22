"""视频动捕前置诊断：切镜、画质、机位稳定性和分段规划。"""
from __future__ import annotations

import math
from pathlib import Path
from typing import Any

from .errors import MediaError
from . import video_capture


def _sample(path: Path, *, start_frame: int = 0, end_frame: int | None = None,
            max_samples: int = 48):
    cv = video_capture._cv2()
    cap, fps, count, width, height = video_capture._open(path)
    end = count if end_frame is None else min(count, end_frame)
    start = max(0, min(start_frame, end - 1))
    if start >= end:
        cap.release()
        raise MediaError('诊断区间无效')
    indexes = [round(start + (end - start - 1) * i / max(1, max_samples - 1))
               for i in range(min(max_samples, end - start))]
    result = []
    try:
        for index in indexes:
            cap.set(cv.CAP_PROP_POS_FRAMES, index)
            ok, frame = cap.read()
            if ok:
                result.append((index, frame))
    finally:
        cap.release()
    if not result:
        raise MediaError('视频诊断无法读取帧')
    return cv, fps, count, width, height, result


def detect_cuts(path: Path, *, start_frame: int = 0, end_frame: int | None = None,
                threshold: float = 0.42, max_samples: int = 300) -> dict[str, Any]:
    """用灰度直方图距离和平均差异发现候选切镜，结果仅作硬门槛辅助。"""
    cv, fps, count, width, height, frames = _sample(path, start_frame=start_frame,
                                                      end_frame=end_frame, max_samples=max_samples)
    if not 2 <= len(frames):
        return {'cuts': [], 'shots': [{'start_frame': frames[0][0], 'end_frame': frames[0][0] + 1}],
                'sampled_frames': len(frames), 'method': 'histogram+frame_delta'}
    cuts = []
    previous = None
    for index, frame in frames:
        small = cv.resize(frame, (64, 64))
        gray = cv.cvtColor(small, cv.COLOR_BGR2GRAY)
        hist = cv.calcHist([gray], [0], None, [32], [0, 256])
        cv.normalize(hist, hist)
        if previous is not None:
            distance = float(cv.compareHist(previous[1], hist, cv.HISTCMP_BHATTACHARYYA))
            delta = float(cv.absdiff(previous[2], gray).mean()) / 255.0
            score = max(distance, delta)
            if score >= threshold:
                cuts.append({'frame': index, 'seconds': round(index / fps, 3),
                             'score': round(score, 4), 'histogram_distance': round(distance, 4),
                             'frame_delta': round(delta, 4)})
        previous = (index, hist, gray)
    cuts = _dedupe_cuts(cuts, fps)
    first = frames[0][0]
    last = (end_frame if end_frame is not None else count)
    shots = []
    cursor = first
    for cut in cuts:
        point = int(cut['frame'])
        if point > cursor:
            shots.append({'start_frame': cursor, 'end_frame': point,
                          'start_seconds': round(cursor / fps, 3), 'end_seconds': round(point / fps, 3)})
        cursor = point
    if cursor < last:
        shots.append({'start_frame': cursor, 'end_frame': last,
                      'start_seconds': round(cursor / fps, 3), 'end_seconds': round(last / fps, 3)})
    return {'cuts': cuts, 'shots': shots, 'sampled_frames': len(frames),
            'threshold': threshold, 'method': 'histogram+frame_delta',
            'media': {'width': width, 'height': height, 'fps': fps, 'frames': count}}


def _dedupe_cuts(cuts: list[dict[str, Any]], fps: float) -> list[dict[str, Any]]:
    result = []
    for cut in cuts:
        if result and cut['frame'] - result[-1]['frame'] < max(3, round(fps / 3)):
            if cut['score'] > result[-1]['score']:
                result[-1] = cut
        else:
            result.append(cut)
    return result


def measure_quality(path: Path, *, start_frame: int = 0, end_frame: int | None = None,
                    max_samples: int = 48) -> dict[str, Any]:
    cv, fps, count, width, height, frames = _sample(path, start_frame=start_frame,
                                                      end_frame=end_frame, max_samples=max_samples)
    sharpness = []
    brightness = []
    contrast = []
    motion = []
    previous = None
    for _, frame in frames:
        gray = cv.cvtColor(frame, cv.COLOR_BGR2GRAY)
        sharpness.append(float(cv.Laplacian(gray, cv.CV_64F).var()))
        brightness.append(float(gray.mean()) / 255.0)
        contrast.append(float(gray.std()) / 255.0)
        if previous is not None:
            motion.append(float(cv.absdiff(previous, gray).mean()) / 255.0)
        previous = gray
    avg_sharp = sum(sharpness) / len(sharpness)
    avg_bright = sum(brightness) / len(brightness)
    avg_contrast = sum(contrast) / len(contrast)
    avg_motion = sum(motion) / len(motion) if motion else 0.0
    warnings = []
    if avg_sharp < 35:
        warnings.append('清晰度偏低或运动模糊明显')
    if avg_bright < .16:
        warnings.append('画面整体偏暗')
    elif avg_bright > .9:
        warnings.append('画面高光或过曝风险')
    if avg_contrast < .12:
        warnings.append('人物与背景对比度偏低')
    if avg_motion > .35:
        warnings.append('帧间变化较大，可能存在快速运动或机位变化')
    score = 100
    score -= 25 if avg_sharp < 35 else 10 if avg_sharp < 80 else 0
    score -= 20 if avg_bright < .16 or avg_bright > .9 else 0
    score -= 15 if avg_contrast < .12 else 0
    score -= 10 if avg_motion > .35 else 0
    return {'media': {'width': width, 'height': height, 'fps': fps, 'frames': count},
            'sampled_frames': len(frames), 'sharpness_laplacian': round(avg_sharp, 3),
            'brightness_mean': round(avg_bright, 4), 'contrast_std': round(avg_contrast, 4),
            'frame_delta_mean': round(avg_motion, 4), 'quality_score': max(0, score),
            'warnings': warnings, 'method': 'opencv_sampled_metrics'}


def plan_segments(frames: int, *, start_frame: int = 0, end_frame: int | None = None,
                  fps: float = 30) -> dict[str, Any]:
    if type(frames) is not int or frames <= 0 or not math.isfinite(fps) or fps <= 0:
        raise MediaError('视频帧数或帧率无效')
    if abs(fps - 30) > .01:
        raise MediaError('切片规划要求先使用 prepare_video 标准化到 30fps')
    end = frames if end_frame is None else end_frame
    if type(start_frame) is not int or type(end) is not int or not 0 <= start_frame < end <= frames:
        raise MediaError('切片规划区间无效')
    total = end - start_frame
    if total < 120:
        raise MediaError('动捕/H3 分段至少需要 4 秒（120 帧）')
    if total % 30:
        raise MediaError('动捕/H3 分段要求用户区间为整秒，请调整起止帧')
    total_seconds = total // 30
    segment_count = math.ceil(total_seconds / 10)
    if total_seconds < segment_count * 4:
        raise MediaError('该区间无法在不改变速度的前提下拆成每段 4-10 秒')
    base, remainder = divmod(total_seconds, segment_count)
    lengths = [(base + (i < remainder)) * 30 for i in range(segment_count)]
    if any(length % 30 or not 120 <= length <= 300 for length in lengths):
        raise MediaError('无法把区间规划为 H3 支持的 4-10 秒整秒片段')
    segments = []
    cursor = start_frame
    for number, length in enumerate(lengths, 1):
        segments.append({'segment': number, 'start_frame': cursor, 'end_frame': cursor + length,
                         'frames': length, 'seconds': length / 30})
        cursor += length
    return {'start_frame': start_frame, 'end_frame': end, 'frames': total,
            'seconds': total / 30, 'segments': segments, 'h3_compatible': True,
            'constraints': {'fps': 30, 'min_seconds': 4, 'max_seconds': 10,
                           'whole_seconds': True, 'interval': '[start_frame,end_frame)'}}
