"""标准骨架姿态层：FK、四元数/欧拉、轨道插值采样、通道表、空间投影。

移植真源（前端，逐函数对应）：
  - ``lib/animation.ts``        quatToEulerYXZ（弧度版，此处转角度）
  - ``doc/hand-refine.ts``      rigPose 的 FK 公式 / align / turn
  - ``doc/clip-ops.ts``         bezierEase / slerp / sampleBoneTrack
  - ``doc/initial-pose.ts``     restPose('stand') 中立站姿角
  - ``doc/upper-body-pose.ts``  通道表（编辑器 27 + codec 补充 9）、
                                 neutralRotationReader 的读取语义、splitSwingTwist
  - ``doc/motion-codec/decoder.ts``    calibrate 空间投影与腿长归一化
  - ``doc/motion-codec/reconstruction.ts`` observe 触地观测
  - ``io/vmd.ts``               decodeInterpolation（64 字节 → 4 条 Bézier）

★ 局限（务必在结果 warnings 之外向调用方说明）：
  1. standard_skeleton.json 只带 29 根关键骨坐标。左肩P/左肩C/左腕捩/手捩等
     中间骨被「折叠」为关键骨直连父链，偏移取关键骨静止坐标差。静止帧世界坐标
     与 JSON 精确一致；运动期间是 FK 近似。
  2. 足ＩＫ 视为根级骨：世界坐标 ≈ 静止锚点 + 自身平移（假定 IK 父链静止）。
  3. 中立姿势假定 restPose('stand')：除左右腕/ひじ 有站姿角外全为单位旋转。
  4. 上半身链固定为 上半身→上半身3→上半身2（torsoChain 的 legacy 份额只影响
     求解器，读取不需要份额）。
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

_IDENT: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 1.0)
_ZERO: tuple[float, float, float] = (0.0, 0.0, 0.0)
_RAD = math.pi / 180.0

# --------------------------------------------------------------- 向量/四元数

def _sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _add(a, b):
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


def _scale(a, s):
    return (a[0] * s, a[1] * s, a[2] * s)


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _len(a):
    return math.sqrt(_dot(a, a))


def _unit(a):
    n = _len(a)
    return _scale(a, 1.0 / n) if n > 1e-12 else _ZERO


def _qnorm(q):
    n = math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3])
    if n <= 1e-12:
        return _IDENT
    return (q[0] / n, q[1] / n, q[2] / n, q[3] / n)


def qmul(a, b):
    """hand-refine.ts 的 mul（含归一化）。"""
    w = a[3] * b[3] - _dot(a[:3], b[:3])
    v = _add(_add(_scale(a, b[3]), _scale(b, a[3])), _cross(a[:3], b[:3]))
    return _qnorm((v[0], v[1], v[2], w))


def qinv(q):
    return (-q[0], -q[1], -q[2], q[3])


def qturn(q, v):
    """hand-refine.ts 的 turn：q*v 的旋转向量形式。"""
    return _add(v, _scale(_cross(q[:3], _add(_scale(v, q[3]), _cross(q[:3], v))), 2.0))


def qalign(a, b):
    """align(a,b)：把单位向量 a 转到单位向量 b 的最短弧四元数。"""
    u, v = _unit(a), _unit(b)
    w = 1.0 + _dot(u, v)
    if w > 1e-8:
        return _qnorm((*_cross(u, v), w))
    # 反向向量（180°）：cross 为 0，任取垂直轴构造半周旋转。
    ax, ay, az = (abs(u[0]), abs(u[1]), abs(u[2]))
    e = (1.0, 0.0, 0.0) if ax <= ay and ax <= az else (0.0, 1.0, 0.0) if ay <= az else (0.0, 0.0, 1.0)
    return (*_unit(_cross(u, e)), 0.0)


def quat_to_euler_deg(q):
    """animation.ts quatToEulerYXZ（YXZ，x=asin(-r12)）转角度。"""
    x, y, z, w = q
    r02 = 2 * (x * z + y * w)
    r10 = 2 * (x * y + z * w)
    r11 = 1 - 2 * (x * x + z * z)
    r12 = 2 * (y * z - x * w)
    r22 = 1 - 2 * (x * x + y * y)
    ex = math.asin(max(-1.0, min(1.0, -r12)))
    ca = math.cos(ex)
    if abs(ca) > 1e-6:
        return (math.degrees(ex), math.degrees(math.atan2(r02, r22)), math.degrees(math.atan2(r10, r11)))
    return (math.degrees(ex), math.degrees(math.atan2(r02, r22)), 0.0)


def split_swing_twist(q):
    """upper-body-pose.ts splitSwingTwist：骨长 Z 基中分离摆动(XY)与扭转(Z)。"""
    norm = math.hypot(q[2], q[3])
    if norm < 1e-8:
        raise ValueError('手臂摆动接近 180°，无法可靠分离扭转')
    sign = -1.0 if q[3] < 0 else 1.0
    twist = (0.0, 0.0, q[2] / norm, q[3] / norm)
    swing = qmul(q, qinv(twist))
    r = math.hypot(swing[0], swing[1])
    k = 2 * math.atan2(r, swing[3]) / (r * _RAD) if r > 1e-12 else 0.0
    return (swing[0] * k, swing[1] * k, 2 * math.atan2(sign * twist[2], sign * twist[3]) / _RAD)


# --------------------------------------------------------------- 轨道插值

def decode_interp(raw):
    """io/vmd.ts decodeInterpolation：64 字节 → {tx,ty,tz,rot} 各 2 控制点。

    通道 c 的副本起点在 c*16：x1=+0, y1=+4, x2=+8, y2=+12（0–127）。
    """
    def read(c):
        base = c * 16
        return ((raw[base], raw[base + 4]), (raw[base + 8], raw[base + 12]))
    return {'tx': read(0), 'ty': read(1), 'tz': read(2), 'rot': read(3)}


_LINEAR_CP = ((20, 20), (107, 107))


def bezier_ease(cp, t):
    """clip-ops.ts bezierEase：端点精确 0/1，近线性直接返回，18 次二分。"""
    p0 = cp[0] if cp else _LINEAR_CP[0]
    p1 = cp[1] if cp else _LINEAR_CP[1]
    x1, y1 = p0[0] / 127.0, p0[1] / 127.0
    x2, y2 = p1[0] / 127.0, p1[1] / 127.0
    t = max(0.0, min(1.0, t))
    if t <= 0:
        return 0.0
    if t >= 1:
        return 1.0
    if abs(x1 - y1) < 1e-6 and abs(x2 - y2) < 1e-6:
        return t

    def bez(a, b, s):
        u = 1 - s
        return 3 * u * u * s * a + 3 * u * s * s * b + s * s * s

    lo, hi, mid = 0.0, 1.0, 0.5
    for _ in range(18):
        mid = (lo + hi) / 2
        if bez(x1, x2, mid) < t:
            lo = mid
        else:
            hi = mid
    return bez(y1, y2, mid)


def slerp(a, b, t):
    """clip-ops.ts slerp（最短弧；夹角极小退化为线性插值）。"""
    cos = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
    bx, by, bz, bw = b
    if cos < 0:
        cos = -cos
        bx, by, bz, bw = -bx, -by, -bz, -bw
    if cos > 0.9995:
        q = (a[0] + (bx - a[0]) * t, a[1] + (by - a[1]) * t,
             a[2] + (bz - a[2]) * t, a[3] + (bw - a[3]) * t)
        n = math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]) or 1.0
        return (q[0] / n, q[1] / n, q[2] / n, q[3] / n)
    theta = math.acos(cos)
    sin_t = math.sin(theta)
    wa = math.sin((1 - t) * theta) / sin_t
    wb = math.sin(t * theta) / sin_t
    return (a[0] * wa + bx * wb, a[1] * wa + by * wb, a[2] * wa + bz * wb, a[3] * wa + bw * wb)


def sample_bone_track(track, frame):
    """clip-ops.ts sampleBoneTrack：区间末端键的插值曲线；越界保持首/末帧。

    track 为 vmd_lib.BoneKey 列表（按帧升序）。返回 (pos, rot) 或 None（空轨）。
    """
    if not track:
        return None
    if frame <= track[0].frame:
        return track[0].pos, track[0].rot
    last = track[-1]
    if frame >= last.frame:
        return last.pos, last.rot
    lo, hi = 0, len(track) - 1
    while hi - lo > 1:
        mid = (lo + hi) >> 1
        if track[mid].frame <= frame:
            lo = mid
        else:
            hi = mid
    prev, nxt = track[lo], track[hi]
    span = nxt.frame - prev.frame
    if span <= 0:
        return nxt.pos, nxt.rot
    raw = (frame - prev.frame) / span
    interp = decode_interp(nxt.interp) if len(nxt.interp) >= 64 else decode_interp(_default_interp())
    t_rot = bezier_ease(interp['rot'], raw)
    t_x = bezier_ease(interp['tx'], raw)
    t_y = bezier_ease(interp['ty'], raw)
    t_z = bezier_ease(interp['tz'], raw)
    pos = tuple(prev.pos[i] + (nxt.pos[i] - prev.pos[i]) * t for i, t in enumerate((t_x, t_y, t_z)))
    rot = slerp(prev.rot, nxt.rot, t_rot)
    return pos, rot


@lru_cache(maxsize=1)
def _default_interp():
    """与 vmd_export.default_interp 一致的线性插值字节（避免循环依赖）。"""
    return bytes([20] * 8 + [107] * 8 + [1] + [0] * 47)


# --------------------------------------------------------------- 骨架与 FK

@dataclass(frozen=True)
class Bone:
    name: str
    parent: str | None       # 折叠后父骨名；None = 根级（ centres/足ＩＫ）
    pos: tuple               # 静止世界坐标（JSON 原值）
    offset: tuple            # 相对父骨的静止偏移 = pos(child) - pos(parent)


# 折叠父链：中间骨（肩P/肩C/腕捩/手捩/足IK親 等）并入关键骨直连。
_CHAINS: tuple[tuple[str, str | None], ...] = (
    ('全ての親', None),
    ('センター', '全ての親'),
    ('腰', 'センター'),
    ('下半身', '腰'),
    ('上半身', '腰'),
    ('上半身3', '上半身'),
    ('上半身2', '上半身3'),
    ('首', '上半身2'),
    ('頭', '首'),
    ('左肩', '上半身2'),
    ('右肩', '上半身2'),
    ('左腕', '左肩'),
    ('右腕', '右肩'),
    ('左ひじ', '左腕'),
    ('右ひじ', '右腕'),
    ('左手首', '左ひじ'),
    ('右手首', '右ひじ'),
    ('左足', '下半身'),
    ('右足', '下半身'),
    ('左ひざ', '左足'),
    ('右ひざ', '右足'),
    ('左足首', '左ひざ'),
    ('右足首', '右ひざ'),
    ('左つま先', '左足首'),
    ('右つま先', '右足首'),
    ('左足ＩＫ', None),   # 根级近似：世界坐标 ≈ 锚点 + 平移
    ('右足ＩＫ', None),
)

_SKELETON_JSON = Path(__file__).resolve().parents[1] / 'ai' / 'tools' / 'standard_skeleton.json'


@lru_cache(maxsize=1)
def load_rig():
    """读标准骨架 JSON，构建折叠 FK 骨架。失败返回 None（调用方降级并警告）。"""
    try:
        data = json.loads(_SKELETON_JSON.read_text(encoding='utf-8'))
        rows = {str(b.get('name')): b for b in data.get('key_bones') or []}
        rig: dict[str, Bone] = {}
        for name, parent in _CHAINS:
            row = rows.get(name)
            if not row:
                return None
            pos = row.get('pos')
            if not isinstance(pos, (list, tuple)) or len(pos) != 3:
                return None
            pos = (float(pos[0]), float(pos[1]), float(pos[2]))
            offset = _ZERO if parent is None else _sub(pos, rig[parent].pos)
            rig[name] = Bone(name, parent, pos, offset)
        return rig
    except Exception:  # noqa: BLE001 - 骨架数据坏了不该打断分析
        return None


def fk_pose(rig, samples, frame_index):
    """rigPose 折叠版：samples 为 {骨名: [(pos, rot), ...]}（局部帧索引）。

    返回 {骨名: (pos, rot)}。缺失轨道用单位旋转/零平移。
    """
    def sampled(name, f):
        s = samples.get(name)
        if not s:
            return _ZERO, _IDENT
        f = max(0, min(f, len(s) - 1))
        return s[f]

    cache: dict[str, tuple] = {}

    def get(name):
        hit = cache.get(name)
        if hit is not None:
            return hit
        bone = rig[name]
        k_pos, k_rot = sampled(name, frame_index)
        if bone.parent is None:
            pose = (_add(bone.pos, k_pos), k_rot)
        else:
            p_par, q_par = get(bone.parent)
            pose = (_add(p_par, qturn(q_par, _add(bone.offset, k_pos))), qmul(q_par, k_rot))
        cache[name] = pose
        return pose

    return {name: get(name) for name in rig}


def rest_pose_stand(rig):
    """initial-pose.ts restPose(rig,'stand',[])：仅左右腕/ひじ 有站姿角。"""
    joints: dict[str, tuple] = {}
    for side in ('左', '右'):
        a, b, c = rig[side + '腕'].pos, rig[side + 'ひじ'].pos, rig[side + '手首'].pos
        sign = math.copysign(1.0, b[0] - a[0]) or (1.0 if side == '左' else -1.0)

        def direction(angle, forward=0.0):
            return (sign * math.cos(angle * _RAD), math.sin(angle * _RAD), -forward)

        upper = direction(-78.0)
        lower = direction(-88.0, 0.12)
        arm = qalign(_sub(b, a), upper)
        joints[side + '腕'] = arm
        joints[side + 'ひじ'] = qalign(_sub(c, b), qturn(qinv(arm), lower))
    return joints


# --------------------------------------------------------------- 通道表

def _build_channels():
    editor: list[dict] = []

    def ch(group, part, axis, pos, neg, mx, mn, sign=1):
        editor.append(dict(group=group, part=part, axis=axis, positive=pos,
                           negative=neg, max=mx, min=mn, sign=sign, limit=True))

    for group, forward, back, yaw, roll in (
        ('pelvis', 50, 35, 45, 25), ('torso', 60, 10, 30, 35), ('head', 40, 50, 60, 35),
    ):
        ch(group, group, 'x', 'pitch_backward', 'pitch_forward', back, forward)
        ch(group, group, 'y', 'yaw_right', 'yaw_left', yaw, yaw)
        ch(group, group, 'z', 'roll_right', 'roll_left', roll, roll)
    for axis in ('x', 'y', 'z'):
        ch('pelvis', 'center', axis, 'position_' + axis, '', 1, 1)
    for group, bone in (('leftFootIk', '左足ＩＫ'), ('rightFootIk', '右足ＩＫ')):
        for axis in ('x', 'y', 'z'):
            ch(group, bone, axis, 'position_' + axis, '', 1, 1)
    for group in ('left', 'right'):
        s = 1 if group == 'left' else -1
        ch(group, '肩', 'x', 'shoulder_up', 'shoulder_down', 35, 10, -s)
        ch(group, '肩', 'y', 'shoulder_forward', 'shoulder_back', 25, 10)
        ch(group, '腕', 'x', 'arm_up', 'arm_down', 95, 50, -s)
        ch(group, '腕', 'y', 'arm_forward', 'arm_back', 90, 35)
        ch(group, '腕', 'z', 'arm_in', 'arm_out', 55, 70, -s)
        ch(group, 'ひじ', 'y', 'elbow_flex', '', 145, 0)
        ch(group, 'ひじ', 'z', 'pronation', 'supination', 80, 80, -s)
        ch(group, '手首', 'x', 'wrist_extend', 'wrist_flex', 60, 65, -s)
        ch(group, '手首', 'y', 'radial', 'ulnar', 20, 30)

    codec: list[dict] = []

    def cch(group, part, axis, pos, neg, sign=1):
        codec.append(dict(group=group, part=part, axis=axis, positive=pos,
                          negative=neg, max=180, min=180, sign=sign, limit=False))

    for group in ('left', 'right'):
        s = 1 if group == 'left' else -1
        cch(group, 'ひじ', 'x', 'elbow_swing_up', 'elbow_swing_down', -s)
        cch(group, '肩', 'z', 'shoulder_twist_in', 'shoulder_twist_out', -s)
        cch(group, '手首', 'z', 'wrist_twist_in', 'wrist_twist_out', -s)
    for axis, pos, neg in (('x', 'pitch_backward', 'pitch_forward'),
                           ('y', 'yaw_right', 'yaw_left'), ('z', 'roll_right', 'roll_left')):
        cch('waist', '腰', axis, pos, neg)
    return editor, codec


_EDITOR, _CODEC = _build_channels()
_is_displacement = lambda c: c['part'] == 'center' or c['group'] in ('leftFootIk', 'rightFootIk')
ROTATION_CHANNELS = [c for c in _EDITOR if not _is_displacement(c)]          # 输出用 27 条
MOTION_CHANNELS = [c for c in _EDITOR + _CODEC if not _is_displacement(c)]   # 读取用 36 条


def capture_channel(c):
    """upper-body-pose.ts captureChannel：V2 肩摆/腕侧偏的宽量程。"""
    if c['part'] == '肩' and c['axis'] != 'z':
        return dict(c, min=45, max=45, limit=False)
    if c['part'] == '手首' and c['axis'] == 'y':
        return dict(c, min=60, max=60, limit=False)
    return c


# --------------------------------------------------------------- 读取计划

def _arm_basis(rig, group, part):
    """controller() 臂部基：骨长 Z，掌向缺指根时取 -Z（带警告由调用方处理）。"""
    side = '左' if group == 'left' else '右'
    name = side + part
    nxt = '腕' if part == '肩' else 'ひじ' if part == '腕' else '手首'
    base = side + 'ひじ' if part == '手首' else name
    z = _unit(_sub(rig[side + nxt].pos, rig[base].pos))
    toward = (0.0, 0.0, -1.0)  # 缺指根（中指１/小指１/人指１ 不在关键骨表）
    y = _unit(_cross(z, toward))
    x = _cross(y, z)
    return {'x': x, 'y': y, 'z': z}


_WORLD_BASIS = {'x': (1.0, 0.0, 0.0), 'y': (0.0, 1.0, 0.0), 'z': (0.0, 0.0, 1.0)}
_TORSO_LINKS = ('上半身', '上半身3', '上半身2')


def build_plans(rig, tracks, warnings, channels=None):
    """neutralRotationReader 的计划构建。返回 [{links, basis, axes, split}]。

    channels 缺省 MOTION_CHANNELS（含 codec 补充轴）；调用方只需生成通道时
    传 ROTATION_CHANNELS，可跳过永不输出的冗余读取。
    """
    if rig is None:
        warnings.append('标准骨架数据不可用，无法读取旋转通道')
        return []
    channels = MOTION_CHANNELS if channels is None else channels
    plans = []
    has = lambda name: bool(tracks.get(name))

    def add(group, part, links, basis, split):
        axes = [c for c in channels if c['group'] == group and c['part'] == part]
        if not axes:
            return
        plans.append(dict(group=group, part=part, links=links, basis=basis, axes=axes, split=split))

    add('pelvis', 'pelvis', ['センター'], _WORLD_BASIS, quat_to_euler_deg)
    if has('腰'):
        add('waist', '腰', ['腰'], _WORLD_BASIS, quat_to_euler_deg)
    head_links = (['首'] if has('首') else []) + ['頭']
    add('head', 'head', head_links, _WORLD_BASIS, quat_to_euler_deg)
    if has('上半身'):
        add('torso', 'torso', list(_TORSO_LINKS), _WORLD_BASIS, quat_to_euler_deg)
    for group in ('left', 'right'):
        for part in ('肩', '腕', 'ひじ', '手首'):
            try:
                basis = _arm_basis(rig, group, part)
            except Exception as exc:  # noqa: BLE001
                warnings.append(f'{group}.{part} 未覆盖：{exc}')
                continue
            if part == '手首':
                warnings.append(f'{"左" if group == "left" else "右"}手缺指根，腕部暂用前臂参考系，请复核掌向')
            add(group, part, [group_name(group, part)], basis, split_swing_twist)
    return plans


def group_name(group, part):
    return ('左' if group == 'left' else '右') + part


def _project(q, basis):
    """upper-body-pose.ts project：四元数向量部投影到 basis（世界基时为恒等）。"""
    return (q[0] * basis['x'][0] + q[1] * basis['x'][1] + q[2] * basis['x'][2],
            q[0] * basis['y'][0] + q[1] * basis['y'][1] + q[2] * basis['y'][2],
            q[0] * basis['z'][0] + q[1] * basis['z'][1] + q[2] * basis['z'][2],
            q[3])


def read_weights(plans, neutral, samples, frame_index, overflow):
    """neutralRotationReader.read 单帧版。samples 为 {骨名: [(pos,rot)]}。

    返回 {group: {name: weight}}；超范围警告去重后写入 overflow（set）。
    """
    weights: dict[str, dict[str, float]] = {}
    for plan in plans:
        if not any(samples.get(name) for name in plan['links']):
            continue
        net = _IDENT
        for name in plan['links']:
            s = samples.get(name)
            q = s[frame_index][1] if s else _IDENT
            net = qmul(net, qmul(qinv(neutral.get(name, _IDENT)), q))
        angles = plan['split'](_project(net, plan['basis']))
        for a in plan['axes']:
            axis_index = {'x': 0, 'y': 1, 'z': 2}[a['axis']]
            value = angles[axis_index] * a['sign']
            if not math.isfinite(value):
                # 无效 VMD 字节可产生 NaN/∞ 旋转：不伪造权重，记警告后置 0
                overflow.add(f"{a['group']}.{a['positive']} 无效读数（NaN/∞）")
                value = 0.0
            negative = value < 0 and bool(a['negative'])
            rng = capture_channel(a)
            limit = rng['min'] if value < 0 else rng['max']
            if abs(value) > limit + 1e-4:
                overflow.add(f"{a['group']}.{a['negative'] if negative else a['positive']} 超出权重范围")
            w = min(1.0, abs(value) / limit) if limit else 0.0
            group = weights.setdefault(a['group'], {})
            group[a['negative'] if negative else a['positive']] = w
    return weights


# --------------------------------------------------------------- 空间投影

def calibrate(rig):
    """decoder.ts calibrate：腿长归一化空间。rig 缺失或腿长无效时抛 ValueError。"""
    if rig is None:
        raise ValueError('标准骨架数据不可用')
    legs = {}
    for side in ('左', '右'):
        hip, knee, ankle, ik = rig[side + '足'].pos, rig[side + 'ひざ'].pos, rig[side + '足首'].pos, rig[side + '足ＩＫ'].pos
        upper, lower = _len(_sub(hip, knee)), _len(_sub(knee, ankle))
        if not (upper > 1e-6 and lower > 1e-6 and math.isfinite(upper + lower)):
            raise ValueError(f'{side}腿长无效')
        legs[side] = dict(ankle=ankle, anchor=ik, length=upper + lower)
    left, right = legs['左'], legs['右']
    leg_len = (left['length'] + right['length']) / 2.0
    up = (0.0, 1.0, 0.0)
    span = _sub(rig['右足'].pos, rig['左足'].pos)  # 髋距：角色右侧为 -X
    lateral = _unit((span[0], 0.0, span[2]))
    forward = _cross(lateral, up)

    def project(d):
        return dict(right=_dot(d, lateral) / leg_len, up=_dot(d, up) / leg_len, forward=_dot(d, forward) / leg_len)

    return dict(L=leg_len, project=project, center=rig['センター'].pos, left=left, right=right)


def observe(frames, side, ankle, ground, leg_len):
    """reconstruction.ts observe：足首稳定触地观测。frames 为逐帧 {骨名: (pos,rot)}。"""
    contacts: list[dict] = []
    landings: list[dict] = []
    airborne = False
    for f, pose in enumerate(frames):
        a = pose[ankle][0]
        if a[1] - ground > 0.03 * leg_len:
            airborne = True
        if f + 4 > len(frames):
            continue
        stable = all(
            abs(pose[ankle][0][1] - ground) <= 0.006 * leg_len
            and _len(_sub(pose[ankle][0], a)) <= 0.001 * leg_len
            for pose in frames[f:f + 4]
        )
        if not stable:
            continue
        prev = contacts[-1] if contacts else None
        if prev is not None and prev['to'] >= f:
            prev['to'] = f + 4
        else:
            contacts.append({'side': side, 'from': f, 'to': f + 4})
        if airborne:
            landings.append(dict(side=side, frame=f))
        airborne = False
    return dict(contacts=contacts, landings=landings)


def lock_contacts(positions, contacts):
    """encoder.ts lockContacts 的支撑段版。positions 为逐帧 {field: Position}。

    返回 support：区间 from<to 递增；锁定帧的 up 置 0（原地修改 positions）。
    """
    locked = {'left': set(), 'right': set()}
    field_of = {'left': 'leftFootIk', 'right': 'rightFootIk'}
    for contact in contacts:
        field = field_of[contact['side']]
        start, end = contact['from'], contact['to']
        a = positions[start][field]
        stable = True
        for f in range(start, end):
            p = positions[f][field]
            if abs(p['up']) > 1e-4 or math.hypot(p['right'] - a['right'], p['forward'] - a['forward']) > 1e-4:
                stable = False
                break
        if not stable:
            continue
        for f in range(start, end):
            positions[f][field] = dict(a, up=0.0)
            locked[contact['side']].add(f)
    support: list[dict] = []
    for f in range(len(positions)):
        l, r = f in locked['left'], f in locked['right']
        state = 'both' if l and r else 'left' if l else 'right' if r else 'unknown'
        last = support[-1] if support else None
        if last is not None and last['state'] == state:
            last['to'] = f + 1
        else:
            support.append({'from': f, 'to': f + 1, 'state': state})
    return support


def select(values, anchors, epsilon, keep):
    """sparse.ts select：以时间为自变量的线性最大偏差拆段。

    anchors 为集合，须按时间升序入栈（拆段算法只比较相邻锚点）。
    """
    stack = sorted(anchors)
    while len(stack) > 1:
        b = stack.pop()
        a = stack[-1]
        worst, split = epsilon, -1
        for f in range(a + 1, b):
            v = values[a] + (values[b] - values[a]) * (f - a) / (b - a)
            err = abs(values[f] - v)
            if err > worst:
                worst, split = err, f
        if split >= 0:
            keep.add(split)
            stack.append(split)
            stack.append(b)
    return keep


__all__ = [
    'Bone', 'load_rig', 'fk_pose', 'rest_pose_stand', 'ROTATION_CHANNELS',
    'MOTION_CHANNELS', 'capture_channel', 'build_plans', 'read_weights',
    'calibrate', 'observe', 'lock_contacts', 'select', 'sample_bone_track',
    'quat_to_euler_deg', 'split_swing_twist', 'slerp', 'bezier_ease',
]