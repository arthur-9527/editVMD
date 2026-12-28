"""当前模型的角色尺寸：每轮按 editor_context 携带的模型信息现算并注入提示词。

背景
----
AI 生成 / 精修动作时经常需要「按模型比例」给位移量，但模型单位千差万别。
本模块在每轮对话注入时，用当前模型的系统存储 PMX（pymeshio 读取）+ 骨骼映射
计算三个可信数值（センター高度 / 左右足ＩＫ间距 / 腿长），并给出与标准骨架
（youla）的比值，供提示词引用。

设计约束
--------
* **只算不猜**：缺骨、坐标非法或结果为 0 一律跳过该维度，绝不编造。
* **fail-open**：PMX 读不了 / 无当前模型 → 返回空，不影响对话。
* **非阻塞**：计算是同步文件 IO，调用方经 `asyncio.to_thread` 执行。
* **模型信息每轮显式传入**：前端在 editor_context 里带 `{kind:"model", assetId,
  boneMap}`；只有**无该条目**的老客户端才回落到工作区（workspace.data.model）。
  前端无模型时显式带 `assetId:null` —— 视为空模型，不回退工作区。
* **标准骨架跳过 bone-map**：标准模型没有映射 → 直接用标准骨名做恒等映射；
  首次注入可能未缓存，现算即可，不依赖任何过期的落盘状态。
* **不落盘**：只用进程内有界 lru_cache，键为（PMX 路径, 内容哈希, 映射）；
  不写 models 目录，也不信任任何上传的 dimensions.json。
* 注入内容只含服务端计算的数字，不夹带任何自由字符串。
"""

from __future__ import annotations

import json
import logging
import math
from functools import lru_cache
from pathlib import Path
from typing import Any

from ..config import settings
from . import bone_map
from .tools import standard_skeleton as std

log = logging.getLogger("editvmd.ai.dimensions")

# 参与尺寸计算的映射键（标准骨名）。
_DIM_KEYS = ("センター", "左足ＩＫ", "右足ＩＫ", "左足", "右足", "左ひざ", "右ひざ", "左足首", "右足首")

# lru_cache 容量：同一进程里通常只有一两个「模型 × 映射」组合，留足余量即可。
_CACHE_SIZE = 32


# ---------------------------------------------------------------- 纯计算


def _valid_pos(value: Any) -> tuple[float, float, float] | None:
    if not isinstance(value, (list, tuple)) or len(value) != 3:
        return None
    try:
        xyz = (float(value[0]), float(value[1]), float(value[2]))
    except (TypeError, ValueError):
        return None
    return xyz if all(math.isfinite(c) for c in xyz) else None


def _dist(a: tuple[float, float, float], b: tuple[float, float, float]) -> float:
    return math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2)


def compute_values(positions: dict[str, Any]) -> dict[str, float]:
    """从「标准骨名 → 静止坐标」算三个尺寸；缺失 / 非法 / 为 0 的维度跳过。"""
    out: dict[str, float] = {}
    center = _valid_pos(positions.get("センター"))
    if center is not None and center[1] != 0.0:
        out["centerHeight"] = center[1]

    left_ik = _valid_pos(positions.get("左足ＩＫ"))
    right_ik = _valid_pos(positions.get("右足ＩＫ"))
    if left_ik is not None and right_ik is not None:
        width = abs(left_ik[0] - right_ik[0])
        if width != 0.0:
            out["footIkWidth"] = width

    legs: list[float] = []
    for thigh, knee, ankle in (("左足", "左ひざ", "左足首"), ("右足", "右ひざ", "右足首")):
        p_thigh = _valid_pos(positions.get(thigh))
        p_knee = _valid_pos(positions.get(knee))
        p_ankle = _valid_pos(positions.get(ankle))
        if p_thigh is None or p_knee is None or p_ankle is None:
            continue
        seg = _dist(p_thigh, p_knee) + _dist(p_knee, p_ankle)
        if seg > 0.0:
            legs.append(seg)
    if legs:
        value = sum(legs) / len(legs)
        if value != 0.0:
            out["legLength"] = value
    return out


def _canonical_mapping(mapping: Any) -> dict[str, str | None]:
    """只保留参与尺寸计算的键；非字符串值按 None 处理（稳定、可哈希）。"""
    subset: dict[str, str | None] = {}
    if isinstance(mapping, dict):
        for key in _DIM_KEYS:
            value = mapping.get(key)
            subset[key] = value if isinstance(value, str) and value else None
    return subset


def effective_mapping(mapping: Any) -> dict[str, str]:
    """映射缺失 / 全空（标准模型跳过 bone-map）→ 恒等映射；部分映射只取非空值。"""
    subset = _canonical_mapping(mapping)
    if any(value is not None for value in subset.values()):
        return {key: value for key, value in subset.items() if value is not None}
    return {key: key for key in _DIM_KEYS}


# ---------------------------------------------------------------- 参照值（youla）


