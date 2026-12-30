"""一期上肢姿势精修：注册、权限、转发、提示。离线，不请求模型或视频服务。

覆盖 13 个新工具：
  只读  describe_rig / analyze_pose / measure_hands / find_motion_events / compare_motion
  候选写 adjust_joint_pose / move_effector / orient_palm / set_hand_shape / retime_body_part /
         set_toe_pose / set_upper_body_pose / set_initial_pose
"""
import json
import unittest
from unittest.mock import AsyncMock

from app.ai import motion_scope
from app.ai.motion_scope import MotionScope, SAVE_TOOLS, TARGET_TOOLS
from app.ai.prompts import build_static_prefix
from app.ai.tool_progress import TOOL_LABELS, tool_label
from app.ai.tools import server
from app.ai.tools.bridge import EDITOR_PREFIX

POSE_READONLY = ('describe_rig', 'analyze_pose', 'measure_hands', 'find_motion_events', 'compare_motion')
POSE_WRITE = ('adjust_joint_pose', 'move_effector', 'orient_palm', 'set_hand_shape',
              'retime_body_part', 'set_toe_pose', 'set_upper_body_pose', 'set_initial_pose')
POSE_ALL = POSE_READONLY + POSE_WRITE

# 每个工具一份能过 schema/转发的最小参数（target 由测试注入）。
_MIN_ARGS = {
    'describe_rig': {},
    'analyze_pose': {'frames': [1, 5]},
    'measure_hands': {'frame': 5},
    'find_motion_events': {'from': 0, 'to': 30, 'side': '左'},
    'compare_motion': {'pendingVersion': 'pv0', 'frames': [1, 5]},
    'adjust_joint_pose': {'start': 0, 'end': 12, 'bone': '左肩', 'axis': 'x', 'degrees': 15},
    'move_effector': {'start': 0, 'end': 12, 'side': '左', 'x': 0.05},
    'orient_palm': {'start': 0, 'end': 12, 'side': '右', 'axis': 'y', 'degrees': 20},
    'set_hand_shape': {'start': 0, 'end': 12, 'side': '双', 'preset': 'fist'},
    'set_upper_body_pose': {'start': 0, 'end': 12, 'mode': 'set',
                            'bodyKeys': [{'frame': 6, 'weights': {'torso': {'pitch_forward': 0.5}}}]},
    'set_toe_pose': {'start': 0, 'end': 12, 'side': '左',
                     'toeKeys': [{'frame': 0, 'weights': {'up': 1, 'down': 0, 'left': 0, 'right': 0}}]},
    'retime_body_part': {'start': 0, 'end': 12, 'side': '左', 'speed': 1.5, 'anchor': 20},
    'set_initial_pose': {'preset': 'stand'},
}
_TARGET = {'kind': 'clip', 'id': 'c1', 'version': 'v1'}


def _args(name):
    return {'target': dict(_TARGET), **_MIN_ARGS[name]}


