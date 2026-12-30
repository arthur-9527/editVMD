"""ORM 模型：资源（模型 / VMD）+ 单份工作区 + 撤销栈。

设计要点
--------
* 资源的**文件本体**在 storage/ 下，DB 只存元数据与相对路径；
  `manifest` 记录目录里每个文件的相对路径与大小，供前端「导入」时逐个拉取。
* `origin` 只有两种：`uploaded`（外来的）/ `generated`（系统生成的）。
  「导入」对两者一视同仁 —— 这正是把「上传」与「导入」分开的落点。
* 工作区是**单份**的（id 恒为 'current'），断点继续只围绕它，
  不需要多工程列表。
* 撤销栈以 JSON 快照保存在 `history_steps`，服务端按 history_limit 裁剪。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    JSON,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from .db import Base

# SQLite 需要 INTEGER PRIMARY KEY 才能自动递增；PostgreSQL 继续使用 BIGINT。
BIGINT_PK = BigInteger().with_variant(Integer, "sqlite")
# 保持 Web/PostgreSQL 版本原有 JSONB 语义，desktop/SQLite 使用 JSON。
JSON_TYPE = JSON().with_variant(JSONB, "postgresql")


def _uuid() -> str:
    return uuid.uuid4().hex


def _now() -> datetime:
    return datetime.now(timezone.utc)


# ---------------------------------------------------------------- 模型资源


class ModelAsset(Base):
    """上传的 PMX 模型（含贴图目录）。"""

    __tablename__ = "models"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=_uuid)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    # storage/models/<id>
    dir: Mapped[str] = mapped_column(String(512), nullable=False)
    # 主 PMX 的**相对**路径（相对 dir），例如 "初音ミク.pmx"
    pmx_file: Mapped[str] = mapped_column(String(512), nullable=False)
    # [{ "rel_path": "...", "size": 123 }, ...]
    manifest: Mapped[list] = mapped_column(JSON_TYPE, nullable=False, default=list)
    bone_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    morph_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)


# ---------------------------------------------------------------- VMD 资源


class VmdAsset(Base):
    """一份 VMD。

    `origin`:
        uploaded  —— 用户从外部上传
        generated —— 编辑器「保存到系统」生成的
    """

    __tablename__ = "vmd_assets"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=_uuid)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    origin: Mapped[str] = mapped_column(String(16), nullable=False, default="uploaded")
    # storage/vmd/<id>.vmd 的相对路径（相对 storage 根）
    rel_path: Mapped[str] = mapped_column(String(512), nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    frame_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    bone_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    morph_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 关联模型（可空）：导入模型后可把 VMD 挂到它下面做过滤
    model_id: Mapped[str | None] = mapped_column(
        String(32), ForeignKey("models.id", ondelete="SET NULL"), nullable=True
    )
    # 生成物的来源（例如从哪个 VMD 派生的）；上传物为空
    source_asset_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)

    __table_args__ = (Index("ix_vmd_origin", "origin"),)


# ---------------------------------------------------------------- 动作库（L2）


class LibraryAsset(Base):
    """动作库（L2）里的一条动作。

    与 `VmdAsset`（L3 存盘）的分工
    -----------------------------
      L2 动作库是本机的**编辑缓存**：来源有「从 L3 导入 / AI 生成 / 动捕生成」，
        是编辑器日常增删改的对象。
      L3 存盘是**导入导出边界**：所有动作要进 / 出系统都必须经过它。

    两者生命周期不同，故**分表、分目录**，不共用一张表：
      L2 文件落 storage/library/<id>.vmd
      L3 文件落 storage/vmd/<id>.vmd

    更新语义：前端改完一条动作，就把该动作的**全量字节**整体替换过来
    （`PUT /api/library/{id}`），服务端只覆盖文件 + 更新本行，不做解析 / 合并。
    """

    __tablename__ = "library_assets"

    # 前端 ClipId（随动作库条目走；整份替换时 id 不变）
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    # 来源：imported（从 L3 导入）/ ai（AI 生成）/ mocap（动捕生成）
    origin: Mapped[str] = mapped_column(String(16), nullable=False, default="imported")
    # storage/library/<id>.vmd（相对 storage 根）
    rel_path: Mapped[str] = mapped_column(String(512), nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    frame_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    bone_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    morph_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # 来源存盘行（从 L3 导入时记；AI / 动捕生成为空）
    l3_asset_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_now, onupdate=_now, nullable=False
    )

    __table_args__ = (Index("ix_library_updated", "updated_at"),)


# ---------------------------------------------------------------- 视频资源（参考视频 → 动作）


class VideoAsset(Base):
    """一份参考视频（用户上传 或 AI 生成）。

    ★ 与 VMD 的关系在语义上是 **1:1**：一个视频只生成一次动作。
      生成物只进「动作库（L2）」，旁挂在媒体旁边（capture/actions 或会话目录里），
      **不建 VmdAsset**，所以 `vmd_asset_id` 恒为 null（字段保留兼容旧数据）。

    status:
        queued      —— 刚上传 / 用户删掉了动作，等待生成
        converting  —— 正在动捕 + 转换
        ready       —— 已生成动作（旁挂文件存在）
        failed      —— 生成失败（error 记录原因）

    origin:
        uploaded  —— 参考视频窗口上传
        generated —— 能力1（文本→动作）由 MiniMax i2v 生成
    """

    __tablename__ = "video_assets"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=_uuid)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    origin: Mapped[str] = mapped_column(String(16), nullable=False, default="uploaded")
    # storage/media/capture/videos/<id>.mp4 或 ai_workspace/<sid>/ai_videos/<id>.mp4
    # （相对 storage 根）
    rel_path: Mapped[str] = mapped_column(String(512), nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    frame_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="queued")
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    # ★ 转换成功的**非致命**提示（如表情合并降级原因），pipeline 产出、
    #   随 VideoAssetOut 回传前端；失败 / 重转 / 丢弃 / 自愈重置时清空。
    warning: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 能力1 的原始文本（参考视频为空）
    source_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    # ★ 归属会话：AI 会话生成的视频记它；参考视频窗口上传的为空。
    #   删除会话时按它清理视频（文件在 ai_workspace/<session_id>/ai_videos 下）。
    session_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # ★ 再生成的来源视频：从哪段视频派生而来（首次生成为空）。
    parent_video_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # ★ 一视频一 VMD：生成成功后指向 vmd_assets.id；UNIQUE 防止二次生成
    vmd_asset_id: Mapped[str | None] = mapped_column(
        String(32), ForeignKey("vmd_assets.id", ondelete="SET NULL"), nullable=True, unique=True
    )
    sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)

    __table_args__ = (
        Index("ix_video_status", "status"),
        Index("ix_video_session", "session_id"),
    )


# ---------------------------------------------------------------- 工作区


class Workspace(Base):
    """单份工作区（断点继续）。

    id 恒为 'current'。`data` 是前端 Project 的 JSON，
    另存若干「视图状态」字段，恢复时可精确定位到上次离开的画面。
    """

    __tablename__ = "workspace"

    id: Mapped[str] = mapped_column(String(16), primary_key=True, default="current")
    data: Mapped[dict] = mapped_column(JSON_TYPE, nullable=False)
    active_clip_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    current_frame: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    selection: Mapped[dict] = mapped_column(JSON_TYPE, nullable=False, default=dict)
    camera_selected: Mapped[bool] = mapped_column(default=False, nullable=False)
    timeline_mode: Mapped[str] = mapped_column(String(16), nullable=False, default="keys")
    # 客户端单调递增的版本号：防乱序覆盖
    revision: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_now, onupdate=_now, nullable=False
    )


class HistoryStep(Base):
    """撤销 / 重做快照。

    kind:
        past   —— 变更前的快照
        future —— 重做栈
    `snapshot` 结构由前端定义：{clip, project, model, label}
    """

    __tablename__ = "history_steps"

    id: Mapped[int] = mapped_column(BIGINT_PK, primary_key=True, autoincrement=True)
    kind: Mapped[str] = mapped_column(String(8), nullable=False)
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    label: Mapped[str] = mapped_column(Text, nullable=False, default="")
    snapshot: Mapped[dict] = mapped_column(JSON_TYPE, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)

    __table_args__ = (
        Index("ix_history_kind_seq", "kind", "seq"),
        # ★ 唯一约束：让写入可以走 `ON CONFLICT (kind, seq) DO UPDATE`（UPSERT），
        #   只覆盖变的那几步，不必每次保存都 DELETE 全表再逐条重插。
        #   名字与 migrations.py v5 里的 CREATE UNIQUE INDEX 保持一致。
        Index("uq_history_kind_seq", "kind", "seq", unique=True),
    )


# ---------------------------------------------------------------- AI 会话（镜像层）
#
# 真值仍是 SDK 自己写的 JSONL（claude CLI 的 ~/.claude/projects/<cwd>/<id>.jsonl），
# `resume` 读的也是它。下面两张表只是**只读镜像 + 元信息**，用于：
#   * 历史列表 / 分页 / 搜索（JSONL 做不到）
#   * 自定义标题（JSONL 里改不了）
#   * 软删除（可撤销）
# 因此：写入失败绝不阻断对话（store.py 内全部 try/except）。


class AiSession(Base):
    """一个 AI 会话的元信息（session_id 即 SDK 的 UUID）。"""

    __tablename__ = "ai_sessions"

    # 应用层 id（前端看到的 key；resume 必须用 sdk_session_id）
    session_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    # SDK 回传的真实 UUID（JSONL 文件名 / resume 参数）；首轮结束前为空
    sdk_session_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # 自定义标题；为空时前端回落到 first_prompt
    title: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # 末条助手回复的摘要（前端列表副标题用）
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 首条用户消息（默认标题来源：前 30 字）
    first_prompt: Mapped[str | None] = mapped_column(Text, nullable=True)
    # 记录 cwd 与 model：resume 时必须对得上
    cwd: Mapped[str | None] = mapped_column(String(512), nullable=True)
    model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    message_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    total_turns: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    total_cost_usd: Mapped[float] = mapped_column(nullable=False, default=0.0)
    # 软删除：False 表示已删除（可从历史面板彻底清掉）
    is_active: Mapped[bool] = mapped_column(nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_now, onupdate=_now, nullable=False
    )

    __table_args__ = (
        Index("ix_ai_sessions_active_updated", "is_active", "updated_at"),
    )


class AiMessage(Base):
    """一条消息 / 内容块（按 type 区分粒度，对齐参考项目）。

    type:
        user         —— 用户原文
        assistant    —— 助手最终文本
        thinking     —— 思考片段（仅并入 raw，前端折叠；默认不单独建行）
        tool_use     —— {tool, input, id}
        tool_result  —— {tool, tool_use_id, result}
    `raw` 存完整结构（用户消息这里放 {user_text, editor_context}）。
    """

    __tablename__ = "ai_messages"

    id: Mapped[int] = mapped_column(BIGINT_PK, primary_key=True, autoincrement=True)
    session_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("ai_sessions.session_id", ondelete="CASCADE"), nullable=False
    )
    uuid: Mapped[str | None] = mapped_column(String(64), nullable=True)
    type: Mapped[str] = mapped_column(String(16), nullable=False)
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False, default="")
    raw: Mapped[dict | None] = mapped_column(JSON_TYPE, nullable=True)
    turn_index: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)

    __table_args__ = (
        Index("ix_ai_messages_session_created", "session_id", "created_at"),
    )


# ---------------------------------------------------------------- L1 动作离线分析索引
#
# ★ 四张新表全部由 `create_all` 建出（不 ALTER 任何既有表）。
#   派生文件落 storage/motion_index/<asset_id>/<generation>/，DB 只存状态与
#   相对路径；写入顺序永远是「先文件后 DB」，失败不留脏行。

MOTION_INDEX_STATES = (
    "pending", "queued", "extracting", "analyzing", "indexing",
    "ready", "partial", "failed", "unsupported", "stale",
)
MOTION_JOB_STAGES = ("extract", "semantic", "index")
MOTION_JOB_STATUSES = ("queued", "running", "ready", "partial", "failed", "unsupported", "cancelled")


class MotionAssetIndex(Base):
    """一份 VMD 的 L1 分析索引状态（与 `VmdAsset` 1:1）。

    state 取值见 MOTION_INDEX_STATES；`generation` 随内容变化自增，
    派生文件按 generation 分目录，旧 generation 的文件由 cleanup 回收。
    `source_sha256` 是最近一次成功分析时的内容哈希（去重 / stale 判定依据）。
    """

    __tablename__ = "motion_asset_index"

    asset_id: Mapped[str] = mapped_column(
        String(32), ForeignKey("vmd_assets.id", ondelete="CASCADE"), primary_key=True
    )
    generation: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    state: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    source_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    summary: Mapped[dict] = mapped_column(JSON_TYPE, nullable=False, default=dict)
    segment_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_now, onupdate=_now, nullable=False
    )


class MotionSegmentIndex(Base):
    """一条已分析段的元信息（段本体 JSON / JPEG 在磁盘，这里只存指针）。

    segment_id 形如 's0001'；(asset_id, generation, segment_id) 唯一，
    重跑同一 generation 时按该键覆盖（UPSERT），不产生重复行。
    """

    __tablename__ = "motion_segment_index"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=_uuid)
    asset_id: Mapped[str] = mapped_column(
        String(32), ForeignKey("vmd_assets.id", ondelete="CASCADE"), nullable=False
    )
    generation: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    segment_id: Mapped[str] = mapped_column(String(16), nullable=False)
    start_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    end_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    features: Mapped[dict] = mapped_column(JSON_TYPE, nullable=False, default=dict)
    analysis: Mapped[dict] = mapped_column(JSON_TYPE, nullable=False, default=dict)
    search_text: Mapped[str] = mapped_column(Text, nullable=False, default="")
    # 相对 storage 根：motion_index/<asset_id>/<generation>/<segment_id>.{json,jpg}
    json_rel_path: Mapped[str] = mapped_column(String(512), nullable=False)
    sheet_rel_path: Mapped[str] = mapped_column(String(512), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)

    __table_args__ = (
        UniqueConstraint("asset_id", "generation", "segment_id", name="uq_motion_segment"),
        Index("ix_motion_segment_asset", "asset_id", "generation"),
    )


class MotionAnalysisJob(Base):
    """分析任务队列（一行 = 一个 (asset, generation, stage) 任务）。

    status 取值见 MOTION_JOB_STATUSES；stage 见 MOTION_JOB_STAGES。
    `attempts` 支持重试上限；reconcile() 把崩溃遗留的 running 任务回收。
    """

    __tablename__ = "motion_analysis_jobs"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=_uuid)
    asset_id: Mapped[str] = mapped_column(
        String(32), ForeignKey("vmd_assets.id", ondelete="CASCADE"), nullable=False
    )
    generation: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    stage: Mapped[str] = mapped_column(String(16), nullable=False, default="extract")
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="queued")
    mode: Mapped[str] = mapped_column(String(16), nullable=False, default="full")
    options: Mapped[dict] = mapped_column(JSON_TYPE, nullable=False, default=dict)
    progress: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    batch_id: Mapped[str] = mapped_column(String(32), nullable=False, default=_uuid)
    source_sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_now, onupdate=_now, nullable=False
    )

    __table_args__ = (
        Index("ix_motion_job_status", "status"),
        Index("ix_motion_job_asset", "asset_id", "generation"),
        Index("ix_motion_job_batch", "batch_id"),
    )


class MotionMetadataOverride(Base):
    """用户元数据覆盖：**历史追加**，无唯一约束（同一 (asset, segment) 可多条）。

    segment_id 为空串表示整份覆盖；读取时按 created_at 取最新一条。
    """

    __tablename__ = "motion_metadata_overrides"

    id: Mapped[int] = mapped_column(BIGINT_PK, primary_key=True, autoincrement=True)
    asset_id: Mapped[str] = mapped_column(
        String(32), ForeignKey("vmd_assets.id", ondelete="CASCADE"), nullable=False
    )
    segment_id: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    patch: Mapped[dict] = mapped_column(JSON_TYPE, nullable=False)
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)

    __table_args__ = (
        Index("ix_motion_override_asset", "asset_id"),
    )
