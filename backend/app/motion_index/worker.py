"""L1 串行作业。耗时步骤不持有数据库事务；仅在完整发布时切换可读版本。"""
from __future__ import annotations

import asyncio
import logging
from contextlib import suppress
from dataclasses import dataclass
from uuid import uuid4

from sqlalchemy import delete, select, update

from .. import storage
from ..db import SessionLocal
from ..models import MotionAnalysisJob as Job, MotionAssetIndex as Index, MotionSegmentIndex as Segment, VmdAsset
from . import catalog, records, semantic
from .extract import extract_segments

log = logging.getLogger(__name__)
_task: asyncio.Task | None = None


@dataclass(frozen=True)
class Work:
    id: str
    asset: str
    generation: int
    sha: str | None
    mode: str
    options: dict


class Superseded(Exception):
    pass


def _bootstrap():
    with SessionLocal.begin() as db:
        catalog.reconcile(db)


async def start():
    global _task
    await stop()
    await asyncio.to_thread(_bootstrap)
    _task = asyncio.create_task(_loop(), name='motion-index')


async def stop():
    global _task
    if _task:
        _task.cancel()
        with suppress(asyncio.CancelledError):
            await _task
        _task = None


async def _loop():
    while True:
        try:
            if await process_next():
                continue
        except Exception as exc:
            log.warning('动作索引队列暂不可用: %s', type(exc).__name__)
        await asyncio.sleep(2)


def _claim():
    with SessionLocal.begin() as db:
        job = db.scalar(select(Job).where(Job.status == 'queued').order_by(Job.created_at, Job.id).limit(1))
        if not job:
            return None
        changed = db.execute(update(Job).where(Job.id == job.id, Job.status == 'queued').values(
            status='running', attempts=Job.attempts + 1, error=None, progress=1))
        if changed.rowcount == 1:
            return Work(job.id, job.asset_id, job.generation, job.source_sha256, job.mode, job.options or {})


def _guard(db, w):
    # 与覆盖使用相同的锁顺序；条件更新还可在 SQLite 上串行化写入。
    changed = db.execute(update(Index).where(Index.asset_id == w.asset, Index.generation == w.generation)
                         .values(state=Index.state))
    job, asset = db.get(Job, w.id), db.get(VmdAsset, w.asset)
    if (changed.rowcount != 1 or not job or job.status != 'running' or not asset
            or asset.sha256 != w.sha or job.generation != w.generation):
        raise Superseded
    return db.get(Index, w.asset), job


def _progress(w, stage, progress):
    with SessionLocal.begin() as db:
        idx, job = _guard(db, w)
        job.stage, job.progress = stage, progress
        idx.state = {'extract': 'extracting', 'semantic': 'analyzing', 'index': 'indexing'}[stage]


def _finish(w, status, error):
    try:
        with SessionLocal.begin() as db:
            idx, job = _guard(db, w)
            job.status, job.error = status, error
            idx.error = error
            idx.state = idx.summary.get('published_state', status) if idx.summary else status
    except Superseded:
        with SessionLocal.begin() as db:
            db.execute(update(Job).where(Job.id == w.id, Job.status == 'running').values(
                status='cancelled', error='素材已变更'))


def _existing(w, reuse=False):
    """只复用另一条资产的自动数据，不复制名称、修订和个人偏好。"""
    with SessionLocal() as db:
        if reuse:
            if not w.sha or w.options or w.generation or w.mode != 'full':
                return None
            idx = db.scalar(select(Index).where(Index.asset_id != w.asset, Index.source_sha256 == w.sha,
                                               Index.version == catalog.VERSION, Index.state == 'ready').limit(1))
            if not idx or idx.summary.get('options'):
                return None
        else:
            idx = db.get(Index, w.asset)
            if not idx or idx.generation != w.generation:
                raise Superseded
        rows = db.scalars(select(Segment).where(Segment.asset_id == idx.asset_id,
                          Segment.generation == idx.generation).order_by(Segment.start_frame)).all()
        if not rows or len(rows) != idx.segment_count:
            return None
        source, gen = idx.asset_id, idx.generation
        data = [(r.segment_id, r.analysis) for r in rows]
        options = idx.summary.get('options', {})
    segments, analyses = [], []
    for sid, analysis in data:
        seg = records.read_segment(source, gen, sid)
        sheet = records.read_sheet(source, gen, sid)
        if not seg or not sheet:
            return None
        segments.append(dict(seg, sheet=sheet))
        analyses.append(analysis)
    return segments, analyses, options


def _summary(analyses, options, state):
    summary = dict(max(analyses, key=lambda a: a.get('quality') or 0))
    for key in ('tags', 'style_tags', 'emotion_tags', 'search_terms'):
        summary[key] = list(dict.fromkeys(x for a in analyses for x in a.get(key, [])))[:24]
    for key in ('quality', 'confidence', 'naturalness', 'expressiveness', 'reusability'):
        values = [a[key] for a in analyses if isinstance(a.get(key), (int, float))]
        summary[key] = round(sum(values) / len(values)) if values else None
    summary.update(options=options, published_state=state, has_vision=any(a.get('source') == 'vision' for a in analyses),
                   segment_count=len(analyses), extractor_version=catalog.VERSION)
    return summary


