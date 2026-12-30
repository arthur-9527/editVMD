"""L1 分析派生文件存储：storage/motion_index/<asset_id>/<generation>/.

布局
----
    motion_index/<asset_id>/<generation>/<segment_id>.json   段本体（无 sheet）
    motion_index/<asset_id>/<generation>/<segment_id>.jpg    九宫格骨架图

约定
----
* JSON 内容是 `extract_segments` 产出的段 dict **去掉 'sheet'**；motion 里的
  `swingRange` 标记在发布时移除（生成模式 IR 不带该标记，decoder 会拒绝）。
* 写入一律「先临时文件 + os.replace 原子落盘」，避免半截 JSON；
  DB 行（MotionSegmentIndex）由 catalog.write_segment 在文件落盘后才登记，
  失败不留脏行。
* 所有路径逐级拒绝 symlink（根 / 父目录 / 文件 / 临时文件），
  segment_id / generation 不接受越权字符。
"""
from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path

from ..config import settings
from ..storage import PathEscapeError

VERSION = 1  # 派生文件格式版本（目录布局变更时 +1）

_SEGMENT_ID_RE = re.compile(r'^s\d{1,8}$')


def index_root() -> Path:
    """storage/motion_index 根目录。"""
    return settings.storage_root / 'motion_index'


def _validate(asset_id: str, generation: int, segment_id: str) -> None:
    if not asset_id or not re.fullmatch(r'[0-9a-f]{1,64}', asset_id):
        raise PathEscapeError(f'非法 asset_id：{asset_id!r}')
    if not isinstance(generation, int) or isinstance(generation, bool) or generation < 0:
        raise PathEscapeError(f'非法 generation：{generation!r}')
    if not _SEGMENT_ID_RE.match(segment_id):
        raise PathEscapeError(f'非法 segment_id：{segment_id!r}')


def _guard_chain(path: Path) -> None:
    """拒绝 path 及其各级祖先目录（含 storage 根）出现 symlink。"""
    root = settings.storage_root
    for part in [path, *path.parents]:
        if part.is_symlink():
            raise PathEscapeError(f'拒绝 symlink：{part}')
        if part == root or part == root.parent:
            break


def segment_dir(asset_id: str, generation: int) -> Path:
    """派生目录（不创建）。"""
    _validate(asset_id, generation, 's00000000')
    return index_root() / asset_id / str(generation)


def _segment_paths(asset_id: str, generation: int, segment_id: str) -> tuple[Path, Path]:
    _validate(asset_id, generation, segment_id)
    d = segment_dir(asset_id, generation)
    _guard_chain(d)
    return d / f'{segment_id}.json', d / f'{segment_id}.jpg'


def _rel(path: Path) -> str:
    """相对 storage 根的路径（落库用）。"""
    return str(path.relative_to(settings.storage_root))


