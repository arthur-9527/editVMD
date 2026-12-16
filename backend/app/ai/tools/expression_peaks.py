"""只处理 AI 新生成的表情，不修改导入或手工编辑的 VMD。"""
from __future__ import annotations

import re
import struct
from collections import defaultdict
from math import isfinite

from ... import vmd_meta

Record = tuple[str, int, float]
_EYELID = re.compile(r'まばたき|瞬き|笑い|ウ[ィイ]ンク|なごみ|じと目|ジト目|目閉|闭眼|眨眼|blink|wink|eye[_ -]?close', re.I)
_HALF_EYES = re.compile(r'半[睁眯]|半[開开闭閉]着?[双眼目]|半目|[眼目].{0,3}(?:一半|半[开闭])|half[- ](?:open|closed) eyes?', re.I)
_MOUTH = re.compile(r'口角上|嘴角上|にやり|にっこり|smile', re.I)


def _target(name: str, text: str, peaks: dict[str, float]) -> float:
    # 优先使用工具从用户要求中提取的具体名称，其次按部位匹配。
    group = 'eyelids' if _EYELID.search(name) else 'smile' if _MOUTH.search(name) else None
    for key in (name, group):
        value = peaks.get(key)
        if type(value) in (float, int) and 0 <= value <= 1:
            return float(value)
    if group == 'eyelids' and _HALF_EYES.search(text):
        return 0.5
    return 1.0


def normalize_records(records: list[Record], text: str, peaks: dict[str, float] | None = None) -> list[Record]:
    """按轨道和局部波谷分段，分别放大每次表情，保持原帧号和记录顺序。"""
    tracks = defaultdict(list)
    for index, (name, frame, weight) in enumerate(records):
        tracks[name].append(index)
    result = records.copy()
    for name, indices in tracks.items():
        target = _target(name, text, peaks or {})
        indices.sort(key=lambda i: records[i][1])
        values = [max(0.0, records[i][2]) if isfinite(records[i][2]) else 0.0 for i in indices]
        # 两次表情可能尚未完全归零就再次抬起。共享波谷取较小的缩放值。
        start = 0
        falling = False
        for end in range(len(values)):
            if end + 1 < len(values):
                slope = values[end + 1] - values[end]
                if slope < 0:
                    falling = True
                if slope <= 0 or not falling:
                    continue
            peak = max(values[start:end + 1])
            for j in range(start, end + 1):
                i = indices[j]
                weight = values[j] / peak * target if peak else 0.0
                if j == start and start:
                    weight = min(weight, result[i][2])
                result[i] = (name, records[i][1], weight)
            start = end
            falling = False
    return result


_MORPH = struct.Struct('<15sIf')


def normalize_vmd(data: bytes, text: str, peaks: dict[str, float] | None = None) -> bytes:
    """只改写 VMD 表情段的 float32 权重，保留名称原始字节和其他段。"""
    offset = vmd_meta.HEADER_SIZE + vmd_meta.MODEL_NAME_SIZE
    if not data.startswith(vmd_meta.HEADER) or len(data) < offset + 4:
        return data
    bones, = struct.unpack_from('<I', data, offset)
    offset += 4 + bones * vmd_meta.BONE_FRAME_SIZE
    if len(data) < offset + 4:
        return data
    count, = struct.unpack_from('<I', data, offset)
    offset += 4
    if not count or len(data) < offset + count * _MORPH.size:
        return data
    records = []
    for i in range(count):
        raw, frame, weight = _MORPH.unpack_from(data, offset + i * _MORPH.size)
        records.append((raw.split(b'\0', 1)[0].decode('cp932', 'replace'), frame, weight))
    out = bytearray(data)
    for i, (_, _, weight) in enumerate(normalize_records(records, text, peaks)):
        struct.pack_into('<f', out, offset + (i + 1) * _MORPH.size - 4, weight)
    return bytes(out)
