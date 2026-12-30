"""存盘动作目录。查询只读已发布版本；用户修订与机器分析分开存储。"""
from __future__ import annotations

import base64
from collections import Counter, defaultdict
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError
from sqlalchemy import select, update

from ..db import SessionLocal
from ..models import (MOTION_INDEX_STATES, MotionAnalysisJob as Job, MotionAssetIndex as Index,
                      MotionMetadataOverride as Override, MotionSegmentIndex as Segment, VmdAsset)
from ..schemas import VmdRenameIn
from . import catalog, records
from .semantic import CATEGORIES

AssetID = Annotated[str, StringConstraints(pattern=r'^[0-9a-f]{1,32}$')]
SegmentID = Annotated[str, StringConstraints(pattern=r'^s[0-9]{4}$')]
Tag = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)]
Tags = Annotated[list[Tag], Field(max_length=24)]
Score = Annotated[int, Field(ge=0, le=100)]


class Args(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)


class Status(Args):
    job_id: AssetID | None = None
    batch_id: AssetID | None = None


class Page(Args):
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=10, ge=1, le=30)


class Browse(Page):
    query: str = Field(default='', max_length=150)
    tags: Tags = Field(default_factory=list)
    category: Tag | None = None
    status: Tag | None = None
    origin: Literal['uploaded', 'generated'] | None = None
    part: Tag | None = None
    side: Literal['left', 'right', 'both', 'unknown'] | None = None
    min_quality: Score | None = None
    reference_enabled: bool | None = None
    level: Literal['asset', 'segment'] = 'asset'


class Inspect(Page):
    asset_id: AssetID
    segment_id: SegmentID | None = None
    include_weights: bool = False
    include_history: bool = False


class View(Args):
    asset_id: AssetID
    segment_id: SegmentID


class Reanalyze(Args):
    asset_ids: list[AssetID] = Field(min_length=1, max_length=20)
    mode: Literal['full', 'extract', 'semantic', 'index', 'retry_failed'] = 'full'
    simplification: Literal['rough', 'standard', 'fine'] | None = None
    segment_frames: int | None = Field(default=None, ge=30, le=600)
    focus: list[Tag] = Field(default_factory=list, max_length=8)
    dry_run: bool = False
    confirm: bool = False


class Patch(Args):
    name: str = Field(default=None, min_length=1, max_length=255)
    title: str = Field(default=None, min_length=1, max_length=100)
    description: str = Field(default=None, min_length=1, max_length=600)
    category: Tag = None
    tags: Tags = None
    style_tags: Tags = None
    emotion_tags: Tags = None
    search_terms: Tags = None
    rating: Score = None
    reference_enabled: bool = None
    preference: Literal['prefer', 'normal', 'avoid'] = None
    clear_fields: Tags = Field(default_factory=list)


class Edit(Args):
    asset_id: AssetID
    expected_revision: int = Field(ge=0)
    patch: Patch
    segment_id: SegmentID | None = None
    note: str | None = Field(default=None, max_length=300)


def _get(db, aid):
    asset = db.get(VmdAsset, aid)
    if not asset:
        raise ValueError('找不到指定存盘动作')
    idx = db.get(Index, aid)
    if not idx:
        raise ValueError('存盘索引尚未初始化，请稍后重试')
    return asset, idx


def _segment(db, idx, sid):
    row = db.scalar(select(Segment).where(Segment.asset_id == idx.asset_id,
                    Segment.generation == idx.generation, Segment.segment_id == sid))
    if not row:
        raise ValueError('当前版本不存在指定片段，请重新查看条目')
    return row


def _overrides(db, ids=None):
    stmt = select(Override).order_by(Override.id)
    if ids is not None:
        stmt = stmt.where(Override.asset_id.in_(ids))
    result = defaultdict(dict)
    for row in db.scalars(stmt):
        # 片段修订绑定原内容和帧区间，重切后绝不按编号误套到另一个动作。
        result[row.asset_id][tuple(row.patch.get('_scope', []))] = row.patch
    return result


def _scope(idx, segment):
    if segment is None:
        return ()
    return (idx.source_sha256, segment.start_frame, segment.end_frame)


def _effective(idx, segment, overrides):
    file_patch = overrides.get((), {})
    base = (segment.analysis if segment is not None else idx.summary if idx else {}) or {}
    info = {'reference_enabled': True, 'preference': 'normal', **base, **file_patch}
    if segment is not None:
        info.update(overrides.get(_scope(idx, segment), {}))
        if file_patch.get('reference_enabled') is False:
            info['reference_enabled'] = False
    info.pop('_scope', None)
    return info