def _reference_positions() -> dict[str, Any]:
    positions: dict[str, Any] = {}
    for bone in std.key_bones():
        name = str(bone.get("name") or "")
        if name:
            positions[name] = bone.get("pos")
    return positions


def _compute_reference() -> dict[str, float]:
    """参照值与目标模型用**同一算法**从 standard_skeleton.json 现算。

    不硬编码：legLength 同样是左右两段腿长均值；退化 / 非法段由 compute_values
    统一跳过（seg > 0、宽度非 0、高度非 0），不会出现负值或 0 参照。
    """
    try:
        return compute_values(_reference_positions())
    except Exception as exc:  # noqa: BLE001 - 参照算不出就不给比值
        log.warning("[dimensions] 参照值计算失败：%s", exc)
        return {}


# 模块加载即算好（standard_skeleton.json 是仓库内静态文件，读不到则空字典）。
YOULA: dict[str, float] = _compute_reference()


# ---------------------------------------------------------------- PMX 读取


def pmx_positions(pmx_path: Path, mapping: dict[str, Any]) -> dict[str, Any]:
    """用 pymeshio 读主 PMX，取映射到的真实骨名的静止坐标。

    名字先精确匹配，再按 bone_map 的归一化（全角/半角折叠）兜底；
    找不到的骨直接缺席 —— 由 compute_values 跳过对应维度。
    """
    from ..media.glb2vmd_core.pmx_reader import PmxModelInfo

    info = PmxModelInfo(pmx_path)
    by_norm: dict[str, tuple[float, float, float]] = {}
    for bone in info.bones:
        by_norm.setdefault(bone_map._norm(bone.name), bone.position)

    positions: dict[str, Any] = {}
    for key in _DIM_KEYS:
        name = mapping.get(key)
        if not isinstance(name, str) or not name:
            continue
        if info.has(name):
            positions[key] = info.pos(name)
        else:
            pos = by_norm.get(bone_map._norm(name))
            if pos is not None:
                positions[key] = pos
    return positions


# ---------------------------------------------------------------- 存储查询


def _asset_info(asset_id: str) -> tuple[str | None, Path | None]:
    """查 DB 拿 (pmx_sha256, 主 PMX 路径)；查不到返回 (None, None)。"""
    try:
        from ..db import SessionLocal
        from ..models import ModelAsset

        with SessionLocal() as session:
            asset = session.get(ModelAsset, asset_id)
            if asset is None:
                return None, None
            return asset.sha256, settings.models_dir / asset.id / asset.pmx_file
    except Exception as exc:  # noqa: BLE001 - DB 不可用就跳过
        log.warning("[dimensions] 查模型资源失败 %s：%s", asset_id, exc)
        return None, None


# ---------------------------------------------------------------- 缓存（进程内有界）


@lru_cache(maxsize=_CACHE_SIZE)
def _values_cached(pmx_path: str, sha: str, mapping_json: str) -> dict[str, float] | None:
    """按（PMX 路径, 内容哈希, 映射）缓存尺寸；miss 时现算，不落盘。"""
    try:
        positions = pmx_positions(Path(pmx_path), json.loads(mapping_json))
        values = compute_values(positions)
    except Exception as exc:  # noqa: BLE001 - PMX 坏了不影响本轮对话
        log.warning("[dimensions] 计算失败 %s：%s", pmx_path, exc)
        return None
    if not values:
        return None
    return {key: round(value, 6) for key, value in values.items()}


def values_for_model(asset_id: str | None, mapping: Any) -> dict[str, float] | None:
    """当前模型的可信尺寸：查存储 PMX → 缓存 → miss 现算；全程 fail-open。"""
    if not asset_id:
        return None
    sha, pmx_path = _asset_info(str(asset_id))
    if pmx_path is None or not pmx_path.is_file():
        return None
    mapping_json = json.dumps(effective_mapping(mapping), ensure_ascii=False, sort_keys=True)
    try:
        return _values_cached(str(pmx_path), sha or "", mapping_json)
    except Exception as exc:  # noqa: BLE001 - 缓存异常按无尺寸处理
        log.warning("[dimensions] 缓存异常：%s", exc)
        return None


# ---------------------------------------------------------------- 模型解析（每轮）


def model_context(editor_context: str) -> tuple[str | None, Any, bool]:
    """从 editor_context（JSON 数组）里取 `{kind:"model"}` 条目。

    返回 (assetId, boneMap, found)；`found` 表示是否存在 model 条目。
    没有该条目 / 解析失败 → (None, None, False)，调用方回落到工作区（老客户端）。
    有条目但 assetId 缺失 → (None, None, True)：前端显式空模型，调用方**不回退**工作区。
    老客户端不带该条目，格式保持兼容（只是数组里多一种 kind）。
    """
    if not editor_context:
        return None, None, False
    try:
        items = json.loads(editor_context)
    except ValueError:
        return None, None, False
    if not isinstance(items, list):
        return None, None, False
    for item in items:
        if not isinstance(item, dict) or item.get("kind") != "model":
            continue
        asset_id = item.get("assetId")
        bone_map = item.get("boneMap")
        mapping = bone_map if isinstance(bone_map, dict) else None
        if isinstance(asset_id, str) and asset_id:
            return asset_id, mapping, True
        return None, mapping, True
    return None, None, False


