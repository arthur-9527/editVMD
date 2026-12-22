"""仅处理当前消息绑定的上传视频。转换与视频窗口共享任务和缓存。"""
from __future__ import annotations

import asyncio
from pathlib import Path

from ...db import SessionLocal
from ...media import MediaError, face_capture
from ...media.contact_sheet import create_contact_sheets, extract_frames, open_video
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
    if images:
        raise MediaError('请使用独立的预览工具')
    with open_video(path) as (_, info):
        return {**info, 'frames': info['frame_count'], 'seconds': info['duration_ms'] / 1000}


def analyze(ref: str, images: bool, face: bool = False):
    with SessionLocal() as session:
        asset, path = _upload(session, ref)
        status = asset.status
    if not face:
        return {**_frames(path, images), 'captureStatus': status}
    # 先用高分辨率的相对时间记录采样，再由编辑器对齐实际片段长度。
    samples = face_capture.sample_video(path, 1_000_000)
    if not samples:
        raise MediaError('单人面部采样不足，请使用清晰的单人近景。原表情未修改')
    return {'channels': face_capture.CHANNELS,
            'samples': [[f / 1_000_000, *weights] for f, weights in sorted(samples.items())]}


def preview(ref, tool, args, images, path=None):
    if path is None:
        with SessionLocal() as session:
            _, path = _upload(session, ref)

    def save(image):
        return images.save(ref, image)

    if tool == 'extract_video_frames':
        return extract_frames(path, save, seconds=args.get('seconds'), frames=args.get('frames'))
    return create_contact_sheets(path, save=save, overview=tool == 'make_contact_sheet',
                                 start_seconds=args.get('start_seconds', 0), end_seconds=args.get('end_seconds'))
