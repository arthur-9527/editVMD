"""Pydantic 请求 / 响应模型。

与 ORM 分离：前端只看到这里定义的形状，改表结构不会直接泄漏到 API。

★ 上传接口全部用「JSON + base64」而不是 multipart —— 本机没有
  python-multipart 且装不上（PEP 668 + 网络受限）。前端把 Blob 读成
  ArrayBuffer 再转 base64 即可，链路反而更简单一致。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

Origin = Literal["uploaded", "generated"]


# ---------------------------------------------------------------- 存储


class StorageInfo(BaseModel):
    root: str
    file_count: int
    total_bytes: int
    history_limit: int


# ---------------------------------------------------------------- 模型


class ModelFileEntry(BaseModel):
    rel_path: str
    size: int


class ModelFileIn(BaseModel):
    """上传时单个文件：相对路径 + base64 内容。"""

    rel_path: str
    data_base64: str


class ModelUploadIn(BaseModel):
    """上传 PMX 文件夹：一次性把目录里所有文件传上来（保留相对结构）。

    查重指纹（三者全等才认定为同一模型，命中则复用已有记录、不写盘）：
        pmx_sha256  前端对主 PMX 算的 SHA-256；crypto.subtle 不可用时为空
        size_bytes  全部文件体积之和
        file_count  文件数量
    """

    name: str | None = None
    pmx_file: str | None = Field(default=None, description="主 PMX 的相对路径；缺省取第一个 .pmx")
    files: list[ModelFileIn]
    bone_count: int | None = None
    morph_count: int | None = None
    pmx_sha256: str | None = Field(default=None, description="主 PMX 指纹，用于查重")
    size_bytes: int | None = Field(default=None, description="全部文件体积之和，用于查重")
    file_count: int | None = Field(default=None, description="文件数量，用于查重")


class ModelAssetOut(BaseModel):
    id: str
    name: str
    pmx_file: str
    bone_count: int | None = None
    morph_count: int | None = None
    size_bytes: int
    file_count: int = 0
    created_at: datetime
    # ★ True 表示命中了已有的同指纹记录，服务端没有重复写盘
    reused: bool = False

    model_config = {"from_attributes": True}


class ModelFilesOut(BaseModel):
    id: str
    name: str
    pmx_file: str
    files: list[ModelFileEntry]


# ---------------------------------------------------------------- VMD


class VmdAnalysisOut(BaseModel):
    """资源库列表附带的 L1 分析摘要（`asset_summaries` 的子集）。

    ★ 只有存在索引行时才有值；无索引行的资源为 `None`，前端须兼容缺失。
    """

    status: str
    revision: int
    segment_count: int
    error: str | None = None
    tags: list[str] | None = None
    category: str | None = None
    quality: int | None = None
    source: str | None = None
    reference_enabled: bool | None = None


class VmdAssetOut(BaseModel):
    id: str
    name: str
    origin: Origin
    size_bytes: int
    frame_count: int | None = None
    bone_count: int | None = None
    morph_count: int | None = None
    model_id: str | None = None
    source_asset_id: str | None = None
    created_at: datetime
    # ★ 内容指纹（SHA-256 十六进制）。
    #   前端拿它和「动作库条目上次同步时记下的 savedHash」比对，判断
    #   「L2 动作库 ↔ L3 存盘」是否一致 —— 不一致 / L3 无此文件 → 显示「未存盘」。
    sha256: str | None = None
    # ★ True 表示命中了已有的同 sha256 记录，服务端没有重复写盘
    reused: bool = False
    # ★ L1 分析摘要（列表接口批量附带）；无索引行时为 None
    analysis: VmdAnalysisOut | None = None

    model_config = {"from_attributes": True}


class VmdUploadIn(BaseModel):
    """上传外来 VMD（origin=uploaded）。"""

    name: str | None = None
    data_base64: str
    model_id: str | None = None
    # 客户端可预先算好的 SHA-256（十六进制）；不传则服务端落盘后自行计算
    sha256: str | None = None


class VmdRenameIn(BaseModel):
    """只改名字，**不碰文件内容**。

    ★ 为什么必须单独开一个接口
      `PUT /vmd/{asset_id}` 会重写文件字节；用它做改名等于用「读出来的内容」
      覆盖原文件，一旦前端手里的内容与磁盘上的不一致（例如只加载了可见区间、
      或解析时丢了尾部空段落），改名就会静默截断用户的文件。
      改名只应该动数据库里的 `name` 一列。
    """

    name: str = Field(min_length=1, max_length=255)


class VmdOverwriteIn(BaseModel):
    """原地覆盖系统里已有的 VMD（保持文件身份不变）。

    ★ 为什么不能复用 `VmdSaveIn`
      `save` 按内容 sha256 去重：内容一变就当成新文件、换一个 id，
      原来那条就成了孤儿。而「覆盖」的语义恰恰是「同一个文件被更新」，
      所以这里必须按 asset_id 定位，不走查重。
    """

    data_base64: str
    name: str | None = Field(default=None, max_length=255)
    frame_count: int | None = None
    bone_count: int | None = None
    morph_count: int | None = None
    sha256: str | None = None


class VmdSaveIn(BaseModel):
    """系统生成 VMD（origin=generated）。"""

    name: str = Field(min_length=1, max_length=255)
    data_base64: str
    frame_count: int | None = None
    bone_count: int | None = None
    morph_count: int | None = None
    model_id: str | None = None
    source_asset_id: str | None = None
    # 客户端可预先算好的 SHA-256（十六进制）；不传则服务端落盘后自行计算
    sha256: str | None = None
    # ★ 强制新建：跳过「内容相同就复用已有记录」的查重。
    #   「改名 -> 存盘 = 另存为新文件」时内容可能一字未改，若仍走查重，
    #   服务端会复用旧记录（连名字都是旧的），用户起的新名字就丢了。
    force_new: bool = False


# ---------------------------------------------------------------- 动作库（L2）


LibraryOrigin = Literal["imported", "ai", "mocap"]


class LibraryAssetOut(BaseModel):
    """动作库条目元数据（**不含**动作内容，内容按需 /raw 取）。"""

    id: str
    name: str
    origin: LibraryOrigin
    size_bytes: int
    sha256: str | None = None
    frame_count: int | None = None
    bone_count: int | None = None
    morph_count: int | None = None
    # 来源存盘行（从 L3 导入时记；AI / 动捕生成为空）
    l3_asset_id: str | None = None
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}


class LibraryCreateIn(BaseModel):
    """新建动作库条目（从 L3 导入 / AI 生成 / 动捕生成）。

    ★ 内容就是该动作的**整份 VMD 字节**（base64）；服务端不解析、不合并。
    """

    id: str | None = Field(default=None, description="前端 ClipId；缺省由服务端生成")
    name: str = Field(min_length=1, max_length=255)
    origin: LibraryOrigin = "imported"
    data_base64: str
    l3_asset_id: str | None = None
    # 客户端可预先算好的 SHA-256；不传则服务端算
    sha256: str | None = None


class LibraryUpsertIn(BaseModel):
    """整份替换某条动作库内容（id 已在路径里）。

    ★ 语义：前端改完一条动作，就把它的**全量字节**发过来，服务端覆盖文件 + 更新行。
      不做 diff / 合并 / 关键帧级补丁。
    """

    name: str | None = Field(default=None, max_length=255)
    data_base64: str
    sha256: str | None = None


class LibraryRenameIn(BaseModel):
    """只改动作库条目的名字，**不碰文件字节**。

    ★ 与 `PUT /library/{id}` 的区别（与 L3 的 `VmdRenameIn` 同构）：
      PUT 会重写文件字节；PATCH 只更新 `name` 一列。
      改名不该重写内容 —— 否则等于用「前端手里的内容」覆盖库文件，
      一旦两者有细微差异就是静默截断。
    """

    name: str = Field(min_length=1, max_length=255)


class BlobPutIn(BaseModel):
    """把某一份历史版本正文（整份 VMD 字节）按键存进 blob 区。

    ★ 撤销历史里存的是 `{动作id: sha256}` 引用，正文要靠这里落盘。
      绝大多数正文是「写库文件的副产品」（PUT /library 时已顺手写过），
      但「刚导入、还没落库文件就被编辑」的中间版本只在内存里 ——
      保存历史时用本接口把它们一次补齐。已存在同 sha256 则跳过。
    """

    sha256: str = Field(min_length=64, max_length=64)
    data_base64: str


# ---------------------------------------------------------------- 参考视频（视频 → 动作）

VideoStatus = Literal["queued", "converting", "ready", "failed"]


class VideoUploadIn(BaseModel):
    """上传参考视频（JSON + base64，沿用项目惯例，不依赖 multipart）。"""

    name: str | None = None
    data_base64: str
    # 客户端可选的时长（毫秒），服务端无 ffprobe 时用于展示 / 校验
    duration_ms: int | None = None


class VideoAssetOut(BaseModel):
    reused: bool = False
    id: str
    name: str
    origin: Literal["uploaded", "generated"]
    size_bytes: int
    duration_ms: int | None = None
    frame_count: int | None = None
    status: VideoStatus
    error: str | None = None
    # ★ 转换成功的非致命提示（如表情合并降级原因）；无则 None
    warning: str | None = None
    source_text: str | None = None
    # ★ AI 会话归属：AI 生成的视频记它；参考视频窗口上传的为空。
    session_id: str | None = None
    # ★ 由哪段视频再生成而来（首次生成为空）
    parent_video_id: str | None = None
    vmd_asset_id: str | None = None
    created_at: datetime

    model_config = {"from_attributes": True}


# ---------------------------------------------------------------- 工作区


class HistoryStepIn(BaseModel):
    kind: Literal["past", "future"]
    seq: int
    label: str = ""
    snapshot: dict[str, Any]


class HistoryStepOut(HistoryStepIn):
    model_config = {"from_attributes": True}


class HistoryRef(BaseModel):
    """历史的「身份」：kind + seq。裁剪回报 / 增量游标只需它。"""

    kind: Literal["past", "future"]
    seq: int

    model_config = {"from_attributes": True}


# 增量历史追加
#
# ★ 与「整包 PUT」的区别：这里只提交**本轮新增 / 变化**的步。
#   撤销栈的 (kind, seq) 与内容大多不变，全量重发既费带宽也费写库量；
#   只发 delta，服务端就地 UPSERT（见 workspace.py 的 _upsert_history）。
class HistoryAppendIn(BaseModel):
    """追加 / 更新若干历史步（delta）。

    ★ 两种增量语义（都在这里表达，避免另开接口）
      1) 纯追加 / 覆盖：只给 `steps`，服务端按 (kind, seq) UPSERT。
      2) 从某个下标起整体替换（撤销后重做分支被丢弃、栈被裁剪):
         额外给 `replace_from={"past": 12}` —— 服务端先删该 kind 下
         `seq >= 12` 的行，再写入 `steps` 里属于该 kind 的部分。
         这样「30 步里只有后 3 步变了」时只需发 3 步引用，
         而不是把 60 步引用全量重发。
    """

    steps: list[HistoryStepIn] = Field(default_factory=list)
    # kind → 起始 seq（含）。缺省的 kind 表示「只 UPSERT，不删」。
    replace_from: dict[str, int] = Field(default_factory=dict)


class HistoryAppendOut(BaseModel):
    """追加结果。

    `trimmed` 是被裁出 30 步窗口的 (kind, seq) 列表 —— 前端据此把
    这些步引用到的 blob 从本地缓存 / 后端回收（后端也会自行回收）。
    """

    trimmed: list[HistoryRef] = Field(default_factory=list)
    count: int = 0


class WorkspaceIn(BaseModel):
    data: dict[str, Any]
    active_clip_id: str | None = None
    current_frame: int = 0
    selection: dict[str, Any] = Field(default_factory=dict)
    camera_selected: bool = False
    timeline_mode: Literal["keys", "arrange"] = "keys"
    revision: int = 0
    # ★ 兼容字段：整包保存时仍可一次性带上撤销栈（服务端按 UPSERT 增量写）；
    #   增量路径只带**变化的那几段**，配合 `replace_from` 让服务端砍掉尾部重写。
    #   缺省空 = 不动历史。
    history: list[HistoryStepIn] = Field(default_factory=list)
    # ★ 增量语义：kind → 起始 seq（含）。服务端先删该 kind 下 `seq >= start` 的行，
    #   再写入 `history` 里属于该 kind 的部分。缺省空 = 只 UPSERT、不删。
    replace_from: dict[str, int] = Field(default_factory=dict)


class WorkspaceOut(BaseModel):
    data: dict[str, Any]
    active_clip_id: str | None = None
    current_frame: int
    selection: dict[str, Any]
    camera_selected: bool
    timeline_mode: str
    revision: int
    updated_at: datetime
    history: list[HistoryStepOut] = Field(default_factory=list)