def _brief(asset, idx, info, seg=None):
    out = {'asset_id': asset.id, 'name': asset.name, 'origin': asset.origin,
           'frames': asset.frame_count, 'status': idx.state if idx else 'pending',
           'revision': idx.revision if idx else 0, 'segment_count': (idx.segment_count or 0) if idx else 0}
    for key in ('title', 'category', 'source', 'quality', 'confidence', 'rating', 'tags', 'reference_enabled', 'preference'):
        if key in info:
            out[key] = info[key]
    if seg is not None:
        out.update(segment_id=seg.segment_id, start=seg.start_frame, end=seg.end_frame, kind=seg.kind,
                   side=seg.features.get('side'), parts=seg.features.get('parts', []))
    return out


def asset_summaries(db, asset_ids):
    """资源库展示所需的少量字段，不读权重或图片。"""
    if not asset_ids:
        return {}
    edits = _overrides(db, asset_ids)
    result = {}
    for idx in db.scalars(select(Index).where(Index.asset_id.in_(asset_ids))):
        summary = _effective(idx, None, edits.get(idx.asset_id, {}))
        result[idx.asset_id] = {'status': idx.state, 'revision': idx.revision,
                                'segment_count': idx.segment_count or 0, 'error': idx.error,
                                **{k: summary.get(k) for k in ('tags', 'category', 'quality', 'source', 'reference_enabled')}}
    return result


def _job(j):
    return {'job_id': j.id, 'batch_id': j.batch_id, 'asset_id': j.asset_id, 'status': j.status,
            'mode': j.mode, 'stage': j.stage, 'progress': j.progress, 'attempts': j.attempts, 'error': j.error}


def status(db, args):
    if args.job_id or args.batch_id:
        if args.job_id and args.batch_id:
            raise ValueError('job_id 和 batch_id 只能指定一个')
        jobs = db.scalars(select(Job).where(Job.id == args.job_id if args.job_id else Job.batch_id == args.batch_id)).all()
        if not jobs:
            raise ValueError('未找到分析任务')
        return {'jobs': [_job(j) for j in jobs], 'counts': dict(Counter(j.status for j in jobs))}
    counts = Counter({k: 0 for k in MOTION_INDEX_STATES})
    categories = Counter()
    enabled = segments = 0
    edits = _overrides(db)
    for aid, idx in db.execute(select(VmdAsset.id, Index).outerjoin(Index, VmdAsset.id == Index.asset_id)):
        counts[idx.state if idx else 'pending'] += 1
        segments += (idx.segment_count or 0) if idx else 0
        info = _effective(idx, None, edits.get(aid, {}))
        enabled += int(info['reference_enabled'])
        if info.get('category'):
            categories[info['category']] += 1
    running = db.scalars(select(Job).where(Job.status == 'running').limit(10))
    return {'total_assets': sum(counts.values()), 'total_segments': segments, 'counts': dict(counts),
            'categories': dict(categories), 'reference_enabled': enabled, 'active': [_job(j) for j in running]}


def _matches(args, asset, info, seg):
    if args.reference_enabled is not None and info['reference_enabled'] != args.reference_enabled:
        return False
    if args.category and args.category != info.get('category'):
        return False
    if args.min_quality is not None and (info.get('quality') or 0) < args.min_quality:
        return False
    if args.side and (not seg or args.side != seg.features.get('side')):
        return False
    if args.part and (not seg or not any(args.part in p for p in seg.features.get('parts', []))):
        return False
    labels = [t for k in ('tags', 'style_tags', 'emotion_tags', 'search_terms') for t in info.get(k, [])]
    if not set(args.tags).issubset(labels):
        return False
    if args.query:
        text = ' '.join([asset.name, *labels, *(info.get(k, '') for k in ('title', 'description', 'category'))]).casefold()
        if not all(term in text for term in args.query.casefold().split()):
            return False
    return True


