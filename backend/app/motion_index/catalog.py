"""L1 分析的任务队列与资产变更跟踪（DB 侧，同步 Session）。

职责
----
* enqueue()      —— 入队一个 (asset, generation) 任务（mode/options 去重，
                     冲突抛 ValueError）；不 commit。
* mark_changed() —— 内容变化（上传 / 保存 / 覆盖）：取消活动任务、升 generation
                     与 revision、失效旧片段，再入队 full；不删 overrides。
* reconcile()    —— 崩溃自愈：running 任务按重试上限回收为 queued/failed；
                     中间态且无在办任务的索引行置 stale；补全历史 VmdAsset
                     缺失索引；version != VERSION 且无活动任务的资料入队。
* remove_asset() —— 删除资产的四张索引表行（不 commit，调用方统一提交）。
* cleanup()      —— 不再遍历删除未知目录（孤儿清理由 records.discard 精确处理）。
* write_segment()/read_segment()/read_sheet() —— 派生文件读写（records 层），
                    write_segment 先落盘再登记 MotionSegmentIndex（UPSERT）。

状态机
------
索引行 state：pending → queued → extracting/analyzing/indexing →
ready/partial/failed/unsupported；内容变化置 stale（重新入队后回 queued）。
任务 status：queued → running → ready/partial/failed/unsupported/cancelled。
"""
from __future__ import annotations

import json

from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from ..models import (
    MOTION_INDEX_STATES,
    MOTION_JOB_STAGES,
    MotionAnalysisJob,
    MotionAssetIndex,
    MotionMetadataOverride,
    MotionSegmentIndex,
    VmdAsset,
)
from . import records

VERSION = records.VERSION  # 派生文件格式版本

MAX_ATTEMPTS = 3           # 任务重试上限（reconcile 回收 running 时用）
_OPEN_STATUSES = ('queued', 'running')
_INTERMEDIATE_STATES = ('extracting', 'analyzing', 'indexing')
_MODES = ('full', 'extract', 'semantic', 'index', 'retry_failed')  # 与 worker._run 一致


def _index_row(session: Session, asset_id: str) -> MotionAssetIndex:
    """取索引行；没有则建一行（generation=0, state=pending）。"""
    row = session.get(MotionAssetIndex, asset_id)
    if row is None:
        row = MotionAssetIndex(asset_id=asset_id, generation=0, state='pending')
        session.add(row)
        session.flush()
    return row


def _has_open_job(session: Session, asset_id: str, generation: int) -> bool:
    return session.scalar(
        select(MotionAnalysisJob.id).where(
            MotionAnalysisJob.asset_id == asset_id,
            MotionAnalysisJob.generation == generation,
            MotionAnalysisJob.status.in_(_OPEN_STATUSES),
        ).limit(1)
    ) is not None


def _norm_options(options: dict | None) -> str:
    """options 的稳定比较键（键序无关）。"""
    return json.dumps(options or {}, sort_keys=True, default=str)


def enqueue(session: Session, asset_id: str, generation: int,
            stage: str = 'extract', *, mode: str = 'full',
            options: dict | None = None, batch_id: str | None = None) -> MotionAnalysisJob:
    """入队任务。

    校验：stage / mode 必须在固定词表内；generation 为非 bool 的非负 int；
    资产必须存在（sha256 取自该行）。
    去重：先锁索引行（与 worker._guard 同锁序的条件更新），同
    (asset_id, generation) 已有 queued/running 任务时，stage 进度可变
    不参与判断；mode/options 相同则复用既有任务，否则视为冲突抛 ValueError。
    不 commit。
    """
    if stage not in MOTION_JOB_STAGES:
        raise ValueError(f'未知 stage：{stage!r}')
    if not isinstance(generation, int) or isinstance(generation, bool) or generation < 0:
        raise ValueError(f'非法 generation：{generation!r}')
    if mode not in _MODES:
        raise ValueError(f'未知 mode：{mode!r}')
    opts = options or {}
    asset = session.get(VmdAsset, asset_id)
    if asset is None:
        raise ValueError(f'资产不存在：{asset_id}')
    sha = asset.sha256

    # 锁住索引行再查活动任务：防止并发入队产生重复 queued 任务
    row = _index_row(session, asset_id)
    session.flush()  # SessionLocal 关闭了 autoflush；先落下覆盖产生的新 generation。
    lock = session.execute(
        update(MotionAssetIndex)
        .where(MotionAssetIndex.asset_id == asset_id, MotionAssetIndex.generation == generation)
        .values(state=MotionAssetIndex.state)
        .execution_options(synchronize_session=False)
    )
    if lock.rowcount != 1:
        raise ValueError('索引版本已变化，请重新查看后再提交任务')

    open_jobs = session.scalars(
        select(MotionAnalysisJob).where(
            MotionAnalysisJob.asset_id == asset_id,
            MotionAnalysisJob.generation == generation,
            MotionAnalysisJob.status.in_(_OPEN_STATUSES),
        )
    ).all()
    for job in open_jobs:
        if job.mode == mode and _norm_options(job.options) == _norm_options(opts):
            return job
    if open_jobs:
        raise ValueError(f'资产 {asset_id} gen {generation} 已有活动任务，mode/options 冲突')

    row.state, row.error = 'queued', None
    job = MotionAnalysisJob(asset_id=asset_id, generation=generation,
                            stage=stage, status='queued', mode=mode,
                            options=opts, source_sha256=sha, batch_id=batch_id)
    session.add(job)
    session.flush()
    return job