def _discard(asset, generation):
    try:
        records.discard(asset, generation)
    except (ValueError, OSError):
        log.warning('动作索引旧版目录暂无法回收')


def _publish(w, segments, analyses, options, generation, replace):
    partial = any(a.get('source') == 'program' for a in analyses)
    state = 'partial' if partial else 'ready'
    summary = _summary(analyses, options, state)
    with SessionLocal.begin() as db:
        idx, job = _guard(db, w)
        if partial and idx.summary.get('published_state') == 'ready' and w.mode != 'extract':
            job.status = 'partial'
            idx.state = 'ready'
            job.error = idx.error = '本次 AI 分析不完整，保留上次可用版本'
            return False
        if replace:
            db.execute(delete(Segment).where(Segment.asset_id == w.asset))
        for i, (seg, analysis) in enumerate(zip(segments, analyses, strict=True), 1):
            sid = f's{i:04d}'
            if replace:
                row = Segment(asset_id=w.asset, generation=generation, segment_id=sid,
                              start_frame=seg['start'], end_frame=seg['end'], kind=seg['kind'],
                              features=seg['features'], json_rel_path=seg['_paths'][0], sheet_rel_path=seg['_paths'][1])
                db.add(row)
            else:
                row = db.scalar(select(Segment).where(Segment.asset_id == w.asset,
                                Segment.generation == generation, Segment.segment_id == sid))
                if not row:
                    raise Superseded
            row.analysis = analysis
            row.search_text = ' '.join([analysis.get(k, '') for k in ('title', 'description', 'category')] +
                                       [t for k in ('tags', 'style_tags', 'emotion_tags', 'search_terms') for t in analysis.get(k, [])])
        idx.generation, idx.summary, idx.segment_count = generation, summary, len(segments)
        idx.source_sha256, idx.version = w.sha, catalog.VERSION
        idx.revision += 1
        idx.state = job.status = state
        idx.error = job.error = ('仅程序提取，待补 AI 语义' if partial else None)
        job.stage, job.progress = 'index', 100
    if replace:
        _discard(w.asset, w.generation)
    return True


def _stage(w, generation, segments):
    for i, seg in enumerate(segments, 1):
        seg['_paths'] = records.write_segment(w.asset, generation, f's{i:04d}', seg, seg['sheet'])


async def _run(w):
    if w.mode not in ('full', 'extract', 'semantic', 'index', 'retry_failed'):
        raise ValueError('不支持的分析模式')
    rebuild = w.mode in ('full', 'extract')
    cached = await asyncio.to_thread(_existing, w, rebuild)
    if not cached and not rebuild and w.mode != 'retry_failed':
        await asyncio.to_thread(_finish, w, 'failed', '没有完整的提取资料，请重新提取')
        return
    options = w.options
    if cached:
        segments, analyses, previous = cached
        options = {**previous, **options}
    else:
        rebuild = True
        await asyncio.to_thread(_progress, w, 'extract', 5)
        path = storage.vmd_path(w.asset)
        segments = await asyncio.to_thread(lambda: list(extract_segments(path, options)))
        if not segments:
            await asyncio.to_thread(_finish, w, 'unsupported', '没有可提取的标准动作或表情轨道')
            return
        analyses = [semantic.fallback(s) for s in segments]
    for seg in segments:
        if seg.get('motion'):
            seg['motion'].pop('swingRange', None)
    if w.mode not in ('index', 'extract') and not (rebuild and cached):
        for i, seg in enumerate(segments):
            if w.mode == 'retry_failed' and analyses[i].get('source') in ('text', 'vision'):
                continue
            await asyncio.to_thread(_progress, w, 'semantic', 20 + i * 70 // len(segments))
            result = await semantic.analyze(seg, seg['sheet'], options.get('focus', []))
            if result.get('source') == 'program' and analyses[i].get('source') in ('text', 'vision'):
                await asyncio.to_thread(_finish, w, 'partial', '本次 AI 分析不可用，已保留原分析')
                return
            analyses[i] = result
    await asyncio.to_thread(_progress, w, 'index', 95)
    # 预写到独立目录，不把半成品暴露给查询；事务成功后才回收旧目录。
    generation = w.generation
    if rebuild:
        generation = int(uuid4().hex[:7], 16) + 1
        while generation == w.generation or records.segment_dir(w.asset, generation).exists():
            generation = int(uuid4().hex[:7], 16) + 1
    def commit():
        published = False
        try:
            if rebuild:
                _stage(w, generation, segments)
            published = _publish(w, segments, analyses, options, generation, rebuild)
        finally:
            if rebuild and not published:
                _discard(w.asset, generation)
    await asyncio.to_thread(commit)


async def process_next() -> bool:
    work = await asyncio.to_thread(_claim)
    if not work:
        return False
    try:
        await _run(work)
    except Superseded:
        await asyncio.to_thread(_finish, work, 'cancelled', '素材已变更')
    except Exception as exc:
        message = '原文件不存在' if isinstance(exc, FileNotFoundError) else f'分析失败（{type(exc).__name__}），请检查文件及提取范围'
        await asyncio.to_thread(_finish, work, 'failed', message)
    return True
