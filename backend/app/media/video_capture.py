"""30fps 动捕时间轴。所有区间为左闭右开，关键帧密度不决定片段时长。"""
from __future__ import annotations

import logging
import math
import shutil
import subprocess
import tempfile
from pathlib import Path

from .errors import MediaError
from ..vmd_ops import vmd_export, vmd_lib

log = logging.getLogger(__name__)
TARGET_FPS = 30


def segment_durations(seconds: float) -> list[float]:
    if not math.isfinite(seconds) or seconds <= 0:
        raise MediaError('视频时长无效')
    result = []
    while seconds > 20:
        result.append(10)
        seconds -= 10
    if seconds > 10:
        first = math.ceil(seconds / 2)
        result.append(first)
        seconds -= first
    return result + [seconds]


def segment_frames(count: int) -> list[int]:
    return [round(d * TARGET_FPS) for d in segment_durations(count / TARGET_FPS)]


def _cv2():
    try:
        import cv2
        return cv2
    except ImportError as exc:
        raise MediaError('视频处理需要 OpenCV') from exc


def _open(path):
    cv = _cv2()
    cap = cv.VideoCapture(str(path))
    values = [cap.get(k) for k in (cv.CAP_PROP_FPS, cv.CAP_PROP_FRAME_COUNT,
                                   cv.CAP_PROP_FRAME_WIDTH, cv.CAP_PROP_FRAME_HEIGHT)]
    if not cap.isOpened() or not all(math.isfinite(v) and v > 0 for v in values):
        cap.release()
        raise MediaError('视频无法解码或元数据无效')
    return cap, values[0], *map(int, values[1:])


def _writer(path, size):
    cv = _cv2()
    writer = cv.VideoWriter(str(path), cv.VideoWriter_fourcc(*'mp4v'), TARGET_FPS, size)
    if not writer.isOpened():
        writer.release()
        raise MediaError('缺少 OpenCV mp4v 编码能力或无法写入临时目录')
    return writer


def verify(path, count, size):
    cap, fps, declared, w, h = _open(path)
    try:
        if (w, h) != size or abs(fps - TARGET_FPS) > .001 or declared != count:
            raise MediaError(f'视频规格异常：{w}x{h}@{fps}，{declared} 帧，预期 {size}@30，{count} 帧')
        for i in range(count):
            if not cap.read()[0]:
                raise MediaError(f'回读视频第 {i + 1} 帧失败')
        if cap.read()[0]:
            raise MediaError('输出视频多出帧')
    finally:
        cap.release()
    return dict(width=w, height=h, fps=fps, frames=count, seconds=count / fps)


def check_encoder():
    import numpy as np
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / 'check.mp4'
        writer = _writer(path, (32, 32))
        try:
            writer.write(np.zeros((32, 32, 3), dtype=np.uint8))
        finally:
            writer.release()
        verify(path, 1, (32, 32))
    if not shutil.which('ffmpeg'):
        log.warning('未发现 ffmpeg，使用 OpenCV 恒帧率采样；变帧率素材建议安装 FFmpeg')


def normalize_video(source: Path, work_dir: Path) -> tuple[Path, dict]:
    cv = _cv2()
    work_dir.mkdir(parents=True, exist_ok=True)
    path = work_dir / 'normalized.mp4'
    cap, fps, count, w, h = _open(source)
    scale = min(1280 / max(w, h), 720 / min(w, h))
    size = tuple(max(2, round(v * scale / 2) * 2) for v in (w, h))
    total = max(1, round(count * TARGET_FPS / fps))
    ffmpeg = shutil.which('ffmpeg')
    # 满足方向性 720p 边界且原帧率不超过 30 时按用户规则不压缩，
    # 但以恒帧率输出要求为准：低于 30fps 的素材同样需补帧至 30fps。
    already_within_resolution = (w <= 1280 and h <= 720) or (w <= 720 and h <= 1280)
    if already_within_resolution and abs(fps - TARGET_FPS) < .001:
        cap.release()
        return source, verify(source, count, (w, h))
    try:
        if ffmpeg:
            cmd = [ffmpeg, '-nostdin', '-v', 'error', '-xerror', '-y', '-i', str(source),
                   '-an', '-vf', f'fps=30,scale={size[0]}:{size[1]},setsar=1',
                   '-c:v', 'mpeg4', '-q:v', '3', str(path)]
            result = subprocess.run(cmd, capture_output=True, timeout=900)
            if result.returncode:
                raise MediaError('FFmpeg 标准化失败：' + result.stderr.decode(errors='replace')[-300:])
        else:
            writer = _writer(path, size)
            try:
                out = 0
                for index in range(count):
                    ok, frame = cap.read()
                    if not ok:
                        raise MediaError(f'解码第 {index + 1} 帧失败')
                    while out < total and min(count - 1, round(out * fps / TARGET_FPS)) == index:
                        writer.write(cv.resize(frame, size) if size != (w, h) else frame)
                        out += 1
                if cap.read()[0]:
                    raise MediaError('源帧数与元数据不符，请使用 FFmpeg')
            finally:
                writer.release()
    finally:
        cap.release()
    return path, verify(path, total, size)


