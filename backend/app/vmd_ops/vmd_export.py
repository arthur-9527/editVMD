"""VMD 导出器：关键帧数据 -> VMD 二进制。

严格按 MMD 标准写:
  - 30 字节头 "Vocaloid Motion Data 0002"
  - 20 字节模型名 (Shift-JIS)
  - 骨骼帧: 15 名字 + 4 帧号 + 12 pos + 16 rot + 64 插值 = 111 字节
  - morph / camera / light / shadow / IK 段全部写 0（但字段必须存在）

★ 纯标准库（struct / pathlib），零项目内依赖。
  从旧 `app/expressiongen/tools/vmd_export.py` 裁剪而来：
  只保留 merge_vmd 用到的写函数，删掉了依赖 `data/` 的
  load_skeleton_map / doc_to_records / keyframe_key_to_source（旧引擎专用）。
"""
from __future__ import annotations

import struct
from pathlib import Path

HEADER = b"Vocaloid Motion Data 0002" + b"\x00" * 5  # 30 字节


def default_interp() -> bytes:
    """标准线性插值参数（64 字节），与 MMD/本项目导出器一致。

    实测原始 VMD 的插值字节恒为:
      [20]*8 + [107]*8 + [1] + [0]*47
    """
    return bytes([20] * 8 + [107] * 8 + [1] + [0] * 47)


_DEFAULT_INTERP = default_interp()


def encode_bone_name(name: str) -> bytes:
    """骨骼名 -> 15 字节 Shift-JIS（补零）。"""
    raw = name.encode("shift_jis")
    if len(raw) > 15:
        raise ValueError(f"骨骼名超过 15 字节: {name!r} ({len(raw)} 字节)")
    return raw + b"\x00" * (15 - len(raw))


def encode_morph_name(name: str) -> bytes:
    """morph 名 -> 15 字节 Shift-JIS（补零）。"""
    raw = name.encode("shift_jis")
    if len(raw) > 15:
        raise ValueError(f"morph 名超过 15 字节: {name!r} ({len(raw)} 字节)")
    return raw + b"\x00" * (15 - len(raw))


def _clamp01(v: float) -> float:
    return 0.0 if v < 0.0 else (1.0 if v > 1.0 else v)


def write_vmd(records, path, model_name: str = "", morphs=None) -> int:
    """写 VMD 文件。

    records: list of (name_jp, frame, pos3, rot4) 或
             (name_jp, frame, pos3, rot4, interp64)
    morphs:  list of (morph_name_jp, frame, weight)，可为 None
    返回写入的骨骼帧数。
    """
    # 按帧号排序（MMD 习惯，非强制但更规范）
    norm = []
    for rec in records:
        if len(rec) == 5:
            name, frame, pos, rot, interp = rec
        else:
            name, frame, pos, rot = rec
            interp = _DEFAULT_INTERP
        norm.append((int(frame), name, tuple(pos), tuple(rot), interp))
    norm.sort(key=lambda r: (r[1], r[0]))  # 按骨骼名再帧号

    out = bytearray()
    out += HEADER

    mn = model_name.encode("shift_jis")[:20]
    out += mn + b"\x00" * (20 - len(mn))

    out += struct.pack("<I", len(norm))
    for frame, name, pos, rot, interp in norm:
        out += encode_bone_name(name)
        out += struct.pack("<I", frame)
        out += struct.pack("<3f", *pos)
        out += struct.pack("<4f", *rot)
        if len(interp) != 64:
            interp = _DEFAULT_INTERP
        out += interp

    # --- morph 帧 (23 字节/帧: 15 name + 4 frame + 4 weight) ---
    morph_list = []
    for rec in (morphs or []):
        morph_list.append((rec[0], int(rec[1]), _clamp01(float(rec[2]))))
    morph_list.sort(key=lambda r: (r[0], r[1]))

    out += struct.pack("<I", len(morph_list))
    for name, frame, weight in morph_list:
        out += encode_morph_name(name)
        out += struct.pack("<I", frame)
        out += struct.pack("<f", weight)

    # 剩余段：全部写 0（字段必须存在）
    out += struct.pack("<I", 0)  # camera
    out += struct.pack("<I", 0)  # light
    out += struct.pack("<I", 0)  # shadow
    out += struct.pack("<I", 0)  # IK

    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(bytes(out))
    return len(norm)


__all__ = ["write_vmd", "default_interp", "encode_bone_name", "encode_morph_name"]
