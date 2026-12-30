"""L1 VMD 离线自动分析：低谷分段 → MotionIR v1 → 九宫格骨架图 → features。

接口（唯一公开入口）：
    extract_segments(path: Path, options=None) -> 生成器，逐段 yield 普通 dict：
      {'start','end','kind','motion','morphTracks','warnings','sheet','features'}
    - start/end：原片半开区间 [start, end)；motion 的帧号与 features.sampleFrames
      均为片内局部帧（0 起）。
    - kind：'reference'（足ＩＫ 可信，含 center/足ＩＫ 位移与 support）|
      'rotation_only'（IK 缺轨/段内有关闭帧，仅旋转权重）| 'expression'（仅表情）。
    - motion：严格 MotionIR v1 dict（expression 时为 None）；除 sheet 外全部
      JSON 安全原生类型。
    - sheet：JPEG bytes（3×3 九宫格，同 timeline 起止峰值 + 补帧，固定尺度）。

options（全部可选，缺省保持既有行为）：
    simplification: bool | str = True
        True  → 稀疏精简（standard 档）；False → 凡有值的帧全部输出。
        字符串分档（旋转容差 / 位置容差）：rough 0.04/0.006、
        standard 0.02/0.003、fine 0.006/0.001。
    segment_frames: int           定长分段（替代能量低谷切分），
                                  裁剪到 [1, MAX_SEGMENT]；段数超过
                                  MAX_SEGMENTS 明确拒绝（ValueError），
                                  不静默截断。
    frame_range: (start, end)     源片半开区间 [start, end)，只分析该窗口；
                                  越界 / 非法抛 ValueError。

硬限：源帧数超过 MAX_SOURCE_FRAMES 直接抛 ValueError（恶意 uint32 帧号会触发）；
段长 ≤ MAX_SEGMENT（lastFrame ≤ 599 < 600）；指定分段数超过 MAX_SEGMENTS 拒绝。

局限（详见 poses.py 模块注）：FK 折叠近似、neutral 假定 stand、足ＩＫ 世界坐标
按骨平移近似、插值还原切片边界用原片轨道的保持语义。
"""
from __future__ import annotations

import io
import math
import re
from pathlib import Path

from app.vmd_ops import vmd_lib
from app.motion_index import poses

MAX_SEGMENT = 600          # 单段最大帧数（end-start）
MIN_SEGMENT = 60           # 分段最小帧数
TARGET_SEGMENT = 150       # 分段长度目标：在该值附近找能量低谷
MAX_SOURCE_FRAMES = 20000  # 源帧数硬限（约 11 分钟 @30fps）
MAX_SEGMENTS = 48          # 段数硬限
REF_ENERGY = 0.25          # features 归一化参考能量

# simplification 字符串分档：(旋转容差, 位置容差)；True 兼容旧行为 = standard
_SIMPLIFICATION_LEVELS = {
    'rough': (0.04, 0.006),
    'standard': (0.02, 0.003),
    'fine': (0.006, 0.001),
}

_MOTION_RE = re.compile(
    r'^(全ての親|センター|センター2|グルーブ|グルーブ2|腰|下半身|上半身'
    r'|上半身2|上半身3|首|頭|[左右](肩|腕|ひじ|手首|足|ひざ|足首|足ＩＫ|つま先))$'
)
_PART_LABEL = {'肩': 'shoulder', '腕': 'arm', 'ひじ': 'elbow', '手首': 'wrist'}
_IK_VARIANT_RE = re.compile(r'[Ii][Kk]')


def _normalize_name(name):
    """常见骨名变体归一：半角 IK/ik/Ik → 全角 ＩＫ；肘 → ひじ。"""
    return _IK_VARIANT_RE.sub('ＩＫ', name).replace('肘', 'ひじ')


def _native_value(v, c):
    """motion-creation.ts:40：capture 量程权重 → 生成（原生）量程权重。

    captureChannel 加宽了肩摆/腕侧偏的量程；同一实际角度在生成量程下
    数值更大（原生上限更窄），超 1 由调用方截断并警告。
    """
    rng = poses.capture_channel(c)
    lim = rng['min'] if v < 0 else rng['max']
    base = c['min'] if v < 0 else c['max']
    if not lim or not base:
        return 0.0
    return v * (lim / base)


