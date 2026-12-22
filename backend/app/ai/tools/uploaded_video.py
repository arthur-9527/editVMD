"""仅处理当前消息绑定的上传视频。转换与视频窗口共享任务和缓存。"""
from __future__ import annotations

import asyncio
import base64
import json
import math
from pathlib import Path

from ...db import SessionLocal
from ...media import MediaError, face_capture
from ...media.contact_sheet import create_contact_sheets
from ...routers import media


def _upload(session, ref):
    asset = media._get_capture_video(session, ref)
    path = media._capture_video_file(asset)
    if not path:
        raise MediaError('上传视频已删除，请重新 @ 选择')
    return asset, path


def _status(ref: str, start: bool) -> str:
    with SessionLocal() as session:
        asset, _ = _upload(session, ref)
        if asset.status == 'ready' and media._capture_action_file(ref):
            return 'ready'
        if start and asset.status != 'converting':
            media.convert_video(ref, session)
            return 'converting'
        if asset.status != 'converting':
            # ★ 区分「结果丢失」与「转换失败」：失败时把后端记录的
            #   安全原因（asset.error，如依赖缺失）透传给用户；无记录
            #   （资源被移除 / 状态异常）才回落到通用文案。
            reason = (getattr(asset, 'error', None) or '').strip()
            if asset.status == 'failed' and reason:
                raise MediaError(f'动捕失败：{reason}')
            raise MediaError('视频动捕失败或结果已移除，请检查视频窗口')
        return asset.status


async def capture(ref: str):
    status = await asyncio.to_thread(_status, ref, True)
    for _ in range(450):
        if status == 'ready':
            return
        await asyncio.sleep(2)
        status = await asyncio.to_thread(_status, ref, False)
    raise MediaError('动捕仍在进行，请稍后在视频窗口查看')


def _frames(path: Path, images: bool):
    try:
        import cv2
        import numpy as np
    except (ImportError, OSError):
        raise MediaError('视频分析需要 OpenCV 依赖（未安装或加载失败），请检查后端依赖安装后重试') from None

    video = cv2.VideoCapture(str(path))
    tiles, frames = [], []
    try:
        fps = video.get(cv2.CAP_PROP_FPS)
        count = int(video.get(cv2.CAP_PROP_FRAME_COUNT))
        if not video.isOpened() or count < 2 or not math.isfinite(fps) or fps <= 0:
            raise MediaError('视频无法解码或帧率无效')
        for index in sorted({round(i * (count - 1) / 8) for i in range(9)}):
            video.set(cv2.CAP_PROP_POS_FRAMES, index)
            ok, image = video.read()
            if not ok:
                continue
            h, w = image.shape[:2]
            scale = 320 / max(w, h)
            tile = cv2.resize(image, (max(1, round(w*scale)), max(1, round(h*scale))))
            frames.append((round(index/fps, 3), tile))
            if images:
                box = np.zeros((344, 320, 3), dtype=np.uint8)
                box[:tile.shape[0], :tile.shape[1]] = tile
                cv2.putText(box, f'{index/fps:.2f}s', (6, 338), cv2.FONT_HERSHEY_SIMPLEX, .55, (255,255,255))
                tiles.append(box)
    finally:
        video.release()
    if not frames:
        raise MediaError('视频没有可读取的画面')
    data = {'fps': round(fps, 3), 'seconds': round(count/fps, 3), 'frames': count,
            'sampleSeconds': [t for t, _ in frames]}
    try:
        import mediapipe as mp
        poses = []
        with mp.solutions.pose.Pose(static_image_mode=True, model_complexity=1) as pose:
            for t, frame in frames:
                result = pose.process(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
                if result.pose_landmarks:
                    points = result.pose_landmarks.landmark
                    poses.append([t, *[[round(points[i].x, 3), round(points[i].y, 3)]
                                      if points[i].visibility >= .6 else None
                                      for i in (11,12,13,14,15,16,23,24,25,26,27,28)]])
        data['姿态（秒，左右肩、肘、腕、髋、膝、踝，画面归一化xy，向下为正）'] = poses
    except (ImportError, AttributeError, RuntimeError, OSError):
        data['姿态'] = '本地姿态识别不可用'
    if not tiles:
        return data
    tiles.extend([np.zeros_like(tiles[0])] * (-len(tiles) % 3))
    sheet = np.vstack([np.hstack(tiles[i:i+3]) for i in range(0, len(tiles), 3)])
    ok, encoded = cv2.imencode('.png', sheet)
    return {'image_base64': base64.b64encode(encoded).decode(), 'note': json.dumps(data, ensure_ascii=False)} if ok else data


def analyze(ref: str, images: bool, face: bool = False):
    with SessionLocal() as session:
        asset, path = _upload(session, ref)
        status = asset.status
    if not face:
        data = _frames(path, images)
        if 'note' in data:
            data['note'] += f' 动捕状态 {status}'
        else:
            data['captureStatus'] = status
        return data
    # 先用高分辨率的相对时间记录采样，再由编辑器对齐实际片段长度。
    samples = face_capture.sample_video(path, 1_000_000)
    if not samples:
        raise MediaError('单人面部采样不足，请使用清晰的单人近景。原表情未修改')
    return {'channels': face_capture.CHANNELS,
            'samples': [[f / 1_000_000, *weights] for f, weights in sorted(samples.items())]}


def analyze_for_capture(ref: str) -> dict:
    """生成 Agent 用的媒体事实与最多三张十秒九宫格观察图。"""
    with SessionLocal() as session:
        _asset, path = _upload(session, ref)
    return create_contact_sheets(path)
