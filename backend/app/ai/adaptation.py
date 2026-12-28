"""AI 生成动作入库的适配元数据：后端强制携带，随 import_vmd_bytes 一起下发。

背景
----
前端要把入库片段换算到当前模型的比例。所有 AI 生成动作的入库调用
（`import_vmd_bytes`）都携带 `adaptation` 元数据：动作来源、当前模型的
映射与尺寸、参照值（youla），以及是否普通原地踏步。纯表情导入
（import_emotion_vmd_bytes）不携带。

设计约束
--------
* **每轮锁定**：session.send 把 `{assetId, boneMap, target}` 写进 ToolBridge
  的 round_context，工具在本轮内读取，避免跨轮混用。
* **来源语义**：'youla' = 本地 text2motion 生成（需前端适配）；
  'target' = 视频动捕管线直接按当前模型产出（已适配）；
  'unknown' = 来源不明。
* **fail-open**：缺上下文时给空值（assetId=None、boneMap={}、target=None），
  绝不编造尺寸或映射。
* **ordinaryMarch**：普通原地踏步检测（中英文），高抬腿 / 踢 / 跳 一律排除。
"""

from __future__ import annotations

import re
from typing import Any

SOURCE_YOULA = 'youla'
SOURCE_TARGET = 'target'
SOURCE_UNKNOWN = 'unknown'

# 普通原地踏步（中文）：原地 + 踏步，允许中间夹少量字（如「原地踏步走」）。
_MARCH_CN = re.compile(r'原地.{0,6}踏步')
# 普通原地踏步（英文）：march/step in place 及其常见变体。
_MARCH_EN = re.compile(
    r'(?:march(?:es|ing)?|step(?:s|ping)?)\s+in\s+place|in\s+place\s+march',
    re.IGNORECASE,
)
# 排除词：高抬腿 / 踢 / 跳（中英文）—— 不是普通原地踏步。
_EXCLUDE_CN = ('高抬腿', '踢', '跳')
_EXCLUDE_EN = ('high knee', 'high-knee', 'high_knee', 'kick', 'jump', 'leap')


def is_ordinary_march(*texts: Any) -> bool:
    """描述是否为普通原地踏步（中英文均识别）；高抬腿 / 踢 / 跳 排除。"""
    joined = ' '.join(str(t).strip() for t in texts if t)
    if not joined:
        return False
    if not (_MARCH_CN.search(joined) or _MARCH_EN.search(joined)):
        return False
    if any(word in joined for word in _EXCLUDE_CN):
        return False
    lowered = joined.lower()
    return not any(word in lowered for word in _EXCLUDE_EN)


def build(
    source: str,
    asset_id: Any,
    bone_map: Any,
    target: Any,
    reference: Any,
    ordinary_march: Any,
) -> dict[str, Any]:
    """组装 adaptation 载荷（固定形状：source/assetId/boneMap/target/reference/ordinaryMarch）。"""
    return {
        'source': source if source in (SOURCE_YOULA, SOURCE_TARGET, SOURCE_UNKNOWN) else SOURCE_UNKNOWN,
        'assetId': asset_id if isinstance(asset_id, str) and asset_id else None,
        'boneMap': bone_map if isinstance(bone_map, dict) else {},
        'target': target if isinstance(target, dict) and target else None,
        'reference': reference if isinstance(reference, dict) else {},
        'ordinaryMarch': bool(ordinary_march),
    }


def from_bridge(bridge: Any, source: str, *texts: Any) -> dict[str, Any]:
    """读桥上的每轮模型上下文，组装本轮的 adaptation 载荷（fail-open）。"""
    from . import dimensions

    ctx = getattr(bridge, 'round_context', None)
    if not isinstance(ctx, dict):
        ctx = {}
    return build(
        source,
        ctx.get('assetId'),
        ctx.get('boneMap'),
        ctx.get('target'),
        dimensions.YOULA,
        is_ordinary_march(ctx.get('userText'), *texts),
    )


__all__ = ['build', 'from_bridge', 'is_ordinary_march',
           'SOURCE_YOULA', 'SOURCE_TARGET', 'SOURCE_UNKNOWN']