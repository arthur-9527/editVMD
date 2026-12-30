"""本地分析用户上传的单人视频。只追加 PMX 支持的表情，保留 VMD 其余段。"""
from __future__ import annotations

import logging
import math
import struct
from pathlib import Path

from ..vmd_meta import BONE_FRAME_SIZE, MORPH_FRAME_SIZE, parse_vmd_meta

log = logging.getLogger(__name__)
# 口角上扬和张嘴独立估计，不用闭眼的「笑い」代替微笑。
CHANNELS = (('まばたき', '瞬き'), ('あ', 'あ２'), ('口角上げ', 'にやり', 'にっこり'))
Weights = tuple[float, float, float]


def _weights(points, width: int, height: int) -> Weights | None:
    def xy(i):
        return points[i].x * width, points[i].y * height

    def distance(i, j):
        return math.dist(xy(i), xy(j))

    def clamp(value):
        return max(0.0, min(1.0, value))

    left, right = distance(33, 133), distance(362, 263)
    mouth = distance(61, 291)
    if min(left, right, mouth) < 8 or min(left, right) < 0.55 * max(left, right):
        return None  # 远景、侧脸不可靠
    opening = (distance(159, 145) / left + distance(386, 374) / right) / 2
    blink = clamp((0.21 - opening) / 0.15)
    jaw = clamp((distance(13, 14) / mouth - 0.035) / 0.42)
    # 唇中心到嘴角连线的有向距离除以嘴宽，消除画面缩放与头部侧倾。
    x, y = xy(61)
    u, v = xy(291)
    cx, cy = ((a + b) / 2 for a, b in zip(xy(13), xy(14)))
    lift = ((u - x) * (cy - y) - (v - y) * (cx - x)) / mouth**2
    smile = clamp((lift - 0.045) / 0.12) * (1 - 0.5 * jaw)
    return blink, jaw, smile


def sample_video(path: Path, last_frame: int) -> dict[int, Weights]:
    import cv2
    import mediapipe as mp

    video = cv2.VideoCapture(str(path))
    samples: dict[int, Weights] = {}
    valid = 0
    try:
        fps = video.get(cv2.CAP_PROP_FPS)
        count = int(video.get(cv2.CAP_PROP_FRAME_COUNT))
        if not video.isOpened() or not math.isfinite(fps) or fps <= 0 or count < 2:
            return {}
        # 对齐动捕起止帧，兼容动捕服务按源帧率或 30 fps 导出。限制长视频的推理次数。
        stride = max(1, round(fps / 24), math.ceil(count / 7200))
        with mp.solutions.face_mesh.FaceMesh(max_num_faces=2, min_detection_confidence=0.6,
                                             min_tracking_confidence=0.6) as tracker:
            for i in range(count):
                if not video.grab():
                    break
                if i % stride and i != count - 1:
                    continue
                ok, image = video.retrieve()
                if not ok:
                    continue
                h, w = image.shape[:2]
                result = tracker.process(cv2.cvtColor(image, cv2.COLOR_BGR2RGB))
                faces = result.multi_face_landmarks or []
                if len(faces) > 1:
                    return {}  # 不能确定身体对应哪张脸
                weights = _weights(faces[0].landmark, w, h) if faces else None
                frame = round(i * last_frame / (count - 1))
                if weights is not None:
                    valid += 1
                samples[frame] = weights or (0.0, 0.0, 0.0)
    finally:
        video.release()
    if valid < 3 or valid < len(samples) * 0.35:
        return {}
    return samples


def append_expressions(data: bytes, supported: set[str], samples: dict[int, Weights]) -> bytes:
    meta = parse_vmd_meta(data)
    last = meta['frame_count']
    if not samples or not meta['bone_count'] or not data.startswith(b'Vocaloid Motion Data 0002'):
        return data
    pos = 54 + meta['bone_count'] * BONE_FRAME_SIZE
    count = meta['morph_count']
    end = pos + 4 + count * MORPH_FRAME_SIZE
    if end > len(data):
        return data
    existing = {data[i:i+15].split(b'\0')[0].decode('cp932', 'replace')
                for i in range(pos + 4, end, MORPH_FRAME_SIZE)}
    extra = bytearray()
    for channel, aliases in enumerate(CHANNELS):
        if existing.intersection(aliases):
            continue
        if channel == 1 and existing.intersection('あいうえおん'):
            continue
        name = next((n for n in aliases if n in supported), None)
        if not name:
            continue
        keys = [(f, round(min(1.0, max(0.0, values[channel])), 2))
                for f, values in sorted(samples.items()) if 0 <= f <= last]
        if not any(value >= 0.1 for _, value in keys):
            continue
        for i, (frame, value) in enumerate(keys):
            if 0 < i < len(keys) - 1 and keys[i-1][1] == value == keys[i+1][1]:
                continue
            extra.extend(struct.pack('<15sIf', name.encode('cp932'), frame, value))
    if not extra:
        return data
    total = count + len(extra) // MORPH_FRAME_SIZE
    return data[:pos] + struct.pack('<I', total) + data[pos+4:end] + extra + data[end:]

def add_video_expressions(data: bytes, video: Path, pmx: Path, *, warnings: list[str] | None = None) -> bytes:
    """尽力追加视频表情；骨骼动捕始终优先，降级原因可由调用方收集。"""
    def warn(reason: str) -> None:
        if warnings is not None:
            warnings.append(reason)

    try:
        from pymeshio.pmx import reader
        last = parse_vmd_meta(data)['frame_count']
        if not last:
            warn('动捕结果没有有效帧，未添加视频表情')
            return data
        model = reader.read_from_file(str(pmx))
        supported = {m.name for m in model.morphs}
        if not any(supported.intersection(group) for group in CHANNELS):
            warn('当前模型没有受支持的眨眼、口型或微笑表情')
            return data
        samples = sample_video(video, last)
        if not samples:
            warn('面部采样不足或无法可靠对应人物，未添加视频表情')
            return data
        result = append_expressions(data, supported, samples)
        if result == data:
            warn('未检测到可追加的表情变化，已保留原动捕结果')
        return result
    except Exception:
        log.warning('视频表情分析不可用，保留原动捕结果', exc_info=True)
        warn('视频表情分析失败，已保留骨骼动捕结果')
        return data
