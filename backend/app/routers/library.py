"""动作库接口（L2）。

与 `routers/assets.py`（L3 存盘）的分工
--------------------------------------
  L3 存盘  `vmd_assets` + storage/vmd/     —— 导入 / 导出边界，所有动作进出系统都过它。
  L2 动作库 `library_assets` + storage/library/ —— 本机编辑缓存，来源有
           「从 L3 导入 / AI 生成 / 动捕生成」，是编辑器日常增删改的对象。

三层/or 分工：
  L1 工程    workspace.data（JSONB）—— 编排 / 视图，本轮不动
  L2 动作库  本文件                     —— 每改完一条就整体替换该动作
  L3 存盘    assets.py                  —— 冷数据，导入导出

★ 更新语义（关键）
  前端改完一条动作，就把该动作的**全量 VMD 字节**发过来，服务端只覆盖文件 +
  更新本行，不做解析 / 合并 / 关键帧级 diff。简单、不会写出半截状态。

★ 与 L3 的文件目录彻底分开
  L2 写 storage/library/<id>.vmd，L3 写 storage/vmd/<id>.vmd —— 两区生命周期
  不同，混在一个目录会让「删动作库」误伤存盘文件。id 都用前端 ClipId / uuid。
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import uuid

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_session
from ..models import LibraryAsset
from ..schemas import (
    BlobPutIn,
    LibraryAssetOut,
    LibraryCreateIn,
    LibraryRenameIn,
    LibraryUpsertIn,
)
from ..storage import (
    blob_exists,
    delete_library_vmd,
    library_rel_path,
    read_blob,
    read_library_vmd,
    write_blob,
    write_library_vmd,
)
from ..vmd_meta import parse_vmd_meta

router = APIRouter(prefix="/api/library", tags=["library"])


def _decode_b64(value: str, what: str) -> bytes:
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(400, f"{what} 不是合法的 base64") from exc


def _out(asset: LibraryAsset) -> LibraryAssetOut:
    return LibraryAssetOut.model_validate(asset)


def _write_file(asset_id: str, data: bytes) -> tuple[str, dict, str]:
    """写动作库文件 + 历史版本 blob，返回 (相对路径, VMD 元信息, sha256)。

    ★ 顺手把同一份字节按内容寻址存进 storage/blobs/<sha256>.vmd（已存在则跳过）。
      历史快照只记 sha256 引用，撤销时走 `GET /api/library/blob/{sha256}` 取回。
      于是 blob 无需前端单独上传，是「写库文件的副产品」，且同内容天然只存一份。
    """
    write_library_vmd(asset_id, data)
    digest = hashlib.sha256(data).hexdigest()
    write_blob(digest, data)
    return library_rel_path(asset_id), parse_vmd_meta(data), digest


# ---------------------------------------------------------------- 读


@router.get("", response_model=list[LibraryAssetOut])
def list_library(session: Session = Depends(get_session)) -> list[LibraryAssetOut]:
    """全部动作库条目（只有元数据；内容按需走 /{id}/raw）。

    前端启动时用它一次性把动作库索引拉进缓存。
    """
    rows = session.scalars(
        select(LibraryAsset).order_by(LibraryAsset.updated_at.desc())
    ).all()
    return [_out(r) for r in rows]


# ★ 必须声明在 `/{asset_id}/raw` 之前：否则 `/blob/<sha>` 的第二段
#   会被 `/{asset_id}/raw` 的 `raw` 字面量挡住（虽实际不会误匹配，但顺序更稳）。
@router.get("/blob/{sha256}")
def library_blob(sha256: str) -> Response:
    """按键取回某个历史版本的动作字节（撤销用）。

    ★ `sha256` 就是内容指纹，相同内容的版本只存一份，所以 30 步历史里
      重复内容不会让磁盘膨胀。
    """
    key = sha256.lower()
    if len(key) != 64 or any(c not in "0123456789abcdef" for c in key):
        raise HTTPException(400, "sha256 格式不合法")
    try:
        data = read_blob(key)
    except FileNotFoundError as exc:
        raise HTTPException(404, "历史版本不存在") from exc
    return Response(content=data, media_type="application/octet-stream")


@router.post("/blob")
def put_blob(payload: BlobPutIn) -> dict:
    """把一份历史版本正文按键存进 blob 区（已存在同 sha256 则跳过）。

    ★ 为什么需要它
      `PUT /library/{id}` 已经会顺手把「当前库版本」的字节存进 blobs，
      但**撤销历史里的中间版本**（被撤销掉的那些）从来不经过库文件 ——
      它们只在前端内存里。保存历史时（`POST /workspace/history` 之前）
      前端用本接口把这些缺失的正文一次补齐，撤销才能按 hash 取回。

    ★ 校验：服务端实算摘要必须与声明一致，防止「键与内容不符」的脏 blob
      被写进去（否则撤销时会取到错误的动作）。
    """
    data = _decode_b64(payload.data_base64, "data_base64")
    if not data:
        raise HTTPException(400, "空数据")
    digest = hashlib.sha256(data).hexdigest()
    if digest != payload.sha256.lower():
        raise HTTPException(400, "sha256 与内容不符")
    existed = blob_exists(digest)
    write_blob(digest, data)  # 幂等：已存在则跳过
    return {"ok": True, "sha256": digest, "existed": existed}


@router.get("/{asset_id}/raw")
def library_raw(asset_id: str, session: Session = Depends(get_session)) -> Response:
    """取某条动作的 VMD 字节。"""
    asset = session.get(LibraryAsset, asset_id)
    if asset is None:
        raise HTTPException(404, "动作不存在")
    try:
        data = read_library_vmd(asset_id)
    except FileNotFoundError as exc:
        raise HTTPException(404, "文件已丢失") from exc
    return Response(content=data, media_type="application/octet-stream")


# ---------------------------------------------------------------- 写


@router.post("", response_model=LibraryAssetOut)
def create_library(
    payload: LibraryCreateIn, session: Session = Depends(get_session)
) -> LibraryAssetOut:
    """新建一条动作库条目（从 L3 导入 / AI 生成 / 动捕生成）。"""
    data = _decode_b64(payload.data_base64, "data_base64")
    if not data:
        raise HTTPException(400, "空数据")

    asset_id = payload.id or uuid.uuid4().hex
    rel_path, meta, digest = _write_file(asset_id, data)

    asset = session.get(LibraryAsset, asset_id)
    if asset is None:
        asset = LibraryAsset(id=asset_id, rel_path=rel_path)
        session.add(asset)
    asset.name = payload.name
    asset.origin = payload.origin
    asset.l3_asset_id = payload.l3_asset_id
    asset.sha256 = digest
    asset.size_bytes = len(data)
    asset.frame_count = meta["frame_count"]
    asset.bone_count = meta["bone_count"]
    asset.morph_count = meta["morph_count"]

    session.commit()
    return _out(asset)


@router.put("/{asset_id}", response_model=LibraryAssetOut)
def upsert_library(
    asset_id: str,
    payload: LibraryUpsertIn,
    session: Session = Depends(get_session),
) -> LibraryAssetOut:
    """**整份替换**某条动作的内容（id 不变）。

    ★ 前端改完一条动作就调它：body 带该动作全量 VMD 字节，服务端覆盖文件 +
    更新本行，不做 diff。id 不在库里则按「新建」处理（首次落盘）。
    """
    data = _decode_b64(payload.data_base64, "data_base64")
    if not data:
        raise HTTPException(400, "空数据")

    rel_path, meta, digest = _write_file(asset_id, data)

    asset = session.get(LibraryAsset, asset_id)
    if asset is None:
        asset = LibraryAsset(id=asset_id, rel_path=rel_path, name=payload.name or asset_id)
        session.add(asset)
    elif payload.name:
        asset.name = payload.name

    # ★ 以服务端实算的 sha256 为准（它同时是 blobs/<sha>.vmd 的文件名）。
    #   前端算出的指纹只用于比对，落库与取 blob 都用这个值，三者必然一致。
    asset.sha256 = digest
    asset.size_bytes = len(data)
    asset.frame_count = meta["frame_count"]
    asset.bone_count = meta["bone_count"]
    asset.morph_count = meta["morph_count"]

    session.commit()
    return _out(asset)


@router.patch("/{asset_id}", response_model=LibraryAssetOut)
def rename_library(
    asset_id: str,
    payload: LibraryRenameIn,
    session: Session = Depends(get_session),
) -> LibraryAssetOut:
    """只改动作库条目的名字，**不碰文件字节**（与 L3 的 `renameVmd` 同构）。

    ★ 为什么不能复用 PUT：PUT 会重写文件内容。改名只该动 `name` 一列，
      否则等于用「前端手里的内容」覆盖库文件。
    """
    asset = session.get(LibraryAsset, asset_id)
    if asset is None:
        raise HTTPException(404, "动作不存在")
    asset.name = payload.name
    session.commit()
    return _out(asset)


@router.delete("/{asset_id}")
def delete_library(asset_id: str, session: Session = Depends(get_session)) -> dict:
    asset = session.get(LibraryAsset, asset_id)
    if asset is None:
        raise HTTPException(404, "动作不存在")
    session.delete(asset)
    session.commit()
    delete_library_vmd(asset_id)
    return {"ok": True}