def _write_atomic(path: Path, data: str) -> None:
    """临时文件 + os.replace 原子落盘；临时文件拒绝 symlink，失败不留残件。"""
    tmp = path.with_suffix(path.suffix + '.tmp')
    if tmp.is_symlink():
        raise PathEscapeError(f'拒绝 symlink：{tmp}')
    try:
        tmp.write_text(data, encoding='utf-8')
        os.replace(tmp, path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def write_segment(asset_id: str, generation: int, segment_id: str,
                  segment: dict, sheet: bytes | None) -> tuple[str, str]:
    """原子写出段 JSON 与九宫格 JPEG；返回 (json_rel_path, sheet_rel_path)。

    segment 为 extract_segments 的段 dict（可含 'sheet'）：JSON 里去掉
    'sheet' 键，motion 里去掉 'swingRange' 标记（复制后再删，不改动调用方
    传入的 dict）。sheet 为 None 时只写 JSON。allow_nan=False：NaN / Infinity
    一律拒绝落盘。
    """
    json_path, sheet_path = _segment_paths(asset_id, generation, segment_id)
    json_path.parent.mkdir(parents=True, exist_ok=True)

    payload = {k: v for k, v in segment.items() if k != 'sheet'}
    motion = payload.get('motion')
    if isinstance(motion, dict):
        motion = dict(motion)  # 不改动调用方 dict
        motion.pop('swingRange', None)
        payload['motion'] = motion

    _write_atomic(json_path, json.dumps(payload, ensure_ascii=False, allow_nan=False))

    if sheet is not None:
        tmp = sheet_path.with_suffix('.jpg.tmp')
        if tmp.is_symlink():
            raise PathEscapeError(f'拒绝 symlink：{tmp}')
        try:
            tmp.write_bytes(sheet)
            os.replace(tmp, sheet_path)
        except OSError:
            tmp.unlink(missing_ok=True)
            raise
        return _rel(json_path), _rel(sheet_path)
    sheet_path.unlink(missing_ok=True)
    return _rel(json_path), ''


def read_segment(asset_id: str, generation: int, segment_id: str) -> dict | None:
    """读回段 JSON；未生成 / 损坏返回 None（调用方回落基础元数据）。

    返回**原 dict**（不额外嵌套），保证含键：motion / features / warnings /
    morphTracks / start / end / kind（缺失时补默认值；swingRange 已在写入时
    随 native 量程移除）。
    """
    json_path, _ = _segment_paths(asset_id, generation, segment_id)
    if json_path.is_symlink() or not json_path.is_file():
        return None  # 文件级 symlink 视同损坏，不跟随
    try:
        data = json.loads(json_path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    data.setdefault('motion', None)
    data.setdefault('features', {})
    data.setdefault('warnings', [])
    data.setdefault('morphTracks', {})
    data.setdefault('start', 0)
    data.setdefault('end', 0)
    data.setdefault('kind', '')
    return data


def read_sheet(asset_id: str, generation: int, segment_id: str) -> bytes | None:
    """读回九宫格 JPEG；未生成返回 None。"""
    _, sheet_path = _segment_paths(asset_id, generation, segment_id)
    if sheet_path.is_symlink() or not sheet_path.is_file():
        return None
    try:
        return sheet_path.read_bytes()
    except OSError:
        return None


def delete_segment_files(asset_id: str, generation: int, segment_ids) -> None:
    """删除指定段的两份文件（幂等）。"""
    for segment_id in segment_ids:
        json_path, sheet_path = _segment_paths(asset_id, generation, segment_id)
        json_path.unlink(missing_ok=True)
        sheet_path.unlink(missing_ok=True)


def discard(asset_id: str, generation: int | None = None) -> None:
    """安全删除**仅指定**的派生目录（幂等）。

    generation=None 删整个 motion_index/<asset_id>；给定 generation 只删该
    generation 子目录。根 / 各级父目录 / 目标拒绝 symlink 与越权
    （PathEscapeError），不遍历 storage。
    """
    root = index_root()
    if not re.fullmatch(r'[0-9a-f]{1,64}', asset_id or ''):
        raise PathEscapeError(f'非法 asset_id：{asset_id!r}')
    if root.is_symlink():
        raise PathEscapeError(f'拒绝 symlink：{root}')
    if generation is None:
        target = root / asset_id
    else:
        if not isinstance(generation, int) or isinstance(generation, bool) or generation < 0:
            raise PathEscapeError(f'非法 generation：{generation!r}')
        target = root / asset_id / str(generation)
    _guard_chain(target)
    if target.exists():
        if not target.is_dir():
            raise PathEscapeError(f'目标不是目录：{target}')
        shutil.rmtree(target)


def delete_asset_files(asset_id: str) -> None:
    """删除该资产的全部派生目录（所有 generation）。"""
    try:
        discard(asset_id)
    except PathEscapeError:
        pass


__all__ = [
    'VERSION', 'index_root', 'segment_dir', 'write_segment', 'read_segment',
    'read_sheet', 'delete_segment_files', 'delete_asset_files', 'discard',
]