def _finite_max(vals):
    vals = [v for v in vals if math.isfinite(v)]
    return max(vals, default=0.0)


def extract_segments(path: Path, options=None):
    """逐段产出分析结果。非法文件头/截断由 vmd_lib.VMDParseError 原样抛出。

    options 见模块注（simplification / segment_frames / frame_range）。
    """
    opts = options or {}
    raw_simp = opts.get('simplification', True)
    if isinstance(raw_simp, str):
        if raw_simp not in _SIMPLIFICATION_LEVELS:
            raise ValueError(
                f'未知 simplification：{raw_simp!r}（可选 rough/standard/fine）')
        simplification = True
        rot_tol, pos_tol = _SIMPLIFICATION_LEVELS[raw_simp]
    elif raw_simp:
        simplification = True
        rot_tol, pos_tol = _SIMPLIFICATION_LEVELS['standard']
    else:
        simplification = False
        rot_tol, pos_tol = 0.0, 0.0
    segment_frames = opts.get('segment_frames')
    frame_range = opts.get('frame_range')

    vmd = vmd_lib.parse_vmd(path)
    n = vmd.duration_frames
    if n > MAX_SOURCE_FRAMES:
        raise ValueError(f'源帧数 {n} 超过上限 {MAX_SOURCE_FRAMES}（帧号异常或超长素材）')
    tracks: dict[str, list] = {}
    for name, keys in vmd.bones.items():
        norm = _normalize_name(name)
        if _MOTION_RE.match(norm):
            tracks.setdefault(norm, keys)
    energy = _energy_curve(tracks, n)

    # 窗口：frame_range 只分析源片的一段；缺省为全片
    if frame_range is None:
        w_start, w_end = 0, n
    else:
        try:
            w_start, w_end = int(frame_range[0]), int(frame_range[1])
        except (TypeError, ValueError, IndexError) as exc:
            raise ValueError('frame_range 必须是 (start, end) 整数对') from exc
        if not 0 <= w_start < w_end <= n:
            raise ValueError(f'frame_range 越界：({w_start}, {w_end})，源帧数 {n}')
    w_len = w_end - w_start

    if segment_frames is not None:
        seg_len = max(1, min(int(segment_frames), MAX_SEGMENT))
        spans = [(i, min(i + seg_len, w_len)) for i in range(0, w_len, seg_len)]
        if len(spans) > MAX_SEGMENTS:
            raise ValueError(
                f'指定分段数 {len(spans)} 超过上限 {MAX_SEGMENTS}（不静默截断）')
    else:
        spans = _segment_spans(w_len, energy[w_start:w_end])
    rig = poses.load_rig()
    for rel_start, rel_end in spans:
        seg = _analyze_segment(vmd, tracks, w_start + rel_start, w_start + rel_end,
                               rig, energy[w_start + rel_start:w_start + rel_end],
                               simplification, rot_tol, pos_tol)
        if seg is not None:
            yield seg


# --------------------------------------------------------------- 分段

def _energy_curve(tracks, n):
    """逐帧运动能量：相邻键的旋转弦距² + 平移²，按键区间摊平。"""
    e = [0.0] * n
    for keys in tracks.values():
        for a, b in zip(keys, keys[1:]):
            span = b.frame - a.frame
            if span <= 0:
                continue
            if not all(map(math.isfinite, (*a.pos, *a.rot, *b.pos, *b.rot))):
                continue  # 无效 VMD 字节：该键对不计入能量
            # q 与 -q 是同一旋转：取两种符号中更小的弦距²，避免假性能量翻倍
            dq = min(sum((a.rot[i] - b.rot[i]) ** 2 for i in range(4)),
                     sum((a.rot[i] + b.rot[i]) ** 2 for i in range(4)))
            dp = sum((a.pos[i] - b.pos[i]) ** 2 for i in range(3))
            per = (dq + dp) / span
            for f in range(a.frame, min(b.frame, n - 1)):
                e[f] += per
    return e