class PoseRefinementRegistration(unittest.TestCase):
    def test_all_thirteen_registered_enabled_and_unique(self):
        names = [n for n, _, _ in server.TOOL_SPECS]
        enabled = server.mcp_tool_names()
        for name in POSE_ALL:
            with self.subTest(tool=name):
                self.assertIn(name, names)
                self.assertEqual(names.count(name), 1)
                self.assertIn(name, server._ENABLED)
                self.assertIn(f'mcp__editvmd__{name}', enabled)

    def test_candidate_tool_sets_are_exact(self):
        # 候选集合精确断言：一期注册集合 = 5 只读 + 8 候选写（新增 measure_hands 与 set_toe_pose / set_initial_pose，不删原有）。
        self.assertEqual(server._POSE_REFINE_TOOLS, set(POSE_READONLY) | set(POSE_WRITE))
        self.assertEqual(server._POSE_WRITE_TOOLS, set(POSE_WRITE))

    def test_compare_motion_uses_new_signature_not_draft(self):
        fields = dict((n, f) for n, _, f in server.TOOL_SPECS)['compare_motion']
        self.assertEqual(set(fields), {'target', 'pendingVersion', 'frames'})
        self.assertNotIn('draft', fields)
        self.assertNotIn('editedFrames', fields)
        self.assertNotIn('view', fields)

    def test_readonly_target_needs_no_version_write_target_needs_version(self):
        specs = {n: f for n, _, f in server.TOOL_SPECS}
        for name in POSE_READONLY:
            with self.subTest(tool=name, kind='readonly'):
                schema = server._tool_schema(name, specs[name])
                self.assertEqual(schema['properties']['target']['required'], ['kind', 'id'])
                self.assertEqual(set(schema['properties']['target']['properties']['kind']['enum']),
                                 {'clip', 'placement'})
        for name in POSE_WRITE:
            with self.subTest(tool=name, kind='write'):
                schema = server._tool_schema(name, specs[name])
                self.assertIn('version', schema['properties']['target']['required'])

    def test_required_fields_and_optionals(self):
        specs = {n: f for n, _, f in server.TOOL_SPECS}
        schema = lambda n: server._tool_schema(n, specs[n])  # noqa: E731
        self.assertEqual(schema('describe_rig')['required'], ['target'])
        self.assertEqual(schema('analyze_pose')['required'], ['target', 'frames'])
        self.assertEqual(schema('measure_hands')['required'], ['target', 'frame'])
        self.assertEqual(schema('find_motion_events')['required'], ['target', 'from', 'to', 'side'])
        self.assertEqual(schema('compare_motion')['required'], ['target', 'pendingVersion', 'frames'])
        self.assertEqual(schema('adjust_joint_pose')['required'],
                         ['target', 'start', 'end', 'bone', 'axis', 'degrees'])
        self.assertEqual(schema('move_effector')['required'], ['target', 'start', 'end', 'side'])
        self.assertEqual(schema('orient_palm')['required'],
                         ['target', 'start', 'end', 'side', 'axis', 'degrees'])
        self.assertEqual(schema('set_hand_shape')['required'], ['target', 'start', 'end', 'side', 'preset'])
        self.assertEqual(schema('set_toe_pose')['required'], ['target', 'start', 'end', 'side', 'toeKeys'])
        self.assertEqual(schema('set_initial_pose')['required'], ['target', 'preset'])
        self.assertEqual(schema('retime_body_part')['required'],
                         ['target', 'start', 'end', 'side', 'speed', 'anchor'])
        # 可选字段不进 required：pendingVersion（首次不传）、fade（默认自动）、threshold、move 的 x/y/z。
        # compare_motion 的 pendingVersion 是必填，其余工具的 pendingVersion 可选。
        for name in ('describe_rig', 'analyze_pose', 'measure_hands', 'find_motion_events',
                     'adjust_joint_pose', 'move_effector', 'orient_palm', 'set_hand_shape',
                     'retime_body_part', 'set_toe_pose', 'set_upper_body_pose', 'set_initial_pose'):
            self.assertNotIn('pendingVersion', schema(name)['required'], name)
        self.assertIn('pendingVersion', schema('compare_motion')['required'])
        # measure_hands：frame 为非负整数；pairs 可选，1–45 个指对，每对恰为两个指指名（十指枚举）。
        hands = schema('measure_hands')
        self.assertEqual(hands['properties']['frame'], {'type': 'integer', 'minimum': 0})
        self.assertNotIn('pairs', hands['required'])
        pairs = hands['properties']['pairs']
        self.assertEqual((pairs['minItems'], pairs['maxItems']), (1, 45))
        pair = pairs['items']
        self.assertEqual(pair['type'], 'array')
        self.assertEqual((pair['minItems'], pair['maxItems']), (2, 2))
        self.assertEqual(len(pair['items']['enum']), 10)
        self.assertEqual(set(pair['items']['enum']),
                         {'左拇指', '左食指', '左中指', '左无名指', '左小指',
                          '右拇指', '右食指', '右中指', '右无名指', '右小指'})
        # 指对枚举只属于 measure_hands，不渗入其他只读工具。
        for name in ('describe_rig', 'analyze_pose', 'find_motion_events', 'compare_motion'):
            self.assertNotIn('pairs', schema(name)['properties'], name)
        for name in ('adjust_joint_pose', 'move_effector', 'orient_palm',
                     'set_hand_shape', 'set_toe_pose'):
            self.assertNotIn('fade', schema(name)['required'], name)
        self.assertNotIn('threshold', schema('find_motion_events')['required'])
        for axis in ('x', 'y', 'z'):
            self.assertNotIn(axis, schema('move_effector')['required'])
        hand_shape = schema('set_hand_shape')
        self.assertEqual(hand_shape['properties']['preset']['enum'],
                         ['open', 'fist', 'victory', 'thumbs_up', 'custom'])
        self.assertNotIn('handKeys', hand_shape['required'])
        keys = hand_shape['properties']['handKeys']
        self.assertEqual((keys['minItems'], keys['maxItems']), (1, 601))
        weights = keys['items']['properties']['weights']
        self.assertEqual(weights['required'], ['thumb', 'index', 'middle', 'ring', 'little', 'gaps'])
        self.assertEqual((weights['properties']['gaps']['minItems'], weights['properties']['gaps']['maxItems']), (4, 4))
        # set_toe_pose：side 为枚举，toeKeys 必填且与 handKeys 同样严格限制。
        toe_pose = schema('set_toe_pose')
        self.assertEqual(toe_pose['properties']['side']['enum'], ['左', '右', '双'])
        self.assertIn('toeKeys', toe_pose['required'])
        toe_keys = toe_pose['properties']['toeKeys']
        self.assertEqual((toe_keys['minItems'], toe_keys['maxItems']), (1, 601))
        toe_item = toe_keys['items']
        self.assertEqual(toe_item['required'], ['frame', 'weights'])
        self.assertFalse(toe_item['additionalProperties'])
        self.assertEqual(toe_item['properties']['frame'], {'type': 'integer', 'minimum': 0})
        toe_weights = toe_item['properties']['weights']
        self.assertEqual(toe_weights['required'], ['up', 'down', 'left', 'right'])
        self.assertFalse(toe_weights['additionalProperties'])
        for key in ('up', 'down', 'left', 'right'):
            self.assertEqual(toe_weights['properties'][key],
                             {'type': 'number', 'minimum': 0, 'maximum': 1})
        # 相对方向互斥：allOf 两组 anyOf（上抬/下压、左偏/右偏），每组至少一个为 0。
        self.assertEqual(len(toe_weights['allOf']), 2)
        for group, pair in zip(toe_weights['allOf'], (('up', 'down'), ('left', 'right'))):
            self.assertEqual(len(group['anyOf']), 2)
            for branch, key in zip(group['anyOf'], pair):
                self.assertEqual(branch, {'properties': {key: {'const': 0}}})
        # set_initial_pose：preset 固定枚举；preserveFrom 为目标时间线绝对帧且不小于0；
        # transitionFrames 限 3..60（默认自适应）；没有 start/end/side/fade，也不直接入库。
        initial_pose = schema('set_initial_pose')
        self.assertEqual(initial_pose['properties']['preset']['enum'],
                         ['stand', 'apose', 'tpose', 'raise_hand', 'akimbo'])
        self.assertEqual(initial_pose['properties']['preserveFrom'],
                         {'type': 'integer', 'minimum': 0})
        self.assertEqual(initial_pose['properties']['transitionFrames'],
                         {'type': 'integer', 'minimum': 3, 'maximum': 60})
        for absent in ('start', 'end', 'side', 'fade'):
            self.assertNotIn(absent, initial_pose['properties'], absent)
        # 变速没有 fade 字段。
        self.assertNotIn('fade', schema('retime_body_part')['properties'])
        # 带区间试改的写工具都有 fade 字段（可选）；set_initial_pose 无区间，见上。
        for name in ('adjust_joint_pose', 'move_effector', 'orient_palm',
                     'set_hand_shape', 'set_toe_pose'):
            self.assertIn('fade', schema(name)['properties'], name)

    def test_upper_body_foot_ik_groups_are_translation_only(self):
        # leftFootIk/rightFootIk 与 pelvis position_* 同型：仅 position_x/y/z，有符号 number，无 0–1 限界。
        specs = {n: f for n, _, f in server.TOOL_SPECS}
        schema = server._tool_schema('set_upper_body_pose', specs['set_upper_body_pose'])
        weights = schema['properties']['bodyKeys']['items']['properties']['weights']
        for group in ('leftFootIk', 'rightFootIk'):
            with self.subTest(group=group):
                self.assertIn(group, weights['properties'])
                props = weights['properties'][group]['properties']
                self.assertEqual(set(props), {'position_x', 'position_y', 'position_z'})
                for value in props.values():
                    self.assertEqual(value, {'type': 'number'})

    def test_progress_labels_cover_new_tools(self):
        registered = {n.removeprefix('mcp__editvmd__') for n in server.mcp_tool_names()}
        self.assertEqual(set(TOOL_LABELS), registered | {'WebSearch'})
        for name in POSE_ALL:
            with self.subTest(tool=name):
                self.assertIn(name, TOOL_LABELS)
                self.assertNotEqual(tool_label(name, {}), '正在处理…', name)