def set_state(session: Session, asset_id: str, state: str,
              error: str | None = None) -> MotionAssetIndex:
    """推进索引行状态（worker 进度用）；非法状态抛 ValueError。"""
    if state not in MOTION_INDEX_STATES:
        raise ValueError(f'未知索引状态：{state!r}')
    row = _index_row(session, asset_id)
    row.state = state
    row.error = error
    session.flush()
    return row


def mark_changed(session: Session, asset_id: str) -> MotionAnalysisJob | None:
    """内容变化钩子（上传 / 保存 / 覆盖后调用，与资产写入同事务；不 commit）。

    先 flush 原资产（sha256 等落库），再创建 / 锁索引行：
    * 同 hash 且已有结果（ready/partial）或有活动任务 —— 无需重复排，返回 None。
    * 其余（覆盖必排，即使首个任务未完成）：取消全部活动任务，generation+1、
      revision+1，清 summary / source_sha256 / segment_count，失效全部旧片段，
      排新 full 任务。不删 overrides。
    """
    session.flush()
    row = session.get(MotionAssetIndex, asset_id, with_for_update=True, populate_existing=True)
    if row is None:
        row = MotionAssetIndex(asset_id=asset_id, generation=0, state='pending')
        session.add(row)
        session.flush()
        # 首个任务：generation 保持 0，直接入队
        return enqueue(session, asset_id, 0, mode='full')
    asset = session.get(VmdAsset, asset_id)
    sha = asset.sha256 if asset is not None else None

    if sha and row.source_sha256 == sha and (
        row.state in ('ready', 'partial') or _has_open_job(session, asset_id, row.generation)
    ):
        return None

    # 覆盖：总是取消活动任务（queued / running → cancelled）
    active = session.scalars(
        select(MotionAnalysisJob).where(
            MotionAnalysisJob.asset_id == asset_id,
            MotionAnalysisJob.status.in_(_OPEN_STATUSES),
        )
    ).all()
    if sha and any(job.source_sha256 == sha and job.generation == row.generation for job in active):
        return None
    for job in active:
        job.status = 'cancelled'
        job.error = '素材已变更'

    row.generation += 1
    row.revision += 1
    row.state = 'stale'
    row.summary = {}
    row.source_sha256 = None
    row.segment_count = None

    # 失效全部旧片段（DB 行删除；派生文件由 cleanup / discard 回收）
    session.execute(
        delete(MotionSegmentIndex).where(
            MotionSegmentIndex.asset_id == asset_id,
            MotionSegmentIndex.generation != row.generation,
        )
    )
    return enqueue(session, asset_id, row.generation, mode='full')