def _segment_spans(n, e):
    """低谷切分；段长 ≤ MAX_SEGMENT，连续半开覆盖 [0, n)。

    目标长度 TARGET_SEGMENT；片长超过段数预算时按 n/MAX_SEGMENTS 调宽，
    且下界即该目标，保证 48 段不丢尾段。平坦能量时取最接近目标的低谷。
    """
    if n <= MAX_SEGMENT:
        return [(0, n)]
    target = min(MAX_SEGMENT, max(TARGET_SEGMENT, -(-n // MAX_SEGMENTS)))
    spans: list[tuple[int, int]] = []
    start = 0
    while start < n:
        if n - start <= MAX_SEGMENT:
            spans.append((start, n))
            break
        lo = start + target
        hi = min(start + MAX_SEGMENT, n - 1)
        want = start + target
        candidates = [f for f in range(lo, hi + 1)
                      if e[f] <= e[f - 1] and (f + 1 >= n or e[f] <= e[f + 1])]
        pool = candidates or range(lo, hi + 1)
        best = min(pool, key=lambda f: (e[f], abs(f - want)))
        spans.append((start, best))
        start = best
    return spans


# --------------------------------------------------------------- 段分析

def _sample_segment(tracks, start, length):
    """{骨名: [(pos, rot), ...]}，局部帧 0..length-1，越界保持首/末帧。"""
    return {name: [poses.sample_bone_track(keys, start + f) for f in range(length)]
            for name, keys in tracks.items()}


def _ik_states(vmd, start, length):
    """逐局部帧的足ＩＫ 启用状态；无 IK 记录时视为启用（兼容无 IK 段导出）。"""
    sides = {'左足ＩＫ': '左', '右足ＩＫ': '右'}
    enabled = {'左': True, '右': True}
    ik = sorted(vmd.ik, key=lambda item: item[0])
    states: list[dict] = []
    ptr = 0
    for f in range(length):
        frame = start + f
        while ptr < len(ik) and ik[ptr][0] <= frame:
            for name, on in ik[ptr][1]:
                side = sides.get(_normalize_name(name))
                if side:
                    enabled[side] = bool(on)
            ptr += 1
        states.append(dict(enabled))
    return states


def _r3(v):
    """JS Math.round(v*1000)/1000 的半进位等价。"""
    sign = -1.0 if v < 0 else 1.0
    return sign * (math.floor(abs(v) * 1000 + 0.5) / 1000)


def _bounded(v, limit):
    """JSON 安全化：非有限归零，越界截断（权重用 1，坐标用 100）。"""
    if not math.isfinite(v):
        return 0.0
    return max(-limit, min(limit, v))


def _analyze_segment(vmd, tracks, start, end, rig, e,
                     simplification=True, rot_tol=0.02, pos_tol=0.003):
    length = end - start
    last = length - 1
    warnings: list[str] = []
    samples = _sample_segment(tracks, start, length)
    morphs_local: dict[str, list] = {}
    for name, keys in vmd.morphs.items():
        # 无效 VMD 字节的 NaN / Infinity 权重直接丢弃，保证 JSON 安全落盘
        local = [[f - start, w] for f, w in keys
                 if start <= f < end and math.isfinite(w)]
        if local:
            morphs_local[name] = local
    motion_names = [name for name, keys in tracks.items()
                    if keys and keys[0].frame < end and keys[-1].frame >= start]

    if not motion_names:
        if not morphs_local:
            return None  # 无可用轨道：跳过
        frames = _pick_frames([0.0] * (last + 1), last)
        totals = [0.0] * (last + 1)
        for keys in morphs_local.values():
            for f, w in keys:
                if math.isfinite(w):  # 无效 VMD 字节的 NaN 权重不计入
                    totals[f] += w
        sheet = _draw_sheet(rig, samples, start, frames, morph_totals=totals)
        return {
            'start': start, 'end': end, 'kind': 'expression', 'motion': None,
            'morphTracks': morphs_local,
            'warnings': ['表情片段，无身体轨道'],
            'sheet': sheet, 'features': _expression_features(frames, morphs_local),
        }

    # --- IK 可信判定（encoder.ts encodeMotionWeights 的 missing 语义）---
    # ★ 关闭帧只看本段 [start, end) 内的：别段关闭不应拖累本段的 dense 判定。
    missing: list[str] = []
    for name in ('左足ＩＫ', '右足ＩＫ'):
        if not tracks.get(name):
            missing.append(f'{name} 缺少控制轨')
        for frame, entries in vmd.ik:
            if not start <= frame < end:
                continue
            if any(_normalize_name(nm) == name and not enabled for nm, enabled in entries):
                missing.append(f'{name} 第 {frame} 帧关闭，不能用全程 IK 还原')
                break
    dense = not missing
    space = None
    if dense:
        try:
            space = poses.calibrate(rig)
        except ValueError as exc:
            dense = False
            missing.append(f'IK 空间标定失败：{exc}')

    plans_warnings: list[str] = []
    plans = poses.build_plans(rig, tracks, plans_warnings, channels=poses.ROTATION_CHANNELS)
    neutral = poses.rest_pose_stand(rig) if rig else {}
    overflow: set[str] = set()

    # --- 逐帧读取：capture 量程权重 → 生成（原生）量程带符号值 ---
    values: dict[int, list[float]] = {}
    for ci, c in enumerate(poses.ROTATION_CHANNELS):
        values[ci] = [0.0] * (last + 1)
    positions = [None] * (last + 1)
    fk_frames: list[dict] = [None] * (last + 1)
    truncated: set[str] = set()
    for f in range(last + 1):
        weights = poses.read_weights(plans, neutral, samples, f, overflow)
        for ci, c in enumerate(poses.ROTATION_CHANNELS):
            w = weights.get(c['group'], {})
            v = _native_value(w.get(c['positive'], 0.0) - w.get(c['negative'], 0.0), c)
            if abs(v) > 1.00001:
                # capture 量程宽于生成量程：截断并警告（motion-creation.ts:41）
                truncated.add(f"{c['group']}.{c['negative'] if v < 0 else c['positive']} 已按生成量程截断")
                v = max(-1.0, min(1.0, v))
            values[ci][f] = v
        if dense:
            fk = poses.fk_pose(rig, samples, f)
            fk_frames[f] = fk
            positions[f] = {
                'center': space['project'](poses._sub(fk['センター'][0], space['center'])),
                'leftFootIk': space['project'](poses._sub(fk['左足ＩＫ'][0], space['left']['anchor'])),
                'rightFootIk': space['project'](poses._sub(fk['右足ＩＫ'][0], space['right']['anchor'])),
            }

    # --- 触地观测与支撑段（仅 dense；双侧 contacts 一次 lock）---
    support: list[dict] = []
    if dense:
        contacts: list[dict] = []
        for side, jp in (('left', '左'), ('right', '右')):
            obs = poses.observe(fk_frames, side, jp + '足首',
                                rig[jp + '足首'].pos[1], space['L'])
            contacts.extend(obs['contacts'])
        if contacts:
            support = poses.lock_contacts(positions, contacts)

    # --- 精简（describeMotionExample.reduce + sparse.select）---
    # simplification=False 时不做稀疏精简：凡有值的帧全部写出。
    rows: dict[int, dict] = {}

    def reduce(ch_vals, tolerance, anchors, write):
        if not any(abs(v) >= 5e-4 for v in ch_vals):
            return
        if simplification:
            keep = set(anchors)
            poses.select(ch_vals, anchors, rot_tol, keep)
        else:
            keep = {f for f in range(last + 1) if abs(ch_vals[f]) >= 5e-4}
        for f in sorted(keep):
            write(rows.setdefault(f, {'frame': f}), _r3(ch_vals[f]))

    for ci, c in enumerate(poses.ROTATION_CHANNELS):
        def write(key, v, c=c):
            group = key.setdefault('weights', {}).setdefault(c['group'], {})
            group[c['negative'] if v < 0 else c['positive']] = abs(_bounded(v, 1.0))
        reduce(values[ci], rot_tol, [0, last], write)

    if dense:
        anchors = {0, last}
        for s in support:
            anchors.add(s['from'])
            anchors.add(s['to'] - 1)
        for field in ('center', 'leftFootIk', 'rightFootIk'):
            chans = {axis: [_bounded(p[field][axis], 100.0) for p in positions]
                     for axis in ('right', 'up', 'forward')}
            if not any(abs(v) >= 5e-4 for vals in chans.values() for v in vals):
                continue
            if simplification:
                keep = set(anchors)
                for vals in chans.values():
                    poses.select(vals, anchors, pos_tol, keep)
            else:
                keep = {f for f in range(last + 1)
                        if any(abs(chans[a][f]) >= 5e-4 for a in ('right', 'up', 'forward'))}
            for f in sorted(keep):
                key = rows.setdefault(f, {'frame': f})
                d = key.setdefault(field, {})
                for axis in ('right', 'up', 'forward'):
                    d[axis] = _r3(_bounded(positions[f][field][axis], 100.0))

    keys = sorted(rows.values(), key=lambda k: k['frame'])
    if not keys:
        warnings.append('未提取到非零生成通道')

    # swingRange 标记保留以兼容既有测试；注意 motion-creation.ts:19 的生成模式
    # IR 不带该标记，且 decoder.ts:65 生成模式拒绝 swingRange（详见交付报告）。
    motion = {
        'version': 1, 'fps': 30, 'base': 'neutral', 'space': 'start_leg',
        'interpolation': 'linear', 'swingRange': 'capture', 'lastFrame': last,
        'keys': keys, 'support': support,
    }
    kind = 'reference' if dense else 'rotation_only'
    warnings.extend(sorted(plans_warnings))
    warnings.extend(sorted(overflow))
    warnings.extend(sorted(truncated))
    warnings.extend(missing)
    warnings.append('足ＩＫ 世界坐标按骨平移近似（IK 父链视为静止）')
    warnings.append('FK 近似：肩P/肩C/腕捩等中间骨折叠为关键骨直连')

    frames = _pick_frames(e, last)
    sheet = _draw_sheet(rig, samples, start, frames, ik_states=_ik_states(vmd, start, length))
    features = _features(values, keys, positions, space, frames, e)
    return {
        'start': start, 'end': end, 'kind': kind, 'motion': motion,
        'morphTracks': morphs_local,
        'warnings': warnings, 'sheet': sheet, 'features': features,
    }


# --------------------------------------------------------------- 九宫格

def _pick_frames(e, last):
    """首尾必选；优先能量峰值与转折，平坦能量退化为等距采样（升序去重）。

    峰值按密度筛选：相邻两峰至少间隔 2 帧，避免九宫格挤在同一处。
    """
    n = last + 1
    if n <= 1:
        return [0]
    if n <= 9:
        return list(range(n))
    mean = sum(e) / n
    peaks = [f for f in range(1, last)
             if e[f] >= e[f - 1] and e[f] >= e[f + 1] and e[f] > mean]
    peaks.sort(key=lambda f: (-e[f], f))
    turns = [f for f in range(1, last)
             if (e[f] - e[f - 1]) * (e[f + 1] - e[f]) < 0]
    extras: list[int] = []
    for f in peaks + turns:
        if len(extras) == 7:
            break
        if 0 < f < last and f not in extras and all(abs(f - p) >= 2 for p in extras):
            extras.append(f)
    for i in range(1, 8):
        if len(extras) == 7:
            break
        f = round(last * i / 8)
        if 0 < f < last and f not in extras:
            extras.append(f)
    picks = [0, *extras, last]
    return sorted(set(f for f in picks if 0 <= f <= last))


_CELL = 160
_SPINE_EDGES = (('センター', '腰'), ('腰', '上半身'), ('上半身', '上半身3'),
                ('上半身3', '上半身2'), ('上半身2', '首'), ('首', '頭'))
_LEFT = (70, 130, 220)    # 角色左侧（蓝）
_RIGHT = (230, 120, 50)   # 角色右侧（橙）
_GRAY = (100, 100, 100)


def _draw_sheet(rig, samples, start, frames, morph_totals=None, ik_states=None):
    """3×3 九宫格：固定尺度、角色中心跟拍、Z 斜投影；帧号为片内局部帧。"""
    from PIL import Image, ImageDraw

    canvas = Image.new('RGB', (_CELL * 3, _CELL * 3), 'white')
    draw = ImageDraw.Draw(canvas)
    scale = None
    if rig:
        height = rig['頭'].pos[1] - rig['左足首'].pos[1]
        if height > 1e-6:
            scale = 130.0 / height

    edges = list(_SPINE_EDGES)
    edges.append(('左肩', '右肩'))
    for side in ('左', '右'):
        edges += [(side + '肩', side + '腕'), (side + '腕', side + 'ひじ'),
                  (side + 'ひじ', side + '手首'), (side + '足', side + 'ひざ'),
                  (side + 'ひざ', side + '足首'), (side + '足首', side + 'つま先')]

    for i, local in enumerate(frames):
        x0, y0 = (i % 3) * _CELL, (i // 3) * _CELL
        draw.rectangle((x0, y0, x0 + _CELL - 1, y0 + _CELL - 1), outline=(210, 210, 210))
        draw.text((x0 + 4, y0 + 4), f'f{local}', fill=(30, 30, 30))
        if scale:
            pose = poses.fk_pose(rig, samples, local)
            world = dict(pose)
            center = world['センター'][0]

            def to_screen(p):
                dx, dz = p[0] - center[0], p[2] - center[2]
                return (x0 + _CELL * 0.5 + dx * scale + dz * scale * 0.18,
                        y0 + _CELL - 10 - (p[1] - rig['左足首'].pos[1]) * scale)

            def clip(pt):
                return (min(max(pt[0], x0 + 2), x0 + _CELL - 3),
                        min(max(pt[1], y0 + 2), y0 + _CELL - 3))

            # IK 仅控制启用的脚踝端；髋/膝保持 FK，缺 IK 轨不覆盖。
            ik_on = ik_states[local] if ik_states else {'左': True, '右': True}
            for side in ('左', '右'):
                if not ik_on.get(side) or not samples.get(side + '足ＩＫ'):
                    continue
                ik = pose[side + '足ＩＫ'][0]
                ankle, toe = side + '足首', side + 'つま先'
                world[ankle] = (ik, pose[ankle][1])
                toe_pos = poses._add(ik, poses._sub(pose[toe][0], pose[ankle][0]))
                world[toe] = (toe_pos, pose[toe][1])

            for a, b in edges:
                color = _GRAY
                if a.startswith('左') or b.startswith('左'):
                    color = _LEFT
                elif a.startswith('右') or b.startswith('右'):
                    color = _RIGHT
                pa, pb = clip(to_screen(world[a][0])), clip(to_screen(world[b][0]))
                if all(map(math.isfinite, (*pa, *pb))):
                    draw.line((pa, pb), fill=color, width=2)

            head, head_rot = world['頭'][0], world['頭'][1]
            facing = poses._scale(poses.qturn(head_rot, (0.0, 0.0, -1.0)),
                                 poses._len(rig['頭'].offset) * 0.8)
            pa, pb = clip(to_screen(head)), clip(to_screen(poses._add(head, facing)))
            if all(map(math.isfinite, (*pa, *pb))):
                draw.line((pa, pb), fill=(30, 30, 30), width=2)

            for name in world:
                if name.endswith(('肩', '腕', 'ひじ', '手首', '足', 'ひざ', '足首', '頭', '腰', 'センター')):
                    cx, cy = clip(to_screen(world[name][0]))
                    if all(map(math.isfinite, (cx, cy))):
                        draw.ellipse((cx - 2, cy - 2, cx + 2, cy + 2), fill=_GRAY)
        if morph_totals:
            width = min(_CELL - 8, round((_CELL - 8) * morph_totals[local]))
            if width > 0:
                draw.rectangle((x0 + 4, y0 + _CELL - 10, x0 + 4 + width, y0 + _CELL - 5),
                               fill=(150, 60, 180))
    buf = io.BytesIO()
    canvas.save(buf, 'JPEG', quality=80)
    return buf.getvalue()


# --------------------------------------------------------------- features

def _features(values, keys, positions, space, frames, e):
    last = len(e) - 1
    mean_e = sum(e) / max(1, len(e))
    p90 = sorted(e)[int(0.9 * (len(e) - 1))]

    # parts / side：来自精简后实际写出的权重（keys 为关键帧 dict 列表）
    parts: set[str] = set()
    left_active = right_active = False
    max_weight = 0.0
    for key in keys:
        for group, d in key.get('weights', {}).items():
            if group == 'waist':
                parts.add('waist')
                continue
            if group in ('pelvis', 'torso', 'head'):
                parts.add(group)
                continue
            side = 'left' if group == 'left' else 'right'
            if any(d.values()):
                if side == 'left':
                    left_active = True
                else:
                    right_active = True
            for v in d.values():
                max_weight = max(max_weight, v)
            # 按通道名反查部位
            for c in poses.ROTATION_CHANNELS:
                if c['group'] == group and (c['positive'] in d or c['negative'] in d):
                    parts.add(f'{side}_{_PART_LABEL[c["part"]]}')
    foot_moves = {'left': 0.0, 'right': 0.0}
    center_disp = 0.0
    if space and positions:
        base = positions[0]
        for side, field in (('left', 'leftFootIk'), ('right', 'rightFootIk')):
            foot_moves[side] = _finite_max(
                math.sqrt(sum((p[field][a] - base[field][a]) ** 2
                              for a in ('right', 'up', 'forward')))
                for p in positions)
        foot_move = max(foot_moves.values())
        center_disp = _finite_max(math.sqrt(sum(p['center'][a] ** 2 for a in ('right', 'up', 'forward')))
                                  for p in positions)
        if center_disp > 0.01:
            parts.add('center')
        if foot_move > 0.02:  # positions 已按腿长归一，不再乘 L
            parts.add('foot_ik')

    side = 'both' if left_active and right_active else 'left' if left_active else 'right' if right_active else 'unknown'

    # footwork：仅双 IK 全程可用且至少一侧有真实控制点位移。
    # 旋转、FK 落地估计、静态 support 都不算步态证据。
    if space and positions:
        footwork = any(v > 0.02 for v in foot_moves.values())
    else:
        footwork = False

    # attributes
    speed = min(100, round(100 * p90 / REF_ENERGY))
    energy_attr = min(100, round(100 * mean_e / REF_ENERGY))
    amplitude = round(100 * max_weight)
    if last > 0:
        jerk = sum(abs(e[f] - e[f - 1]) for f in range(1, len(e))) / (len(e) - 1)
        smoothness = 100 - min(100, round(100 * jerk / 0.5))
        peaks = sum(1 for f in range(1, len(e) - 1) if e[f] > e[f - 1] and e[f] >= e[f + 1] and e[f] > mean_e)
        seconds = max(last / 30.0, 1e-9)
        rhythm = min(100, round(100 * peaks / seconds)) if last >= 30 else None
    else:
        smoothness = None
        rhythm = None
    displacement = None
    if space and positions:
        displacement = min(100, round(100 * center_disp))
    active_channels = sum(1 for ci in values if max((abs(v) for v in values[ci]), default=0.0) >= 0.02)
    complexity = round(100 * active_channels / len(poses.ROTATION_CHANNELS))
    if side == 'unknown':
        symmetry = None
    else:
        pairs = [(ci_l, ci_r) for ci_l, ci_r in zip(
            [i for i, c in enumerate(poses.ROTATION_CHANNELS) if c['group'] == 'left'],
            [i for i, c in enumerate(poses.ROTATION_CHANNELS) if c['group'] == 'right'])]
        # 左右通道按 (part, axis) 对齐（索引序一致）
        diffs = [abs(values[a][f] - values[b][f]) for a, b in pairs for f in range(len(e))]
        symmetry = max(0, 100 - round(100 * (sum(diffs) / max(1, len(diffs)))) if diffs else None)

    return {
        'parts': sorted(parts),
        'side': side,
        'footwork': footwork,
        'sampleFrames': frames,
        'attributes': {
            'speed': speed, 'amplitude': amplitude, 'energy': energy_attr,
            'smoothness': smoothness, 'rhythm': rhythm, 'displacement': displacement,
            'complexity': complexity, 'symmetry': symmetry,
        },
    }


def _expression_features(frames, morphs_local):
    total = sum(max((w for _, w in keys if math.isfinite(w)), default=0.0)
                for keys in morphs_local.values())
    total = max(0.0, min(1.0, total))  # 负权重 / 超界都夹回 0..1，保证 0..100
    return {
        'parts': ['morph'],
        'side': 'unknown',
        'footwork': False,
        'sampleFrames': frames,
        'attributes': {
            'speed': None, 'amplitude': round(100 * total), 'energy': None,
            'smoothness': None, 'rhythm': None, 'displacement': None,
            'complexity': round(100 * total), 'symmetry': None,
        },
    }


__all__ = ['extract_segments', 'MAX_SEGMENT', 'MAX_SOURCE_FRAMES']