class PoseRefinementPermissions(unittest.TestCase):
    def test_all_thirteen_in_target_tools_and_none_in_save_tools(self):
        for name in POSE_ALL:
            with self.subTest(tool=name):
                self.assertIn(name, TARGET_TOOLS)
                self.assertNotIn(name, SAVE_TOOLS)

    def test_write_tools_are_candidate_tools_like_refine_hands(self):
        for name in POSE_WRITE:
            self.assertIn(name, motion_scope._CANDIDATE_TOOLS, name)
        self.assertIn('refine_hands', motion_scope._CANDIDATE_TOOLS)
        # 候选写工具绝不进 SAVE_TOOLS（不触发入库确认）。
        for name in POSE_WRITE:
            self.assertNotIn(name, SAVE_TOOLS, name)

    def test_unauthorized_target_rejected_for_all_thirteen(self):
        for name in POSE_ALL:
            with self.subTest(tool=name):
                scope = MotionScope()
                scope.begin('', '精修')  # 没有绑定任何引用
                with self.assertRaises(ValueError):
                    scope.authorize(name, {'target': {'kind': 'clip', 'id': 'ghost', 'version': 'v'}})

    def test_readonly_tools_need_no_sampling(self):
        for name in POSE_READONLY:
            with self.subTest(tool=name):
                scope = MotionScope()
                scope.begin(json.dumps([_TARGET]), '精修')
                # 未 inspect 采样也应通过（只读按 inspect 目标权限）。
                scope.authorize(name, _args(name))
                self.assertEqual(scope.sampled, set())

    def test_write_tools_require_inspect_sampling(self):
        for name in POSE_WRITE:
            with self.subTest(tool=name):
                scope = MotionScope()
                scope.begin(json.dumps([_TARGET]), '精修')
                # 有引用但未采样 -> 拒绝。
                with self.assertRaises(ValueError):
                    scope.authorize(name, _args(name))
                # inspect 但空采样 -> 仍未采样 -> 拒绝。
                scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET}})
                with self.assertRaises(ValueError):
                    scope.authorize(name, _args(name))
                # 非空采样 -> 通过，且 target 被替换为已校验的 checked。
                scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1, 2]}})
                args = _args(name)
                scope.authorize(name, args)
                self.assertIn(('clip', 'c1'), scope.sampled)

    def test_generated_base_requires_confirmed_receipt_and_new_samples(self):
        for tool in ('import_capture', 'import_vmd_bytes', 'generate_motion',
                     'generate_walk_cycle', 'generate_idle_breath'):
            with self.subTest(tool=tool):
                scope = MotionScope()
                scope.begin('', '生成基础动作，然后精修左手')
                scope.record(tool, {'ok': True, 'data': {'saved': False, 'target': _TARGET}})
                with self.assertRaises(ValueError):
                    scope.authorize('inspect_motion', {'target': _TARGET})
                scope.record(tool, {'ok': True, 'data': {'saved': True, 'target': _TARGET}})
                scope.authorize('inspect_motion', {'target': _TARGET})
                with self.assertRaises(ValueError):
                    scope.authorize('move_effector', _args('move_effector'))
                scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
                scope.authorize('move_effector', _args('move_effector'))
                with self.assertRaises(ValueError):
                    scope.authorize('export_vmd', {'target': _TARGET})

    def test_replayed_import_does_not_widen_selection(self):
        scope = MotionScope()
        scope.begin(json.dumps([{**_TARGET, 'from': 8, 'to': 20}]), '精修')
        scope.record('import_vmd_bytes', {'ok': True, 'data': {'saved': True, 'target': _TARGET}})
        with self.assertRaises(ValueError):
            scope.authorize('analyze_pose', {'target': {**_TARGET, 'from': 0}})

    def test_write_tools_reject_version_mismatch(self):
        for name in POSE_WRITE:
            with self.subTest(tool=name):
                scope = MotionScope()
                scope.begin(json.dumps([_TARGET]), '精修')
                scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
                wrong = {'kind': 'clip', 'id': 'c1', 'version': 'WRONG'}
                with self.assertRaises(ValueError):
                    scope.authorize(name, {'target': wrong, **_MIN_ARGS[name]})

    def test_initial_pose_is_candidate_and_blocks_bypass(self):
        # set_initial_pose 与 set_hand_shape 同规范：候选写，要求 @ 授权 + 版本 + 非空采样，
        # 只产生内存候选，绝不进 SAVE_TOOLS（不触发入库确认，也不写 saved）。
        self.assertIn('set_initial_pose', motion_scope._CANDIDATE_TOOLS)
        self.assertIn('set_initial_pose', TARGET_TOOLS)
        self.assertNotIn('set_initial_pose', SAVE_TOOLS)
        # 未 @ 授权 -> 拒绝。
        scope = MotionScope()
        scope.begin('', '初始姿势')
        with self.assertRaises(ValueError):
            scope.authorize('set_initial_pose', _args('set_initial_pose'))
        # 有引用但未非空采样 -> 拒绝；inspect 但空采样 -> 仍拒绝。
        scope = MotionScope()
        scope.begin(json.dumps([_TARGET]), '初始姿势')
        with self.assertRaises(ValueError):
            scope.authorize('set_initial_pose', _args('set_initial_pose'))
        scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET}})
        with self.assertRaises(ValueError):
            scope.authorize('set_initial_pose', _args('set_initial_pose'))
        # 非空采样 + 版本一致 -> 通过；preserveFrom / transitionFrames 可选参数可用，
        # target 被替换为已校验的 checked（仍含 version）。
        scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [0, 10]}})
        args = {**_args('set_initial_pose'), 'preserveFrom': 12, 'transitionFrames': 20}
        scope.authorize('set_initial_pose', args)
        self.assertEqual(args['target']['version'], 'v1')
        # 禁止经 preview_motion / refine_hands 的 operations 夹带绕过。
        for tool in ('preview_motion', 'refine_hands'):
            with self.subTest(tool=tool):
                with self.assertRaises(ValueError):
                    scope.authorize(tool, {'target': dict(_TARGET),
                                           'operations': [{'op': 'set_initial_pose'}]})

    def test_write_tools_reject_unauthorized_source_id(self):
        # 候选写工具走与 refine_hands 相同的分支：operations 里的 sourceId 必须是已授权引用。
        scope = MotionScope()
        scope.begin(json.dumps([_TARGET]), '精修')
        scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        with self.assertRaises(ValueError):
            scope.authorize('refine_hands', {
                'target': _TARGET,
                'operations': [{'op': 'x', 'sourceId': 'not-a-ref'}],
            })

    def test_intended_refinement_flow_is_permitted(self):
        # 自然语言 → inspect 采样 → 组合试改（首次/追加）→ compare，全程同一原件版本。
        scope = MotionScope()
        scope.begin(json.dumps([_TARGET]), '把左手抬起来')
        scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [0, 10, 20]}})
        # 首次试改不传 pendingVersion。
        first = _args('move_effector')
        scope.authorize('move_effector', first)
        # 追加试改传 pendingVersion，target 仍是已检查的原件。
        second = {**_args('set_hand_shape'), 'pendingVersion': 'pv-abc'}
        scope.authorize('set_hand_shape', second)
        scope.authorize('set_toe_pose', {**_args('set_toe_pose'), 'pendingVersion': 'pv-abc'})
        scope.authorize('set_initial_pose', {**_args('set_initial_pose'), 'pendingVersion': 'pv-abc'})
        # 只读：分析候选（pendingVersion 可选）与对比（pendingVersion 必填）。
        scope.authorize('analyze_pose', {**_args('analyze_pose'), 'pendingVersion': 'pv-abc'})
        scope.authorize('compare_motion', {**_args('compare_motion'), 'pendingVersion': 'pv-abc'})
        # 过期版本的目标被拒绝。
        stale = {'kind': 'clip', 'id': 'c1', 'version': 'STALE'}
        with self.assertRaises(ValueError):
            scope.authorize('orient_palm', {'target': stale, **_MIN_ARGS['orient_palm']})