def split_video(normalized: Path, work_dir: Path, start=0, end=None):
    work_dir.mkdir(parents=True, exist_ok=True)
    cap, fps, count, w, h = _open(normalized)
    end = count if end is None else end
    result = []
    try:
        if abs(fps - TARGET_FPS) > .001 or not 0 <= start < end <= count:
            raise MediaError('要求标准化视频和有效帧区间 [start,end)')
        for _ in range(start):
            if not cap.grab():
                raise MediaError('裁剪起点不可达')
        for n, length in enumerate(segment_frames(end - start), 1):
            path = work_dir / f'segment-{n:03d}.mp4'
            writer = _writer(path, (w, h))
            try:
                for i in range(length):
                    ok, frame = cap.read()
                    if not ok:
                        raise MediaError(f'第 {n} 段第 {i + 1} 帧解码失败')
                    writer.write(frame)
            finally:
                writer.release()
            verify(path, length, (w, h))
            result.append((path, length / TARGET_FPS))
    finally:
        cap.release()
    return result


def merge_segment_vmds(vmds: list[bytes], lengths: list[int], work_dir=None):
    if not vmds or len(vmds) != len(lengths):
        raise MediaError('动捕结果与时间轴不一致')
    bones, morphs, last, warnings = {}, {}, {}, []
    offset = 0
    with tempfile.TemporaryDirectory(dir=work_dir) as tmp:
        path = Path(tmp) / 'motion.vmd'
        for i, (data, length) in enumerate(zip(vmds, lengths), 1):
            path.write_bytes(data)
            parsed = vmd_lib.parse_vmd(path)
            before = len(bones)
            for name, keys in parsed.bones.items():
                for key in keys:
                    if not name or not all(map(math.isfinite, (*key.pos, *key.rot))) or key.frame > length:
                        raise MediaError(f'第 {i} 段骨骼数据异常')
                    if key.frame == length:
                        continue  # 共用端点归下一段
                    if name in ('センター', '全ての親', 'グルーブ') and name in last:
                        prev_i, prev = last[name]
                        if prev_i != i and (math.dist(prev.pos, key.pos) > 2 or
                                abs(sum(a*b for a, b in zip(prev.rot, key.rot))) < .92):
                            warnings.append(f'第 {i} 段 {name} 位移或朝向可能跳变')
                    last[name] = (i, key)
                    bones[name, offset + key.frame] = (key.pos, key.rot, key.interp)
            if len(bones) == before:
                raise MediaError(f'第 {i} 段无有效骨骼')
            for name, keys in parsed.morphs.items():
                for frame, weight in keys:
                    if not name or not math.isfinite(weight) or frame > length:
                        raise MediaError(f'第 {i} 段表情数据异常')
                    if frame < length:
                        morphs[name, offset + frame] = weight
            offset += length
        # 稀疏尾帧仍须保留完整播放时长；同名同帧采用后值。
        name, at = max(bones, key=lambda k: k[1])
        bones[name, offset - 1] = bones[name, at]
        vmd_export.write_vmd([(*k, *v) for k, v in bones.items()], path,
                             morphs=[(*k, v) for k, v in morphs.items()])
        check = vmd_lib.parse_vmd(path)
        if (check.max_frame != offset - 1 or
                {(n, k.frame) for n, keys in check.bones.items() for k in keys} != bones.keys() or
                {(n, f) for n, keys in check.morphs.items() for f, _ in keys} != morphs.keys()):
            raise MediaError('合并 VMD 回读校验失败')
        return path.read_bytes(), dict(segments=len(lengths), frames=offset, bones=len(check.bones),
                                       bone_records=len(bones), morph_records=len(morphs), warnings=warnings)