def browse(db, args):
    if args.status and args.status not in MOTION_INDEX_STATES:
        raise ValueError('不支持的分析状态')
    stmt = select(VmdAsset, Index).outerjoin(Index, Index.asset_id == VmdAsset.id)
    if args.status:
        stmt = stmt.where((Index.state == 'pending') | Index.state.is_(None) if args.status == 'pending' else Index.state == args.status)
    if args.origin:
        stmt = stmt.where(VmdAsset.origin == args.origin)
    stmt = stmt.order_by(VmdAsset.created_at.desc(), VmdAsset.id)
    search_segments = args.level == 'segment' or any((args.part, args.side, args.query, args.tags, args.category, args.min_quality))
    items, total = [], 0
    for batch in db.execute(stmt).partitions(100):
        ids = [asset.id for asset, _ in batch]
        edits = _overrides(db, ids)
        by_asset = defaultdict(list)
        if search_segments:
            for seg in db.scalars(select(Segment).join(Index, (Index.asset_id == Segment.asset_id) &
                    (Index.generation == Segment.generation)).where(Segment.asset_id.in_(ids)).order_by(Segment.start_frame)):
                by_asset[seg.asset_id].append(seg)
        for asset, idx in batch:
            overrides = edits.get(asset.id, {})
            candidates = by_asset[asset.id]
            if args.level == 'asset':
                candidates = [None, *candidates]
            for seg in candidates:
                info = _effective(idx, seg, overrides)
                if not _matches(args, asset, info, seg):
                    continue
                if args.offset <= total < args.offset + args.limit:
                    item = _brief(asset, idx, info, seg)
                    if seg and args.level == 'asset':
                        item['matched_segment'] = seg.segment_id
                    items.append(item)
                total += 1
                if args.level == 'asset':
                    break
    return {'items': items, 'total': total, 'offset': args.offset,
            'next_offset': args.offset + len(items) if args.offset + len(items) < total else None}


def inspect(db, args):
    asset, idx = _get(db, args.asset_id)
    seg = _segment(db, idx, args.segment_id) if args.segment_id else None
    edits = _overrides(db, [asset.id]).get(asset.id, {})
    info = _effective(idx, seg, edits)
    result = _brief(asset, idx, info, seg)
    result.update(info=info, automatic=seg.analysis if seg else idx.summary, error=idx.error,
                  bone_count=asset.bone_count, morph_count=asset.morph_count, size_bytes=asset.size_bytes,
                  score_scale='0..100，program 为程序估算，rating 为用户评分', frame_range='[start,end) 原始帧；权重帧号相对片段起点')
    last = db.scalar(select(Job).where(Job.asset_id == asset.id).order_by(Job.created_at.desc()).limit(1))
    result['last_job'] = _job(last) if last else None
    if not seg:
        if args.include_weights:
            raise ValueError('读取权重请指定 segment_id')
        rows = db.scalars(select(Segment).where(Segment.asset_id == asset.id, Segment.generation == idx.generation)
                          .order_by(Segment.start_frame).offset(args.offset).limit(args.limit))
        result['segments'] = [_brief(asset, idx, _effective(idx, s, edits), s) for s in rows]
    else:
        result['features'] = seg.features
        data = records.read_segment(asset.id, idx.generation, seg.segment_id)
        result['warnings'] = data.get('warnings', []) if data else ['权重资料缺失，请重新提取']
        if args.include_weights and data:
            motion = data.get('motion') or {}
            keys = motion.get('keys', [])
            morphs = [(name, point) for name, pts in data.get('morphTracks', {}).items() for point in pts]
            window = slice(args.offset, args.offset + args.limit)
            result.update(motion={**motion, 'keys': keys[window]}, key_count=len(keys),
                          morph_points=morphs[window], morph_point_count=len(morphs), offset=args.offset)
    if args.include_history:
        history = db.scalars(select(Override).where(Override.asset_id == asset.id).order_by(Override.id.desc()).limit(10))
        result['history'] = [{'segment_id': r.segment_id, 'revision': r.revision, 'note': r.note,
                              'patch': {k: v for k, v in r.patch.items() if k != '_scope'}} for r in history]
    return result


def view(db, args):
    _, idx = _get(db, args.asset_id)
    seg = _segment(db, idx, args.segment_id)
    sheet = records.read_sheet(args.asset_id, idx.generation, seg.segment_id)
    if not sheet or len(sheet) > 8 * 1024 * 1024:
        raise ValueError('没有可用的抽帧图，请重新提取')
    return {'asset_id': args.asset_id, 'segment_id': args.segment_id, 'mime_type': 'image/jpeg',
            'image_base64': base64.b64encode(sheet).decode('ascii'), 'sample_frames': seg.features.get('sampleFrames', [])}