def scope_context(editor_context: str) -> str:
    """去掉 editor_context 里的 `{kind:"model"}` 条目，供 motion_scope 解析。

    motion_scope 只认 clip/placement/video，未知 kind 会触发 ValueError 并
    清空 refs/videos —— 模型条目必须先剥离。没有 model 条目时原样返回
    （老客户端行为零变化）。
    """
    if not editor_context:
        return editor_context
    try:
        items = json.loads(editor_context)
    except ValueError:
        return editor_context
    if not isinstance(items, list):
        return editor_context
    kept = [item for item in items if not (isinstance(item, dict) and item.get("kind") == "model")]
    if len(kept) == len(items):
        return editor_context
    return json.dumps(kept, ensure_ascii=False, separators=(",", ":"))


def resolve_current_model() -> tuple[str | None, Any]:
    """工作区回落（老客户端）：workspace.data.model 的 assetId + boneMap。"""
    try:
        from ..db import SessionLocal
        from ..models import Workspace

        with SessionLocal() as session:
            workspace = session.get(Workspace, "current")
            data = (workspace.data if workspace is not None else None) or {}
            model = data.get("model") if isinstance(data.get("model"), dict) else {}
            asset_id = model.get("assetId")
            if not isinstance(asset_id, str) or not asset_id:
                return None, None
            bone_map = model.get("boneMap")
            return asset_id, bone_map if isinstance(bone_map, dict) else None
    except Exception as exc:  # noqa: BLE001 - 无 DB / 无当前模型都不注入
        log.warning("[dimensions] 解析当前模型失败：%s", exc)
        return None, None


# ---------------------------------------------------------------- 注入


def prompt_block_sync(editor_context: str = "") -> str:
    """同步版注入文本：无当前模型 / 无尺寸 / 参照缺失都返回空串。"""
    asset_id, mapping, found = model_context(editor_context)
    if not found:
        # 老客户端（无 model 条目）才回落工作区；显式空模型（found 且 asset 空）不回退。
        asset_id, mapping = resolve_current_model()
    if not asset_id:
        return ""
    values = values_for_model(asset_id, mapping)
    if not values:
        return ""
    payload: dict[str, Any] = {**values, "youla": YOULA}
    ratios = {
        key: round(value / YOULA[key], 4)
        for key, value in values.items()
        if isinstance(YOULA.get(key), (int, float)) and YOULA[key] != 0.0
    }
    if ratios:
        payload["ratios"] = ratios
    return "[模型尺寸] " + json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


async def prompt_block(editor_context: str = "") -> str:
    """异步注入入口（session.send 用）：文件 IO 放线程里，绝不抛错。"""
    import asyncio

    try:
        return await asyncio.to_thread(prompt_block_sync, editor_context)
    except Exception as exc:  # noqa: BLE001 - 注入失败不影响本轮对话
        log.warning("[dimensions] 注入失败：%s", exc)
        return ""


# ---------------------------------------------------------------- 每轮适配上下文


_EMPTY_CONTEXT: dict[str, Any] = {'assetId': None, 'boneMap': {}, 'target': None}


def round_context_sync(editor_context: str = "") -> dict[str, Any]:
    """每轮适配上下文 {assetId, boneMap, target}：入库 adaptation 用，全程 fail-open。

    与 prompt_block 同一解析规则：有 model 条目用条目，老客户端回落工作区，
    显式空模型不回退。boneMap 取 _canonical_mapping（标准模型为 {}）。
    """
    try:
        asset_id, mapping, found = model_context(editor_context)
        if not found:
            asset_id, mapping = resolve_current_model()
        if not asset_id:
            return dict(_EMPTY_CONTEXT)
        return {
            'assetId': str(asset_id),
            'boneMap': _canonical_mapping(mapping),
            'target': values_for_model(str(asset_id), mapping),
        }
    except Exception as exc:  # noqa: BLE001 - 上下文算不出不影响入库
        log.warning("[dimensions] 每轮上下文计算失败：%s", exc)
        return dict(_EMPTY_CONTEXT)


async def round_context(editor_context: str = "") -> dict[str, Any]:
    """异步入口（session.send 用）：文件 IO 放线程里，绝不抛错。"""
    import asyncio

    try:
        return await asyncio.to_thread(round_context_sync, editor_context)
    except Exception as exc:  # noqa: BLE001 - 失败按空上下文处理
        log.warning("[dimensions] 每轮上下文失败：%s", exc)
        return dict(_EMPTY_CONTEXT)