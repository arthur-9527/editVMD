"""资源接口：模型上传 / 列表 / 文件清单 / 单文件读取；VMD 上传 / 保存 / 列表 / 读取。

上传 vs 保存
-----------
* `POST /api/models/upload` —— 外来 PMX 文件夹（JSON：文件清单 + base64）→ 模型资源
* `POST /api/vmd/upload`     —— 外来 VMD（JSON base64）→ origin=uploaded
* `POST /api/vmd/save`       —— 系统生成 VMD（JSON base64）→ origin=generated

「导入」不在后端做：前端拿到文件清单 / 字节后自己重建 File 交给引擎，
所以这里只负责「读」。

★ 不用 multipart（本机缺 python-multipart）：统一 JSON + base64。
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import settings
from ..db import get_session
from ..models import ModelAsset, MotionAssetIndex, MotionSegmentIndex, VmdAsset
from ..schemas import (
    ModelAssetOut,
    ModelFilesOut,
    ModelUploadIn,
    Origin,
    StorageInfo,
    VmdAnalysisOut,
    VmdAssetOut,
    VmdOverwriteIn,
    VmdRenameIn,
    VmdSaveIn,
    VmdUploadIn,
)
from ..storage import (
    PathEscapeError,
    delete_model_dir,
    delete_vmd,
    disk_usage,
    model_dir,
    read_vmd,
    resolve_under,
    save_model_files,
    sha256_of,
    vmd_rel_path,
    write_vmd,
)
from ..upload_identity import lock_upload, package_digest
from ..vmd_meta import parse_vmd_meta
from ..motion_index import catalog, records
from ..motion_index.service import asset_summaries

router = APIRouter(prefix="/api", tags=["assets"])


def _decode_b64(value: str, what: str) -> bytes:
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(400, f"{what} 不是合法的 base64") from exc


def _model_out(asset: ModelAsset, reused: bool = False) -> ModelAssetOut:
    return ModelAssetOut(
        id=asset.id,
        name=asset.name,
        pmx_file=asset.pmx_file,
        bone_count=asset.bone_count,
        morph_count=asset.morph_count,
        size_bytes=asset.size_bytes,
        file_count=len(asset.manifest or []),
        created_at=asset.created_at,
        reused=reused,
    )


# ---------------------------------------------------------------- 存储信息


@router.get("/storage/info", response_model=StorageInfo)
def storage_info() -> StorageInfo:
    usage = disk_usage()
    return StorageInfo(
        root=usage["root"],
        file_count=usage["file_count"],
        total_bytes=usage["total_bytes"],
        history_limit=settings.history_limit,
    )


# ---------------------------------------------------------------- 模型


@router.get("/models/lookup")
def lookup_model(sha256: str, pmx_sha256: str, session: Session = Depends(get_session)) -> ModelAssetOut | None:
    result = _find_model(session, pmx_sha256, sha256)
    if session.dirty:
        session.commit()
    return result


def _find_model(session: Session, pmx_sha256: str, sha256: str) -> ModelAssetOut | None:
    candidates = session.scalars(select(ModelAsset).where(ModelAsset.sha256 == pmx_sha256)).all()
    result = None
    for asset in candidates:
        root = model_dir(asset.id)
        entries = []
        try:
            for item in asset.manifest or []:
                path = resolve_under(root, item['rel_path'])
                stat = path.stat()
                if not path.is_file() or stat.st_size != item['size']:
                    break
                # 缓存每个文件的摘要，旧清单或磁盘修改后按需补算。
                if item.get('mtime_ns') != stat.st_mtime_ns or not item.get('digest'):
                    item = dict(item, mtime_ns=stat.st_mtime_ns, digest=sha256_of(path))
                entries.append(item)
            else:
                if not entries:
                    continue
                digest = package_digest(asset.pmx_file, ((e['rel_path'], e['digest']) for e in entries))
                if entries != asset.manifest:
                    asset.manifest = entries
                if digest == sha256:
                    result = _model_out(asset, reused=True)
                    break
        except OSError:
            continue
    return result


@router.post("/models/upload", response_model=ModelAssetOut)
def upload_model(payload: ModelUploadIn, session: Session = Depends(get_session)) -> ModelAssetOut:
    """上传 PMX 文件夹（保留相对目录结构）。"""
    if not payload.files:
        raise HTTPException(400, "没有文件")

    # 找主 PMX：显式指定优先，否则取第一个 .pmx
    pmx_rel = payload.pmx_file
    if not pmx_rel:
        pmx_rel = next(
            (f.rel_path for f in payload.files if f.rel_path.lower().endswith(".pmx")),
            None,
        )
    if not pmx_rel:
        raise HTTPException(400, "所选文件夹里没有 .pmx 文件")

    pmx_rel = pmx_rel.replace('\\', '/')
    files = [(f.rel_path.replace('\\', '/'), _decode_b64(f.data_base64, f.rel_path)) for f in payload.files]
    hashes = {name: hashlib.sha256(data).hexdigest() for name, data in files}
    if len(hashes) != len(files) or pmx_rel not in hashes:
        raise HTTPException(400, '文件路径重复或主 PMX 缺失')
    digest = package_digest(pmx_rel, hashes.items())
    lock_upload(session, digest)
    existing = _find_model(session, hashes[pmx_rel], digest)
    if existing:
        session.commit()
        return existing

    model_id = uuid.uuid4().hex

    target, manifest, total = save_model_files(model_id, files)
    try:
        pmx_abs = resolve_under(target, pmx_rel)
    except PathEscapeError as exc:
        delete_model_dir(model_id)
        raise HTTPException(400, str(exc)) from exc
    if not pmx_abs.is_file():
        delete_model_dir(model_id)
        raise HTTPException(400, f"主 PMX 不在上传文件中：{pmx_rel}")

    for item in manifest:
        path = resolve_under(target, item['rel_path'])
        item.update(digest=hashes[item['rel_path']], mtime_ns=path.stat().st_mtime_ns)
    asset = ModelAsset(
        id=model_id,
        name=payload.name or pmx_abs.stem,
        dir=str(target),
        pmx_file=pmx_rel.replace("\\", "/"),
        manifest=manifest,
        bone_count=payload.bone_count,
        morph_count=payload.morph_count,
        size_bytes=total,
        sha256=hashes[pmx_rel],
    )
    session.add(asset)
    session.commit()
    return _model_out(asset)


@router.get("/models", response_model=list[ModelAssetOut])
def list_models(session: Session = Depends(get_session)) -> list[ModelAssetOut]:
    rows = session.scalars(select(ModelAsset).order_by(ModelAsset.created_at.desc())).all()
    return [_model_out(r) for r in rows]


@router.get("/models/{model_id}/files", response_model=ModelFilesOut)
def model_files(model_id: str, session: Session = Depends(get_session)) -> ModelFilesOut:
    asset = session.get(ModelAsset, model_id)
    if asset is None:
        raise HTTPException(404, "模型不存在")
    return ModelFilesOut(
        id=asset.id,
        name=asset.name,
        pmx_file=asset.pmx_file,
        files=[{"rel_path": m["rel_path"], "size": m["size"]} for m in (asset.manifest or [])],
    )


@router.get("/models/{model_id}/raw")
def model_raw(
    model_id: str,
    path: str = Query(..., description="相对模型目录的文件路径"),
    session: Session = Depends(get_session),
) -> Response:
    asset = session.get(ModelAsset, model_id)
    if asset is None:
        raise HTTPException(404, "模型不存在")
    try:
        abs_path = resolve_under(model_dir(model_id), path)
    except PathEscapeError as exc:
        raise HTTPException(400, str(exc)) from exc
    if not abs_path.is_file():
        raise HTTPException(404, "文件不存在")
    return FileResponse(abs_path, filename=abs_path.name)


@router.delete("/models/{model_id}")
def remove_model(model_id: str, session: Session = Depends(get_session)) -> dict:
    asset = session.get(ModelAsset, model_id)
    if asset is None:
        raise HTTPException(404, "模型不存在")
    session.delete(asset)
    session.commit()
    delete_model_dir(model_id)
    return {"ok": True}


# ---------------------------------------------------------------- VMD


def _vmd_out(asset: VmdAsset) -> VmdAssetOut:
    return VmdAssetOut.model_validate(asset)


@router.get("/vmd/lookup")
def lookup_vmd(sha256: str, session: Session = Depends(get_session)) -> VmdAssetOut | None:
    for asset in session.scalars(select(VmdAsset).where(VmdAsset.sha256 == sha256)):
        path = resolve_under(settings.storage_root, asset.rel_path)
        if path.is_file() and sha256_of(path) == sha256:
            return _vmd_out(asset).model_copy(update={'reused': True})
    return None


@router.post("/vmd/upload", response_model=VmdAssetOut)
def upload_vmd(payload: VmdUploadIn, session: Session = Depends(get_session)) -> VmdAssetOut:
    data = _decode_b64(payload.data_base64, "VMD")
    if not data:
        raise HTTPException(400, "空文件")

    digest = hashlib.sha256(data).hexdigest()
    lock_upload(session, digest)
    existing = lookup_vmd(digest, session)
    if existing:
        return existing

    asset_id = uuid.uuid4().hex
    path = write_vmd(asset_id, data)
    meta = parse_vmd_meta(data)
    asset = VmdAsset(
        id=asset_id,
        name=payload.name or meta.get("model_name") or "motion",
        origin="uploaded",
        rel_path=vmd_rel_path(asset_id),
        size_bytes=len(data),
        frame_count=meta["frame_count"],
        bone_count=meta["bone_count"],
        morph_count=meta["morph_count"],
        model_id=payload.model_id,
        sha256=digest,
    )
    session.add(asset)
    catalog.mark_changed(session, asset.id)  # 与资产写入同事务入队 L1 分析
    session.commit()
    return _vmd_out(asset)


@router.post("/vmd/save", response_model=VmdAssetOut)
def save_vmd(payload: VmdSaveIn, session: Session = Depends(get_session)) -> VmdAssetOut:
    """系统生成 VMD：base64 → storage/vmd/<id>.vmd → origin=generated。"""
    data = _decode_b64(payload.data_base64, "data_base64")
    if not data:
        raise HTTPException(400, "空数据")

    # ---------------------------------------------------------------- 查重
    # 「保存到系统」也可能反复保存同一份未改动的动作 —— 内容相同就不必再存一份。
    # ★ 但「改名另存」必须真的产生新文件（force_new）：内容可能没变，
    #   若复用旧记录，用户起的新名字会被静默丢掉。
    # ★ 一律按真实字节算哈希：客户端给的 sha256 可能与实际内容不符，
    #   信任它会让查重命中错误记录、L1 索引与内容错配。
    digest = hashlib.sha256(data).hexdigest()
    if not payload.force_new:
        existing = session.scalars(
            select(VmdAsset).where(VmdAsset.sha256 == digest)
        ).first()
        if existing is not None and resolve_under(settings.storage_root, existing.rel_path).is_file():
            return VmdAssetOut.model_validate(existing).model_copy(update={"reused": True})

    asset_id = uuid.uuid4().hex
    path = write_vmd(asset_id, data)
    meta = parse_vmd_meta(data)
    asset = VmdAsset(
        id=asset_id,
        name=payload.name,
        origin="generated",
        rel_path=vmd_rel_path(asset_id),
        size_bytes=len(data),
        frame_count=payload.frame_count if payload.frame_count is not None else meta["frame_count"],
        bone_count=payload.bone_count if payload.bone_count is not None else meta["bone_count"],
        morph_count=payload.morph_count if payload.morph_count is not None else meta["morph_count"],
        model_id=payload.model_id,
        source_asset_id=payload.source_asset_id,
        sha256=digest,
    )
    session.add(asset)
    catalog.mark_changed(session, asset.id)  # 与资产写入同事务入队 L1 分析
    session.commit()
    return _vmd_out(asset)


@router.put("/vmd/{asset_id}", response_model=VmdAssetOut)
def overwrite_vmd(
    asset_id: str,
    payload: VmdOverwriteIn,
    session: Session = Depends(get_session),
) -> VmdAssetOut:
    """**原地覆盖**已有 VMD：文件身份（id / rel_path）不变，只更新内容。

    ★ 与 `POST /vmd/save` 的区别
      save 是「新建一份」，按内容 sha256 去重（内容相同就复用别的记录）。
      overwrite 是「这一份被更新了」——内容必然会变，若也去重，就会换一个 id，
      调用方手里的引用立刻失效、旧记录变孤儿。
      所以这里按 asset_id 定位，绝不换 id。
    """
    asset = session.get(VmdAsset, asset_id)
    if asset is None:
        raise HTTPException(404, "VMD 不存在")

    data = _decode_b64(payload.data_base64, "data_base64")
    if not data:
        raise HTTPException(400, "空数据")

    # 覆盖同一个路径：写盘而不是新建文件
    path = resolve_under(settings.storage_root, asset.rel_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)

    meta = parse_vmd_meta(data)
    if payload.name:
        asset.name = payload.name
    asset.size_bytes = len(data)
    asset.frame_count = payload.frame_count if payload.frame_count is not None else meta["frame_count"]
    asset.bone_count = payload.bone_count if payload.bone_count is not None else meta["bone_count"]
    asset.morph_count = payload.morph_count if payload.morph_count is not None else meta["morph_count"]
    # ★ 同上：覆盖后的 sha256 必须来自真实字节，否则 L1 索引按错误哈希失效/复用
    asset.sha256 = hashlib.sha256(data).hexdigest()
    # 用户编辑后保存的产物一律算「系统生成」
    asset.origin = "generated"

    # 失效前记下旧 generation 目录：提交成功后只回收它们，不碰新任务
    idx = session.get(MotionAssetIndex, asset_id)
    stale_generations: set[int] = set()
    if idx is not None:
        stale_generations.add(idx.generation)
        stale_generations.update(
            session.scalars(
                select(MotionSegmentIndex.generation).where(
                    MotionSegmentIndex.asset_id == asset_id)
            )
        )

    job = catalog.mark_changed(session, asset.id)  # 内容变了：升 generation 重新入队
    session.commit()
    if job is not None:  # 未真正失效（同 hash 复用）时不动任何派生目录
        for generation in stale_generations:
            try:
                records.discard(asset_id, generation)
            except (PathEscapeError, OSError):
                pass  # 回收失败不影响保存结果；残留目录留待人工 / reconcile 处理
    return _vmd_out(asset)


@router.patch("/vmd/{asset_id}", response_model=VmdAssetOut)
def rename_vmd(
    asset_id: str,
    payload: VmdRenameIn,
    session: Session = Depends(get_session),
) -> VmdAssetOut:
    """**只改名字**，不读写文件。

    ★ 与 `PUT /vmd/{asset_id}`（overwrite）的区别
      overwrite 会用请求体里的字节重写 `rel_path` —— 那是「内容更新」。
      改名只是元数据变化：文件身份（id / rel_path）、内容、哈希都不该动。
      所以这里单独一条 PATCH，只更新 `name` 列。
    """
    asset = session.get(VmdAsset, asset_id)
    if asset is None:
        raise HTTPException(404, "VMD 不存在")
    asset.name = payload.name
    idx = session.get(MotionAssetIndex, asset_id)
    if idx is not None:
        idx.revision += 1  # 元数据变化：递增索引 revision（内容哈希不动）
    session.commit()
    return _vmd_out(asset)


@router.get("/vmd", response_model=list[VmdAssetOut])
def list_vmd(
    origin: Origin | None = Query(default=None),
    session: Session = Depends(get_session),
) -> list[VmdAssetOut]:
    stmt = select(VmdAsset).order_by(VmdAsset.created_at.desc())
    if origin is not None:
        stmt = stmt.where(VmdAsset.origin == origin)
    rows = session.scalars(stmt).all()
    # ★ 一次批量取 L1 分析摘要（以 asset_id 为键）；无索引行的资源不在 map 里
    summaries = asset_summaries(session, [r.id for r in rows])
    out = []
    for r in rows:
        item = _vmd_out(r)
        summary = summaries.get(r.id)
        if summary is not None:
            item.analysis = VmdAnalysisOut.model_validate(summary)
        out.append(item)
    return out


@router.get("/vmd/{asset_id}/raw")
def vmd_raw(asset_id: str, session: Session = Depends(get_session)) -> Response:
    asset = session.get(VmdAsset, asset_id)
    if asset is None:
        raise HTTPException(404, "VMD 不存在")
    try:
        data = read_vmd(asset.rel_path)
    except (FileNotFoundError, PathEscapeError) as exc:
        raise HTTPException(404, "文件已丢失") from exc
    return Response(content=data, media_type="application/octet-stream")


@router.delete("/vmd/{asset_id}")
def remove_vmd(asset_id: str, session: Session = Depends(get_session)) -> dict:
    asset = session.get(VmdAsset, asset_id)
    if asset is None:
        raise HTTPException(404, "VMD 不存在")
    rel = asset.rel_path
    session.delete(asset)
    catalog.remove_asset(session, asset_id)  # 同事务删掉四张索引表行
    session.commit()
    delete_vmd(rel)
    try:
        records.discard(asset_id)  # 只清本资源的派生目录，不遍历 storage
    except PathEscapeError:
        pass  # symlink / 越权目录不动，留给人工处理
    return {"ok": True}