class PoseRefinementForwarding(unittest.IsolatedAsyncioTestCase):
    async def test_all_thirteen_forward_original_names(self):
        bridge = AsyncMock()
        bridge.call.return_value = {'ok': True, 'data': {'pendingVersion': 'pv1'}}
        forward = server.make_forward(bridge)
        for name in POSE_ALL:
            with self.subTest(tool=name):
                args = _args(name)
                result = await forward(name, args)
                self.assertFalse(result.get('is_error'), name)
                # 薄转发：工具原名原样送到前端（editor_v2/ 前缀）。
                self.assertEqual(bridge.call.await_args.args[0], name)
                self.assertEqual(bridge.call.await_args.args[1]['target'], args['target'])

    async def test_measure_hands_forwards_frame_and_pairs_verbatim(self):
        # 只读双手测量：frame 与 pairs 原样薄转发；未传 pendingVersion 时不携带该键。
        bridge, captured = await self._bridge_capturing({'frame': 5})
        bridge.scope.begin(json.dumps([_TARGET]), '精修')
        forward = server.make_forward(bridge)
        args = {**_args('measure_hands'), 'pairs': [['左拇指', '右食指'], ['左中指', '右小指']]}
        result = await forward('measure_hands', args)
        self.assertFalse(result.get('is_error'))
        self.assertEqual(captured['tool'], EDITOR_PREFIX + 'measure_hands')
        self.assertEqual(captured['args']['frame'], 5)
        self.assertEqual(captured['args']['pairs'], [['左拇指', '右食指'], ['左中指', '右小指']])
        self.assertNotIn('pendingVersion', captured['args'])

    async def _bridge_capturing(self, data):
        captured = {}
        holder = {}

        async def broadcast(event, data_):
            captured['tool'] = data_['tool']
            captured['args'] = data_['args']
            holder['bridge'].resolve(data_['request_id'], True, data)

        bridge = server.ToolBridge(lambda: 'session', broadcast=broadcast, timeout=0.5)
        holder['bridge'] = bridge
        return bridge, captured

    async def test_resampling_after_preview_closes_starts_a_new_candidate(self):
        receipt = {'target': _TARGET, 'pendingVersion': 'pv-new'}
        bridge, captured = await self._bridge_capturing(receipt)
        scope = bridge.scope
        sample = {'target': _TARGET, 'samples': [1, 2]}
        scope.begin(json.dumps([_TARGET]), '精修')
        scope.record('inspect_motion', {'ok': True, 'data': sample})
        scope.record('adjust_joint_pose', {'ok': True, 'data': {**receipt, 'pendingVersion': 'pv-old'}})

        scope.begin('', '再调整一下')
        stale = {**_args('adjust_joint_pose'), 'pendingVersion': 'pv-old'}
        self.assertFalse((await bridge.call('adjust_joint_pose', stale))['ok'])
        scope.record('inspect_motion', {'ok': True, 'data': sample})
        self.assertTrue((await bridge.call('adjust_joint_pose', stale))['ok'])
        self.assertNotIn('pendingVersion', captured['args'])
        self.assertEqual(captured['args']['target'], _TARGET)

        # 新候选生成后，继续交由前端校验追加版本，不能再当作首次试改。
        append = {**_args('set_hand_shape'), 'pendingVersion': 'pv-new'}
        await bridge.call('set_hand_shape', append)
        self.assertEqual(captured['args']['pendingVersion'], 'pv-new')
        scope.begin('', '继续精修')
        scope.record('inspect_motion', {'ok': True, 'data': {**sample, **receipt}})
        await bridge.call('adjust_joint_pose', stale)
        self.assertEqual(captured['args']['pendingVersion'], 'pv-old')

    async def test_write_tool_forwards_original_name_and_edit_params(self):
        bridge, captured = await self._bridge_capturing({'pendingVersion': 'pv1', 'target': _TARGET})
        bridge.scope.begin(json.dumps([_TARGET]), '精修')
        bridge.scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1, 2]}})
        forward = server.make_forward(bridge)
        result = await forward('adjust_joint_pose', _args('adjust_joint_pose'))
        self.assertFalse(result.get('is_error'))
        self.assertEqual(captured['tool'], EDITOR_PREFIX + 'adjust_joint_pose')
        # 编辑参数原样转发；target 被替换为已校验的 checked（仍含 version）。
        self.assertEqual(captured['args']['bone'], '左肩')
        self.assertEqual(captured['args']['degrees'], 15)
        self.assertEqual(captured['args']['target']['version'], 'v1')

    async def test_initial_pose_forwards_preset_and_protect_params(self):
        bridge, captured = await self._bridge_capturing({'pendingVersion': 'pv1', 'target': _TARGET})
        bridge.scope.begin(json.dumps([_TARGET]), '初始姿势')
        bridge.scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        forward = server.make_forward(bridge)
        args = {**_args('set_initial_pose'), 'preset': 'raise_hand',
                'preserveFrom': 8, 'transitionFrames': 12}
        result = await forward('set_initial_pose', args)
        self.assertFalse(result.get('is_error'))
        # 薄转发原名；preset / preserveFrom / transitionFrames 原样送达，没有 start/end/side。
        self.assertEqual(captured['tool'], EDITOR_PREFIX + 'set_initial_pose')
        self.assertEqual(captured['args']['preset'], 'raise_hand')
        self.assertEqual(captured['args']['preserveFrom'], 8)
        self.assertEqual(captured['args']['transitionFrames'], 12)
        for absent in ('start', 'end', 'side'):
            self.assertNotIn(absent, captured['args'], absent)
        self.assertEqual(captured['args']['target']['version'], 'v1')

    async def test_foot_ik_groups_forward_verbatim(self):
        # 足ＩＫ 位移组经薄转发原样送达前端；schema 不限界 position_* 数值。
        bridge, captured = await self._bridge_capturing({'pendingVersion': 'pv1', 'target': _TARGET})
        bridge.scope.begin(json.dumps([_TARGET]), '精修')
        bridge.scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        forward = server.make_forward(bridge)
        args = {**_args('set_upper_body_pose'), 'bodyKeys': [
            {'frame': 6, 'weights': {'leftFootIk': {'position_x': -1.5}, 'rightFootIk': {'position_z': 2}}}]}
        result = await forward('set_upper_body_pose', args)
        self.assertFalse(result.get('is_error'))
        weights = captured['args']['bodyKeys'][0]['weights']
        self.assertEqual(weights['leftFootIk']['position_x'], -1.5)
        self.assertEqual(weights['rightFootIk']['position_z'], 2)

    async def test_write_tool_blocked_without_sampling_never_reaches_frontend(self):
        bridge, captured = await self._bridge_capturing({})
        bridge.scope.begin(json.dumps([_TARGET]), '精修')  # 未采样
        forward = server.make_forward(bridge)
        result = await forward('move_effector', _args('move_effector'))
        self.assertTrue(result.get('is_error'))
        self.assertNotIn('tool', captured)  # 未广播到前端

    async def test_candidate_write_result_without_saved_flag_is_not_a_save(self):
        # 候选写工具不在 SAVE_TOOLS：即使回执没有 saved:true 也不算入库失败。
        bridge, _captured = await self._bridge_capturing({'pendingVersion': 'pv2', 'target': _TARGET})
        bridge.scope.begin(json.dumps([_TARGET]), '精修')
        bridge.scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        forward = server.make_forward(bridge)
        result = await forward('set_hand_shape', _args('set_hand_shape'))
        self.assertFalse(result.get('is_error'))


