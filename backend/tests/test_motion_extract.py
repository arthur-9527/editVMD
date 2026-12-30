"""L1 VMD 离线自动分析测试：静态、长短动作、部分骨轨、无效数据、纯表情。

造数据复用 app.vmd_ops.vmd_export.write_vmd；不触网、不读用户数据。
"""
import json
import math
import tempfile
import unittest
from pathlib import Path

from app.motion_index import extract, poses
from app.vmd_ops import vmd_export, vmd_lib


def yaw(deg):
    """绕 Y 轴 deg 度的四元数 (x, y, z, w)。"""
    half = math.radians(deg) / 2
    return (0.0, math.sin(half), 0.0, math.cos(half))


IDENT = (0.0, 0.0, 0.0, 1.0)


class MotionExtract(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def write(self, name, records, morphs=None):
        path = self.root / name
        vmd_export.write_vmd(records, path, morphs=morphs)
        return path

    def analyze(self, path):
        return list(extract.extract_segments(path))

    def check_shape(self, seg):
        """所有段的通用形状与 JSON 安全约束。"""
        self.assertIsInstance(seg['start'], int)
        self.assertIsInstance(seg['end'], int)
        self.assertLess(seg['start'], seg['end'])
        self.assertIn(seg['kind'], ('reference', 'rotation_only', 'expression'))
        self.assertIsInstance(seg['warnings'], list)
        self.assertTrue(all(isinstance(w, str) for w in seg['warnings']))
        self.assertIsInstance(seg['morphTracks'], dict)
        self.assertEqual(seg['sheet'][:2], b'\xff\xd8')  # JPEG 魔数
        feats = seg['features']
        self.assertIsInstance(feats['parts'], list)
        self.assertIn(feats['side'], ('left', 'right', 'both', 'unknown'))
        self.assertIsInstance(feats['footwork'], bool)
        frames = feats['sampleFrames']
        self.assertTrue(1 <= len(frames) <= 9)
        self.assertEqual(frames, sorted(frames))
        self.assertTrue(all(isinstance(f, int) and 0 <= f <= seg['end'] - seg['start'] - 1
                            for f in frames))
        attrs = feats['attributes']
        self.assertEqual(sorted(attrs), sorted(['speed', 'amplitude', 'energy', 'smoothness',
                                               'rhythm', 'displacement', 'complexity', 'symmetry']))
        for v in attrs.values():
            self.assertTrue(v is None or (isinstance(v, (int, float)) and 0 <= v <= 100))
        # 除 sheet 外必须 JSON 安全
        json.dumps({k: v for k, v in seg.items() if k != 'sheet'})

    def check_motion(self, seg):
        ir = seg['motion']
        self.assertEqual(ir['version'], 1)
        self.assertEqual(ir['fps'], 30)
        self.assertEqual(ir['base'], 'neutral')
        self.assertEqual(ir['space'], 'start_leg')
        self.assertEqual(ir['interpolation'], 'linear')
        self.assertEqual(ir['swingRange'], 'capture')
        last = seg['end'] - seg['start'] - 1
        self.assertEqual(ir['lastFrame'], last)
        self.assertLessEqual(last, 599)  # MotionIR v1 硬限
        frames = [k['frame'] for k in ir['keys']]
        self.assertEqual(frames, sorted(set(frames)))
        self.assertTrue(all(0 <= f <= last for f in frames))
        self.assertLessEqual(len(frames), last + 1)
        for key in ir['keys']:
            self.assertGreater(len(key), 1)  # 单字段 key 视为缺少通道
            for field, d in key.items():
                if field == 'frame':
                    continue
                if field == 'weights':
                    for group, names in d.items():
                        for name, w in names.items():
                            self.assertTrue(0 <= w <= 1)
                else:
                    self.assertIn(field, ('center', 'leftFootIk', 'rightFootIk'))
                    self.assertEqual(sorted(d), ['forward', 'right', 'up'])
                    for v in d.values():
                        self.assertTrue(math.isfinite(v) and abs(v) <= 100)
        prev = -1
        for s in ir['support']:
            self.assertLess(s['from'], s['to'])
            self.assertGreaterEqual(s['from'], prev)
            prev = s['to']
            self.assertIn(s['state'], ('left', 'right', 'both', 'none', 'unknown'))

    # --------------------------------------------------------------- 静态

    def test_static_reference(self):
        """静态 + 足ＩＫ 轨 → reference；无零通道时 keys 为空并给警告。"""
        records = [('センター', 0, (0, 0, 0), IDENT), ('センター', 4, (0, 0, 0), IDENT),
                   ('左足ＩＫ', 0, (0, 0, 0), IDENT), ('左足ＩＫ', 4, (0, 0, 0), IDENT),
                   ('右足ＩＫ', 0, (0, 0, 0), IDENT), ('右足ＩＫ', 4, (0, 0, 0), IDENT)]
        segs = self.analyze(self.write('static.vmd', records))
        self.assertEqual(len(segs), 1)
        seg = segs[0]
        self.check_shape(seg)
        self.assertEqual((seg['start'], seg['end']), (0, 5))
        self.assertEqual(seg['kind'], 'reference')
        self.check_motion(seg)
        self.assertEqual(seg['motion']['keys'], [])
        self.assertTrue(any('未提取到非零生成通道' in w for w in seg['warnings']))
        # 静止足底视为双侧支撑
        self.assertTrue(seg['motion']['support'])

    # --------------------------------------------------------------- 短动作

    def test_short_rotation_only(self):
        """仅 頭 轨的短动作 → rotation_only；权重按 capture 量程归一。"""
        records = [('頭', 0, (0, 0, 0), IDENT),
                   ('頭', 15, (0, 0, 0), yaw(30)),
                   ('頭', 30, (0, 0, 0), yaw(60))]
        segs = self.analyze(self.write('short.vmd', records))
        self.assertEqual(len(segs), 1)
        seg = segs[0]
        self.check_shape(seg)
        self.assertEqual(seg['kind'], 'rotation_only')
        self.check_motion(seg)
        self.assertTrue(any('左足ＩＫ 缺少控制轨' in w for w in seg['warnings']))
        # 頭 yaw 30° / capture 量程 60° = 0.5 的 yaw_right 应出现在某个键里
        found = any('head' in k.get('weights', {}) and 'yaw_right' in k['weights']['head']
                    for k in seg['motion']['keys'])
        self.assertTrue(found)
        self.assertEqual(seg['features']['side'], 'unknown')

    def test_short_reference_with_ik(self):
        """有足ＩＫ 轨且无关闭帧 → reference，出现 center/足ＩＫ 控制点。"""
        records = [('頭', 0, (0, 0, 0), IDENT), ('頭', 10, (0, 0, 0), yaw(45)),
                   ('左足ＩＫ', 0, (0, 0, 0), IDENT), ('左足ＩＫ', 10, (0, 0, 0), IDENT),
                   ('右足ＩＫ', 0, (0, 0, 0), IDENT), ('右足ＩＫ', 10, (0, 0, 0), IDENT)]
        segs = self.analyze(self.write('ik.vmd', records))
        self.assertEqual(len(segs), 1)
        seg = segs[0]
        self.check_shape(seg)
        self.assertEqual(seg['kind'], 'reference')
        self.check_motion(seg)

    # --------------------------------------------------------------- 长动作

    def test_long_motion_segments(self):
        """700 帧 → 多段；覆盖原片且每段 lastFrame ≤ 599。"""
        records = []
        for f in range(0, 701, 10):
            angle = 0 if f % 100 < 50 else 60
            records.append(('頭', f, (0, 0, 0), yaw(angle)))
        segs = self.analyze(self.write('long.vmd', records))
        self.assertGreaterEqual(len(segs), 2)
        self.assertLessEqual(len(segs), extract.MAX_SEGMENTS)
        self.assertEqual(segs[0]['start'], 0)
        self.assertEqual(segs[-1]['end'], 701)
        for a, b in zip(segs, segs[1:]):
            self.assertEqual(a['end'], b['start'])  # 半开区间无缝衔接
        for seg in segs:
            self.check_shape(seg)
            self.check_motion(seg)
        self.assertEqual(sum(s['end'] - s['start'] for s in segs), 701)

    # --------------------------------------------------------------- 部分骨轨

    def test_partial_tracks(self):
        """只有 右腕 轨：rotation_only 且给出 IK 缺轨警告。"""
        records = [('右腕', 0, (0, 0, 0), IDENT), ('右腕', 8, (0, 0, 0), yaw(20))]
        segs = self.analyze(self.write('partial.vmd', records))
        self.assertEqual(len(segs), 1)
        seg = segs[0]
        self.check_shape(seg)
        self.assertEqual(seg['kind'], 'rotation_only')
        self.assertTrue(any('缺少控制轨' in w for w in seg['warnings']))
        self.assertTrue(any('右' in w for w in seg['warnings']))

    def test_no_tracks_skipped(self):
        """无任何可用轨道 → 跳过，不产出段。"""
        path = self.write('empty.vmd', [], morphs=[])
        self.assertEqual(self.analyze(path), [])

    # --------------------------------------------------------------- 纯表情

    def test_expression_only(self):
        """无骨轨有 morph → expression；motion 为 None，morphTracks 保留局部帧。"""
        path = self.write('expr.vmd', [], morphs=[('あ', 1, 0.5)])
        segs = self.analyze(path)
        self.assertEqual(len(segs), 1)
        seg = segs[0]
        self.check_shape(seg)
        self.assertEqual(seg['kind'], 'expression')
        self.assertIsNone(seg['motion'])
        self.assertEqual(seg['morphTracks']['あ'], [[1, 0.5]])

    # --------------------------------------------------------------- 无效数据

    def test_bad_header(self):
        path = self.root / 'bad.vmd'
        path.write_bytes(b'not a vmd file' + b'\x00' * 64)
        with self.assertRaises(vmd_lib.VMDParseError):
            self.analyze(path)

    def test_truncated_bone_data(self):
        good = self.write('good.vmd', [('頭', 0, (0, 0, 0), IDENT), ('頭', 2, (0, 0, 0), yaw(10))])
        path = self.root / 'trunc.vmd'
        data = good.read_bytes()
        path.write_bytes(data[:30 + 20 + 4 + 10])  # 骨骼记录写一半
        with self.assertRaises(vmd_lib.VMDParseError):
            self.analyze(path)

    def test_malicious_frame_number(self):
        """uint32 恶意帧号 → 源帧数硬限直接拒绝。"""
        records = [('頭', 2 ** 32 - 1, (0, 0, 0), IDENT)]
        path = self.write('evil.vmd', records)
        with self.assertRaises(ValueError):
            self.analyze(path)

    # --------------------------------------------------------------- 原生量程

    def test_native_range_shoulder(self):
        """肩 x：capture 量程 45 宽于原生 35/10 → 换算后权重 ≠ capture 权重。"""
        rig = poses.load_rig()
        self.assertIsNotNone(rig)
        neutral = poses.rest_pose_stand(rig)
        plans = poses.build_plans(rig, {}, [], channels=poses.ROTATION_CHANNELS)
        basis = poses._arm_basis(rig, 'left', '肩')
        c = next(c for c in poses.ROTATION_CHANNELS
                 if c['group'] == 'left' and c['part'] == '肩' and c['axis'] == 'x')
        for deg, name in ((8.0, 'shoulder_down'), (-8.0, 'shoulder_up')):
            half = math.radians(deg) / 2
            ax = basis['x']
            q = (ax[0] * math.sin(half), ax[1] * math.sin(half),
                 ax[2] * math.sin(half), math.cos(half))
            weights = poses.read_weights(plans, neutral, {'左肩': [((0.0, 0.0, 0.0), q)]}, 0, set())
            cap = abs(deg) / 45.0
            self.assertAlmostEqual(weights['left'][name], cap, places=4)
            signed = -cap if deg > 0 else cap
            nat = extract._native_value(signed, c)
            expect = abs(deg) / (10.0 if deg > 0 else 35.0)
            self.assertAlmostEqual(abs(nat), expect, places=4)
            self.assertNotAlmostEqual(abs(nat), cap, places=4)
        # 頭 yaw：原生 == capture，换算恒等（既有 0.5 断言不受影响）
        c_head = next(c for c in poses.ROTATION_CHANNELS
                      if c['group'] == 'head' and c['axis'] == 'y')
        self.assertAlmostEqual(extract._native_value(0.5, c_head), 0.5, places=9)

    def test_shoulder_native_in_keys(self):
        """左肩 8° → 生成量程 shoulder_down ≈ 0.8（capture 量程会是 8/45 ≈ 0.178）。"""
        rig = poses.load_rig()
        basis = poses._arm_basis(rig, 'left', '肩')
        half = math.radians(8) / 2
        ax = basis['x']
        q = (ax[0] * math.sin(half), ax[1] * math.sin(half),
             ax[2] * math.sin(half), math.cos(half))
        records = [('左肩', 0, (0, 0, 0), IDENT), ('左肩', 8, (0, 0, 0), q)]
        segs = self.analyze(self.write('shoulder.vmd', records))
        self.assertEqual(len(segs), 1)
        seg = segs[0]
        self.check_shape(seg)
        self.check_motion(seg)
        vals = [w for k in seg['motion']['keys']
                for w in k.get('weights', {}).get('left', {}).values()]
        self.assertTrue(vals)
        self.assertAlmostEqual(max(vals), 0.8, places=3)

    def test_shoulder_capture_overflow_truncated(self):
        """左肩 40°（capture 量程内）超出原生 35° → 截断为 1.0 并警告。"""
        rig = poses.load_rig()
        basis = poses._arm_basis(rig, 'left', '肩')
        half = math.radians(40) / 2
        ax = basis['x']
        q = (ax[0] * math.sin(half), ax[1] * math.sin(half),
             ax[2] * math.sin(half), math.cos(half))
        records = [('左肩', 0, (0, 0, 0), IDENT), ('左肩', 6, (0, 0, 0), q)]
        segs = self.analyze(self.write('shoulder40.vmd', records))
        self.assertEqual(len(segs), 1)
        seg = segs[0]
        self.check_shape(seg)
        self.check_motion(seg)
        self.assertTrue(any('已按生成量程截断' in w for w in seg['warnings']))
        vals = [w for k in seg['motion']['keys']
                for w in k.get('weights', {}).get('left', {}).values()]
        self.assertTrue(vals)
        self.assertAlmostEqual(max(vals), 1.0, places=3)

    # --------------------------------------------------------------- 九宫格足部

    def test_sheet_feet_follow_ik(self):
        """九宫格足部随 足ＩＫ 控制点移动（纯 FK 时双脚恒静止）。"""
        rig = poses.load_rig()
        self.assertIsNotNone(rig)
        static = {'左足ＩＫ': [((0.0, 0.0, 0.0), IDENT)] for _ in range(3)}
        moved = {'左足ＩＫ': [((0.6, 0.0, 0.0), IDENT)] for _ in range(3)}
        a = extract._draw_sheet(rig, static, 0, [0, 1, 2])
        b = extract._draw_sheet(rig, moved, 0, [0, 1, 2])
        self.assertEqual(a[:2], b'\xff\xd8')
        self.assertEqual(b[:2], b'\xff\xd8')
        self.assertNotEqual(a, b)  # 足部像素不同 → IK 控制点生效


if __name__ == '__main__':
    unittest.main()