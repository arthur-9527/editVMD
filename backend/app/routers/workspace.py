"""工作区接口：单份工程的断点继续（含撤销 / 重做快照）。

设计
----
* 工作区只有一行（id='current'）。
* `PUT` 保存工程结构 + 视图状态：前端带上客户端单调递增的 `revision`；
  服务端若发现库里的 revision 更大，说明是**乱序到达的旧请求**，直接丢弃，
  避免把新状态盖回旧状态。
* **历史与工程分离**：
    - `PUT /workspace`        只写工程结构 + UI 态（`history` 字段仅作兼容，
                              带上时按 UPSERT 增量写）。
    - `POST /workspace/history` 增量追加 / 更新若干步（delta），服务端裁剪。
    - `GET /workspace/history?since=seq` 只增量拉取。
* 历史快照只存**引用**（library 条目带 `clipHash`，不再内嵌整份关键帧），
  正文按内容寻址落在 `storage/blobs/<sha256>.vmd`（见 routers/library.py）。
  于是 30 步历史的写库量、传输量都从「每步一份全量 VMD」降到「每步几 KB 引用」。
* 步数按 `settings.history_limit`（默认 30）裁剪 —— 导入 PMX / 导入 VMD 也入栈，
  所以裁剪发生在服务端，前端不需要自己算。裁剪后回收不再被引用的 blob。
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, Query
from sqlalchemy import delete, select, tuple_, insert
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from ..db import engine
from sqlalchemy.orm import Session

from ..config import settings
from ..db import get_session
from ..models import HistoryStep, LibraryAsset, Workspace
from ..schemas import (
    HistoryAppendIn,
    HistoryAppendOut,
    HistoryRef,
    HistoryStepOut,
    WorkspaceIn,
    WorkspaceOut,
)
from ..storage import delete_blob

router = APIRouter(prefix="/api/workspace", tags=["workspace"])

_WORKSPACE_ID = "current"


def _load_history(session: Session) -> list[HistoryStep]:
    return list(
        session.scalars(
            select(HistoryStep).order_by(HistoryStep.kind, HistoryStep.seq)
        ).all()
    )


def _to_out(workspace: Workspace, history: list[HistoryStep]) -> WorkspaceOut:
    return WorkspaceOut(
        data=workspace.data,
        active_clip_id=workspace.active_clip_id,
        current_frame=workspace.current_frame,
        selection=workspace.selection or {},
        camera_selected=workspace.camera_selected,
        timeline_mode=workspace.timeline_mode,
        revision=workspace.revision,
        updated_at=workspace.updated_at,
        history=[
            HistoryStepOut(kind=h.kind, seq=h.seq, label=h.label, snapshot=h.snapshot)
            for h in history
        ],
    )


# ---------------------------------------------------------------- blob 回收


def _collect_hashes(root: Any) -> set[str]:
    """从任意嵌套结构里递归收集所有 `clipHash` 值。

    ★ 历史快照只存「引用」（library 条目带 clipHash，不再内嵌 clip 正文），
      所以按键名 `clipHash` 递归即可拿到该步用到的全部历史版本。
      用于 blob 回收：仍在 30 步窗口内被引用的 blob 必须保活。
    """
    found: set[str] = set()
    stack: list[Any] = [root]
    while stack:
        cur = stack.pop()
        if isinstance(cur, dict):
            for key, value in cur.items():
                if key == "clipHash" and isinstance(value, str) and value:
                    found.add(value)
                elif isinstance(value, (dict, list)):
                    stack.append(value)
        elif isinstance(cur, list):
            stack.extend(v for v in cur if isinstance(v, (dict, list)))
    return found


def _referenced_hashes(session: Session) -> set[str]:
    """仍然「活着」的 clipHash 并集。

    ★ 三类引用都要算
      ① 全部历史步的 snapshot（30 步窗口内，撤销要用）；
      ② 当前工程 `workspace.data`（库条目的**当前版本**，GET /library/blob
         也要能取到 —— 否则「当前版本 = 最后一步」这一常见情形会被误删）；
      ③ 动作库索引 `library_assets.sha256`（每条动作磁盘上那一版）。
    少算任何一类，都会出现「撤销到某一版时 404」。
    """
    refs: set[str] = set()
    for step in _load_history(session):
        refs |= _collect_hashes(step.snapshot)
    workspace = session.get(Workspace, _WORKSPACE_ID)
    if workspace is not None:
        refs |= _collect_hashes(workspace.data)
    for sha in session.scalars(select(LibraryAsset.sha256)).all():
        if sha:
            refs.add(sha)
    return refs


def _gc_blobs(session: Session) -> int:
    """回收不再被任何历史步引用的 blob，返回删除数量。

    ★ 只在「历史被裁剪」之后调用：被裁出 30 步窗口、且没有任何仍在窗口内的
      步引用同一内容的历史版本，才是真正的孤儿。
      内容寻址意味着一个 blob 常被多步共享，必须按并集判断，不能删一步就删 blob。
    """
    referenced = _referenced_hashes(session)
    blobs_dir = settings.blobs_dir
    if not blobs_dir.exists():
        return 0
    removed = 0
    for path in blobs_dir.glob("*.vmd"):
        sha = path.stem
        if sha not in referenced:
            delete_blob(sha)
            removed += 1
    return removed


# ---------------------------------------------------------------- 读


@router.get("", response_model=WorkspaceOut | None)
def get_workspace(session: Session = Depends(get_session)) -> WorkspaceOut | None:
    workspace = session.get(Workspace, _WORKSPACE_ID)
    if workspace is None:
        return None
    return _to_out(workspace, _load_history(session))


@router.get("/history", response_model=list[HistoryStepOut])
def get_history(
    since: int = Query(default=-1, description="只返回 seq > since 的步；-1 = 全量"),
    session: Session = Depends(get_session),
) -> list[HistoryStepOut]:
    """增量拉取历史步（刷新 / 多标签同步用）。

    ★ 客户端本地已有前 `since` 步时只补增量，避免每次刷新都把 30 份快照全量重下。
    """
    steps = _load_history(session)
    if since >= 0:
        steps = [s for s in steps if s.seq > since]
    return [
        HistoryStepOut(kind=s.kind, seq=s.seq, label=s.label, snapshot=s.snapshot)
        for s in steps
    ]


# ---------------------------------------------------------------- 写


@router.put("", response_model=WorkspaceOut)
def put_workspace(payload: WorkspaceIn, session: Session = Depends(get_session)) -> WorkspaceOut:
    workspace = session.get(Workspace, _WORKSPACE_ID)

    # 乱序请求保护：客户端 revision 必须不小于库里的
    if workspace is not None and payload.revision < workspace.revision:
        return _to_out(workspace, _load_history(session))

    if workspace is None:
        workspace = Workspace(id=_WORKSPACE_ID)
        session.add(workspace)

    workspace.data = payload.data
    workspace.active_clip_id = payload.active_clip_id
    workspace.current_frame = payload.current_frame
    workspace.selection = payload.selection
    workspace.camera_selected = payload.camera_selected
    workspace.timeline_mode = payload.timeline_mode
    workspace.revision = payload.revision
    workspace.updated_at = datetime.now(timezone.utc)

    # ★ 增量写历史：只覆盖变的那几步，不再「DELETE 全表 + 逐条重插」。
    #   旧实现每次保存都要重写整份撤销栈（曾达 ~92MB 写库量），而实际上
    #   绝大多数步的 (kind, seq) 与内容都没变。
    #   现在：UPsert 本次带来的步 → 删掉本轮已不存在的 (kind, seq)。
    #   ★ 若 payload 没带 history（增量路径），则**不动**库里的历史。
    # ★ 只要带了历史（新增的步）或截断指令（replace_from），就动历史表。
    #   只带 replace_from 也合法：撤销后 future 变短、本次没有新步要写。
    if payload.history or payload.replace_from:
        trimmed = _trim_history(payload.history)
        removed = _upsert_history(session, trimmed, payload.replace_from)
        # 兜底：库历史可能因多次增量累积超过上限，这里统一裁一次
        removed += _enforce_limit(session)
        session.flush()
        if removed:
            _gc_blobs(session)

    session.commit()
    return _to_out(workspace, _load_history(session))


@router.post("/history", response_model=HistoryAppendOut)
def append_history(
    payload: HistoryAppendIn, session: Session = Depends(get_session)
) -> HistoryAppendOut:
    """增量追加 / 更新历史步，并裁剪到 `history_limit`。

    ★ 只收 delta：客户端把「新产生的步」和「被改写的步」发来即可；
      返回 `trimmed`（被裁出窗口的 kind+seq）供前端提示 / 清理本地缓存。
      服务端也会顺手回收不再被任何步引用的 blob。
    """
    before = {(s.kind, s.seq) for s in _load_history(session)}

    trimmed_in = _trim_history(payload.steps)
    _upsert_history(session, trimmed_in, payload.replace_from)
    _enforce_limit(session)
    session.flush()

    after = _load_history(session)
    after_keys = {(s.kind, s.seq) for s in after}
    removed = [HistoryRef(kind=k, seq=q) for (k, q) in before - after_keys]
    if removed:
        _gc_blobs(session)

    session.commit()
    return HistoryAppendOut(trimmed=removed, count=len(after))


@router.delete("")
def clear_workspace(session: Session = Depends(get_session)) -> dict:
    workspace = session.get(Workspace, _WORKSPACE_ID)
    if workspace is not None:
        session.delete(workspace)
    session.execute(delete(HistoryStep))
    session.commit()
    # 历史清空 → 所有 blob 都成了孤儿，一并回收
    _gc_blobs(session)
    return {"ok": True}


def _upsert_history(
    session: Session, steps, replace_from: dict[str, int] | None = None
) -> int:
    """把本次历史写进库，只动变化的行；返回**删除**的行数。

    1) 若给了 `replace_from`（kind → 起始 seq，含）：先删掉该 kind 下
       `seq >= start` 的行。用于「撤销后重做分支被丢弃 / 栈被裁剪」——
       只发变化的尾部若干步，而不是整栈全量重发。
    2) `INSERT ... ON CONFLICT (kind, seq) DO UPDATE`：已存在的步就地更新，
       不存在的新建。
    3) 对**没有**出现在 `replace_from` 里的 kind，删掉「库里有、本次没带」的
       行（整包兼容路径：撤销后 future 变短 / 超出 history_limit 被裁）。

    ★ 依赖 `history_steps` 上的 UNIQUE(kind, seq)（见 migrations.py v5）。
    """
    deleted = 0
    touched = set((replace_from or {}).keys())

    if replace_from:
        for kind, start in replace_from.items():
            deleted += (
                session.query(HistoryStep)
                .filter(HistoryStep.kind == kind, HistoryStep.seq >= start)
                .delete(synchronize_session=False)
            )
        session.flush()

    wanted = {(s.kind, s.seq) for s in steps}

    if steps:
        rows = [
            {"kind": s.kind, "seq": s.seq, "label": s.label, "snapshot": s.snapshot}
            for s in steps
        ]
        insert_fn = sqlite_insert if engine.dialect.name == "sqlite" else pg_insert
        stmt = insert_fn(HistoryStep).values(rows)
        stmt = stmt.on_conflict_do_update(
            index_elements=["kind", "seq"],
            set_={"label": stmt.excluded.label, "snapshot": stmt.excluded.snapshot},
        )
        session.execute(stmt)

    # 只兜底处理「本请求没显式替换」的 kind —— 显式替换的尾部已按 replace_from 删净
    existing = session.execute(select(HistoryStep.kind, HistoryStep.seq)).all()
    stale = [
        (k, q) for (k, q) in existing if (k, q) not in wanted and k not in touched
    ]
    if stale:
        session.execute(
            delete(HistoryStep).where(
                tuple_(HistoryStep.kind, HistoryStep.seq).in_(stale)
            )
        )
        deleted += len(stale)
    return deleted


def _enforce_limit(session: Session) -> int:
    """库里的历史若超过 `history_limit`，删掉最旧的（**兜底**）。

    `_trim_history` 只裁「本次请求带来的步」，但增量累积 + 多次只发尾部时，
    库里仍可能超出上限（例如客户端漏发一次截断）。这里按 kind 各裁一次，
    保证「最多 30 步」这条硬约束落在服务端，不依赖客户端老实。

    ★ 保留 `seq` 最大的若干条 —— 越新越可能被撤销到。
    """
    limit = max(1, settings.history_limit)
    deleted = 0
    for kind in ("past", "future"):
        seqs = list(
            session.scalars(
                select(HistoryStep.seq)
                .where(HistoryStep.kind == kind)
                .order_by(HistoryStep.seq.desc())
            ).all()
        )
        stale = seqs[limit:]
        if stale:
            session.execute(
                delete(HistoryStep).where(
                    HistoryStep.kind == kind, HistoryStep.seq.in_(stale)
                )
            )
            deleted += len(stale)
    return deleted


def _trim_history(steps):
    """限制每一步 kind 最多保留 history_limit 条（保留**最新**的）。"""
    limit = max(1, settings.history_limit)
    by_kind: dict[str, list] = {"past": [], "future": []}
    for step in steps:
        by_kind.setdefault(step.kind, []).append(step)
    kept = []
    for kind, rows in by_kind.items():
        rows = sorted(rows, key=lambda s: s.seq)
        kept.extend(rows[-limit:])
    return kept