def reanalyze(db, args):
    ids = list(dict.fromkeys(args.asset_ids))
    if len(ids) > 1 and not args.dry_run and not args.confirm:
        raise ValueError('批量操作请先 dry_run 预览，用户确认后设置 confirm=true')
    if args.mode not in ('full', 'extract') and (args.simplification or args.segment_frames):
        raise ValueError('仅 full / extract 可修改精简和切片参数')
    if args.focus and args.mode in ('index', 'extract'):
        raise ValueError('当前模式不会请求 AI，不支持 focus')
    opts = args.model_dump(include={'simplification', 'segment_frames', 'focus'}, exclude_defaults=True, exclude_none=True)
    targets = []
    for aid in sorted(ids):
        asset, idx = _get(db, aid)
        if args.mode in ('semantic', 'index') and not idx.segment_count:
            raise ValueError('缺少已提取片段，请先运行 full 或 extract')
        targets.append((asset, idx))
    if args.dry_run:
        return {'dry_run': True, 'mode': args.mode, 'options': opts, 'count': len(ids),
                'targets': [{'asset_id': a.id, 'name': a.name, 'status': idx.state} for a, idx in targets]}
    batch_id, jobs = uuid4().hex, []
    stage = args.mode if args.mode in ('index', 'semantic') else 'extract'
    for asset, idx in targets:
        job = catalog.enqueue(db, asset.id, idx.generation, stage, mode=args.mode, options=opts, batch_id=batch_id)
        if job.status == 'queued':
            idx.state, idx.error = 'queued', None
        jobs.append(_job(job))
    batches = {j['batch_id'] for j in jobs}
    return {'jobs': jobs, 'batch_id': next(iter(batches)) if len(batches) == 1 else None,
            'message': '任务已排队或正在执行；请按 job_id 查询，未代表已完成'}


def edit(db, args):
    patch = args.patch.model_dump(exclude_unset=True)
    clear = set(patch.pop('clear_fields', []))
    if not patch and not clear:
        raise ValueError('未提供修改项')
    if clear - (set(Patch.model_fields) - {'name', 'clear_fields'}) or clear.intersection(patch):
        raise ValueError('清除字段未知或与修改项冲突')
    if 'category' in patch and patch['category'] not in CATEGORIES:
        raise ValueError('分类必须是：' + '、'.join(CATEGORIES))
    if 'name' in patch:
        if args.segment_id or any(c in patch['name'] for c in ('/', '\\', '\x00', '\r', '\n')):
            raise ValueError('仅可为文件指定合法名称')
        patch['name'] = VmdRenameIn(name=patch['name']).name
    count = db.execute(update(Index).where(Index.asset_id == args.asset_id,
                       Index.revision == args.expected_revision).values(revision=Index.revision + 1)).rowcount
    if count != 1:
        raise ValueError('条目不存在或版本已变化，请重新 inspect_storage_vmd 后再修改')
    asset, idx = _get(db, args.asset_id)
    seg = _segment(db, idx, args.segment_id) if args.segment_id else None
    scope = _scope(idx, seg)
    current = _overrides(db, [asset.id]).get(asset.id, {}).get(scope, {}).copy()
    for field in clear:
        current.pop(field, None)
    if 'name' in patch:
        asset.name = patch['name']
    current.update(patch)
    current['_scope'] = list(scope)
    db.add(Override(asset_id=asset.id, segment_id=args.segment_id or '', patch=current,
                    revision=idx.revision, note=args.note))
    db.flush()
    return {'asset_id': asset.id, 'segment_id': args.segment_id, 'revision': idx.revision,
            'name': asset.name, 'changed': sorted(set(patch) | clear), 'cleared': sorted(clear)}


TOOLS = {'get_motion_index_status': (Status, status), 'list_storage_vmd': (Browse, browse),
         'inspect_storage_vmd': (Inspect, inspect), 'view_storage_motion': (View, view),
         'reanalyze_storage_vmd': (Reanalyze, reanalyze), 'update_storage_vmd_info': (Edit, edit)}


def dispatch(tool: str, args: dict) -> dict:
    if tool not in TOOLS:
        raise ValueError('不支持的存盘工具')
    schema, handle = TOOLS[tool]
    try:
        params = schema.model_validate(args)
        with SessionLocal.begin() as db:
            return handle(db, params)
    except ValidationError as exc:
        fields = ', '.join('.'.join(map(str, err['loc'])) for err in exc.errors()[:4])
        raise ValueError('存盘工具参数无效：' + fields[:120]) from None