def reconcile(session: Session, max_attempts: int = MAX_ATTEMPTS) -> int:
    """崩溃自愈 + 历史补全，返回修复 / 补排的行数。调用方负责 commit。

    attempts 以 worker._claim 的自增为准，这里不再额外 +1，避免重复计数。
    failed / unsupported 是终态：version 过期也不无限重排（内容变化会由
    mark_changed 升 generation 重新触发）。
    """
    fixed = 0
    jobs = session.scalars(
        select(MotionAnalysisJob).where(MotionAnalysisJob.status == 'running')
    ).all()
    for job in jobs:
        if job.attempts < max_attempts:
            job.status = 'queued'
            job.error = '上次运行中断，已重新排队'
        else:
            job.status = 'failed'
            job.error = f'重试 {job.attempts} 次仍失败'
        idx = session.get(MotionAssetIndex, job.asset_id)
        if idx and idx.generation == job.generation:
            idx.state = 'queued' if job.status == 'queued' else idx.summary.get('published_state', 'failed')
            idx.error = job.error
        fixed += 1
    session.flush()

    rows = session.scalars(
        select(MotionAssetIndex).where(MotionAssetIndex.state.in_(_INTERMEDIATE_STATES))
    ).all()
    for row in rows:
        if not _has_open_job(session, row.asset_id, row.generation):
            row.state = 'stale'
            fixed += 1

    # 补全历史 VmdAsset 缺失的索引行，并真正入队（只建行不排队会永远不分析）
    missing = session.scalars(
        select(VmdAsset.id).where(
            VmdAsset.id.not_in(select(MotionAssetIndex.asset_id))
        )
    ).all()
    for asset_id in missing:
        _index_row(session, asset_id)
        enqueue(session, asset_id, 0, mode='full')
        fixed += 1

    # version != VERSION 的已发布资料：无活跃任务且非终态时入队重析
    outdated = session.scalars(
        select(MotionAssetIndex).where((MotionAssetIndex.version != VERSION) |
                                        MotionAssetIndex.state.in_(('stale', 'pending', 'queued')))
    ).all()
    for row in outdated:
        if row.state in ('failed', 'unsupported'):
            continue  # 终态：不无限重排
        if _has_open_job(session, row.asset_id, row.generation):
            continue
        enqueue(session, row.asset_id, row.generation, mode='full')
        fixed += 1

    if fixed:
        session.flush()
    return fixed


def remove_asset(session: Session, asset_id: str) -> None:
    """删除该资产的四张索引表行（不 commit；派生文件由 cleanup 回收）。"""
    for model in (MotionSegmentIndex, MotionAnalysisJob,
                  MotionMetadataOverride, MotionAssetIndex):
        session.execute(delete(model).where(model.asset_id == asset_id))


def cleanup(session: Session) -> int:
    """回收孤儿派生目录。

    ★ 不遍历 storage 删除未知目录：只处理「DB 里有资产行、但派生目录已不在」
    之外不做任何猜测性删除；孤儿目录的精确清理由 records.discard(asset_id)
    在删除资产时调用。返回 0（保留签名兼容）。
    """
    return 0


def write_segment(session: Session, asset_id: str, generation: int,
                  segment_id: str, segment: dict,
                  sheet: bytes | None) -> MotionSegmentIndex:
    """先原子落盘 JSON/JPEG，再 UPSERT 段行（文件失败则不留 DB 行）。"""
    json_rel, sheet_rel = records.write_segment(
        asset_id, generation, segment_id, segment, sheet)
    row = session.scalars(
        select(MotionSegmentIndex).where(
            MotionSegmentIndex.asset_id == asset_id,
            MotionSegmentIndex.generation == generation,
            MotionSegmentIndex.segment_id == segment_id,
        )
    ).first()
    if row is None:
        row = MotionSegmentIndex(asset_id=asset_id, generation=generation,
                                 segment_id=segment_id)
        session.add(row)
    row.start_frame = int(segment.get('start', 0))
    row.end_frame = int(segment.get('end', 0))
    row.kind = str(segment.get('kind', ''))
    row.features = dict(segment.get('features') or {})
    row.json_rel_path = json_rel
    row.sheet_rel_path = sheet_rel
    session.flush()
    return row


def read_segment(asset_id: str, generation: int, segment_id: str) -> dict | None:
    """读段 JSON；未生成返回 None（调用方回落基础元数据）。"""
    return records.read_segment(asset_id, generation, segment_id)


def read_sheet(asset_id: str, generation: int, segment_id: str) -> bytes | None:
    """读九宫格 JPEG；未生成返回 None。"""
    return records.read_sheet(asset_id, generation, segment_id)


__all__ = [
    'VERSION', 'MAX_ATTEMPTS', 'enqueue', 'set_state', 'mark_changed',
    'reconcile', 'remove_asset', 'cleanup', 'write_segment',
    'read_segment', 'read_sheet',
]