class PoseRefinementPrompts(unittest.TestCase):
    def test_flow_is_stated(self):
        prefix = build_static_prefix()
        for token in ('inspect_motion', 'describe_rig', 'analyze_pose', 'measure_hands',
                      'find_motion_events', 'compare_motion', 'adjust_joint_pose', 'move_effector',
                      'orient_palm', 'set_hand_shape', 'retime_body_part', 'set_toe_pose', 'pendingVersion',
                      '肩/髋关节宽度', 'pairs 省略即全部45对',
                      '组合试改', '用户确认', '先 inspect_motion 带 frames 非空采样原件',
                      '首次不传 pendingVersion', 'retime_body_part 先调速再调姿态',
                      'pendingVersion 必填，仅与当前同原件候选对比',
                      '仅原足ＩＫ已有轨且启用时按角色自身方向增量修正局部旋转',
                      '不改位移、非独立脚趾', '四项全零保持原动作'):
            with self.subTest(token=token):
                self.assertIn(token, prefix)

    def test_no_preview_motion_mixup_and_no_false_save_claim(self):
        prefix = build_static_prefix()
        self.assertIn('不能用 preview_motion 代替或保存', prefix)
        self.assertIn('未获用户确认前不得说已保存或已入库', prefix)
        # PERSONA 明确试改候选未确认前不入库。
        self.assertIn('试改阶段只报告已试改，未确认前不得说已保存或已入库', prefix)

    def test_initial_pose_guidance_is_stated(self):
        prefix = build_static_prefix()
        for token in ('set_initial_pose', 'stand/apose/tpose/raise_hand/akimbo', 'preserveFrom',
                      'transitionFrames', '先 inspect_motion 非空采样原件', '按开头动作自动选择',
                      '前置到原动作之前', '换算帧号', '没有 start/end/side', '不直接入库',
                      '确认入库或丢弃只走既有预览确认流程'):
            with self.subTest(token=token):
                self.assertIn(token, prefix)

    def test_upper_body_weight_routing(self):
        prompt = build_static_prefix()
        self.assertIn('必须先用 set_upper_body_pose', prompt)
        self.assertIn('torsoBone', prompt)
        self.assertIn('X- 前俯/低头、Y- 左转、Z- 左倾', prompt)
        self.assertNotIn('X+ 前俯', prompt)
        self.assertNotIn('才说明具体原因并对可用骨做单骨微调', prompt)
        self.assertIn('pelvis 旋转和位移均写センター，不写腰', prompt)
        # 足ＩＫ 位移：leftFootIk/rightFootIk 只写对应骨轨平移，需已有足 IK 控制轨。
        self.assertIn('leftFootIk/rightFootIk', prompt)
        self.assertIn('只改位移不改旋转', prompt)
        self.assertIn('local 骨轨位移（center/足ＩＫ）', prompt)
        self.assertNotIn('其他改动合并为一次 preview_motion', prompt)

    def test_prompt_is_deterministic(self):
        self.assertEqual(build_static_prefix(), build_static_prefix())


if __name__ == '__main__':
    unittest.main()