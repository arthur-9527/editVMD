"""二期高级姿势：注册、参数契约、权限、转发、提示。离线，不请求模型或视频服务。

覆盖 7 个新工具：
  只读   find_motion_artifacts / find_support_intervals
  候选写 follow_body_point / repair_motion_artifacts / transfer_body_part / contact_hands / stabilize_contact

同时校验：候选写禁止 SAVE、target 需 version 且同轮已非空采样；transfer_body_part 的
source 独立授权（结构一致、版本、采样、checked 范围、非同一引用、越权拒绝、checked 覆盖）；
新工具不得经 preview_motion.operations / refine_hands 夹带绕过；一期能力保持。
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

ADV_READONLY = ('find_motion_artifacts', 'find_support_intervals')
ADV_WRITE = ('follow_body_point', 'repair_motion_artifacts', 'transfer_body_part',
             'contact_hands', 'stabilize_contact')
ADV_ALL = ADV_READONLY + ADV_WRITE

# 一期工具：本次改动必须原样保留（measure_hands 为新增只读双手测量；
# set_toe_pose / set_initial_pose 为新增候选写，同样只试改不入库）。
PHASE1_TOOLS = ('describe_rig', 'analyze_pose', 'measure_hands', 'find_motion_events', 'compare_motion',
                'adjust_joint_pose', 'move_effector', 'orient_palm', 'set_hand_shape',
                'retime_body_part', 'set_toe_pose', 'set_upper_body_pose', 'set_initial_pose')

# 每个工具一份能过 schema/转发的最小参数（target / source 由测试注入）。
_MIN_ARGS = {
    'find_motion_artifacts': {'from': 0, 'to': 120, 'bone': '左腕'},
    'find_support_intervals': {'from': 0, 'to': 120, 'side': '左', 'ground': 0.0},
    'follow_body_point': {'start': 0, 'end': 30, 'side': '右',
                          'referenceBone': '腰', 'reference': 10, 'x': 0.2},
    'repair_motion_artifacts': {'start': 0, 'end': 30, 'bone': '左ひじ', 'mode': 'spike'},
    'transfer_body_part': {'start': 0, 'end': 60, 'source': {'kind': 'clip', 'id': 'c2', 'version': 'v2'},
                           'sourceStart': 5, 'sourceEnd': 40, 'side': '双', 'part': 'arm'},
    'contact_hands': {'start': 0, 'end': 30, 'confirmed': True},
    'stabilize_contact': {'start': 0, 'end': 30, 'side': '双', 'ground': 0.0, 'confirmed': True},
}
_TARGET = {'kind': 'clip', 'id': 'c1', 'version': 'v1'}
_SOURCE = {'kind': 'clip', 'id': 'c2', 'version': 'v2'}
# source 的 inspect 回执带编排区间，用于「范围必须在 checked 范围内」检查。
_SOURCE_CHECKED = {**_SOURCE, 'from': 0, 'to': 100}


def _args(name, **overrides):
    args = {'target': dict(_TARGET), **_MIN_ARGS[name]}
    args.update(overrides)
    return args


def _scope_target_source(target_checked=False):
    """target 与 source 均已 @ 授权、inspect 非空采样并记录 checked。"""
    scope = MotionScope()
    scope.begin(json.dumps([_TARGET, _SOURCE]), '精修并迁移')
    scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1, 2]}})
    scope.record('inspect_motion', {
        'ok': True,
        'data': {'target': _SOURCE_CHECKED if target_checked else _SOURCE, 'samples': [3]},
    })
    return scope


class AdvancedPoseRegistration(unittest.TestCase):
    def test_all_seven_registered_enabled_and_unique(self):
        names = [n for n, _, _ in server.TOOL_SPECS]
        enabled = server.mcp_tool_names()
        for name in ADV_ALL:
            with self.subTest(tool=name):
                self.assertIn(name, names)
                self.assertEqual(names.count(name), 1)
                self.assertIn(name, server._ENABLED)
                self.assertIn(f'mcp__editvmd__{name}', enabled)
                # 必须薄转发到前端，不是后端本地工具。
                self.assertNotIn(name, server._BACKEND_TOOLS)

    def test_schema_fields_exact(self):
        specs = {n: f for n, _, f in server.TOOL_SPECS}
        expected = {
            'find_motion_artifacts': {'target', 'pendingVersion', 'from', 'to', 'bone', 'threshold'},
            'find_support_intervals': {'target', 'pendingVersion', 'from', 'to', 'side', 'ground', 'tolerance'},
            'follow_body_point': {'target', 'pendingVersion', 'start', 'end', 'fade', 'side',
                                  'referenceBone', 'reference', 'point', 'x', 'y', 'z'},
            # repair 没有 fade。
            'repair_motion_artifacts': {'target', 'pendingVersion', 'start', 'end', 'bone', 'mode', 'strength'},
            'transfer_body_part': {'target', 'pendingVersion', 'start', 'end', 'fade', 'source',
                                   'sourceStart', 'sourceEnd', 'side', 'part', 'matchFrames'},
            'contact_hands': {'target', 'pendingVersion', 'start', 'end', 'fade', 'confirmed', 'gap'},
            'stabilize_contact': {'target', 'pendingVersion', 'start', 'end', 'fade', 'side',
                                  'ground', 'confirmed', 'tolerance', 'pelvis'},
        }
        for name, fields in expected.items():
            with self.subTest(tool=name):
                self.assertEqual(set(specs[name]), fields)

    def test_schema_types(self):
        specs = {n: f for n, _, f in server.TOOL_SPECS}
        schema = lambda n: server._tool_schema(n, specs[n])  # noqa: E731
        self.assertEqual(schema('contact_hands')['properties']['confirmed']['type'], 'boolean')
        self.assertEqual(schema('stabilize_contact')['properties']['pelvis']['type'], 'boolean')
        self.assertEqual(schema('transfer_body_part')['properties']['source']['type'], 'object')
        self.assertEqual(schema('find_motion_artifacts')['properties']['threshold']['type'], 'number')
        self.assertEqual(schema('find_support_intervals')['properties']['tolerance']['type'], 'number')
        self.assertEqual(schema('contact_hands')['properties']['gap']['type'], 'number')
        self.assertEqual(schema('repair_motion_artifacts')['properties']['strength']['type'], 'number')
        for name in ('follow_body_point', 'stabilize_contact'):
            self.assertEqual(schema(name)['properties']['start']['type'], 'integer')
        self.assertEqual(schema('follow_body_point')['properties']['reference']['type'], 'integer')
        self.assertEqual(schema('transfer_body_part')['properties']['matchFrames']['type'], 'integer')

    def test_required_fields_exact(self):
        specs = {n: f for n, _, f in server.TOOL_SPECS}
        schema = lambda n: server._tool_schema(n, specs[n])  # noqa: E731
        self.assertEqual(schema('find_motion_artifacts')['required'], ['target', 'from', 'to', 'bone'])
        self.assertEqual(schema('find_support_intervals')['required'],
                         ['target', 'from', 'to', 'side', 'ground'])
        self.assertEqual(schema('follow_body_point')['required'],
                         ['target', 'start', 'end', 'side', 'referenceBone', 'reference'])
        self.assertEqual(schema('repair_motion_artifacts')['required'],
                         ['target', 'start', 'end', 'bone', 'mode'])
        self.assertEqual(schema('transfer_body_part')['required'],
                         ['target', 'start', 'end', 'source', 'sourceStart', 'sourceEnd', 'side'])
        self.assertEqual(schema('contact_hands')['required'], ['target', 'start', 'end', 'confirmed'])
        self.assertEqual(schema('stabilize_contact')['required'],
                         ['target', 'start', 'end', 'side', 'ground', 'confirmed'])

    def test_optionals_not_required(self):
        specs = {n: f for n, _, f in server.TOOL_SPECS}
        schema = lambda n: server._tool_schema(n, specs[n])  # noqa: E731
        # pendingVersion 全部可选（首次不传）。
        for name in ADV_ALL:
            self.assertNotIn('pendingVersion', schema(name)['required'], name)
        # 除 repair 外的候选写都有可选 fade。
        for name in ('follow_body_point', 'transfer_body_part', 'contact_hands', 'stabilize_contact'):
            self.assertIn('fade', schema(name)['properties'], name)
            self.assertNotIn('fade', schema(name)['required'], name)
        self.assertNotIn('fade', schema('repair_motion_artifacts')['properties'])
        # 其余可选字段不进 required。
        self.assertNotIn('threshold', schema('find_motion_artifacts')['required'])
        self.assertNotIn('tolerance', schema('find_support_intervals')['required'])
        self.assertNotIn('tolerance', schema('stabilize_contact')['required'])
        self.assertNotIn('pelvis', schema('stabilize_contact')['required'])
        for key in ('point', 'x', 'y', 'z'):
            self.assertNotIn(key, schema('follow_body_point')['required'])
        self.assertNotIn('strength', schema('repair_motion_artifacts')['required'])
        for key in ('part', 'matchFrames'):
            self.assertNotIn(key, schema('transfer_body_part')['required'])
        self.assertNotIn('gap', schema('contact_hands')['required'])

    def test_readonly_target_needs_no_version_write_target_needs_version(self):
        specs = {n: f for n, _, f in server.TOOL_SPECS}
        for name in ADV_READONLY:
            with self.subTest(tool=name, kind='readonly'):
                schema = server._tool_schema(name, specs[name])
                self.assertEqual(schema['properties']['target']['required'], ['kind', 'id'])
                self.assertEqual(set(schema['properties']['target']['properties']['kind']['enum']),
                                 {'clip', 'placement'})
        for name in ADV_WRITE:
            with self.subTest(tool=name, kind='write'):
                schema = server._tool_schema(name, specs[name])
                self.assertIn('version', schema['properties']['target']['required'])
                self.assertEqual(set(schema['properties']['target']['properties']['kind']['enum']),
                                 {'clip', 'placement'})

    def test_progress_labels_cover_new_tools(self):
        registered = {n.removeprefix('mcp__editvmd__') for n in server.mcp_tool_names()}
        self.assertEqual(set(TOOL_LABELS), registered | {'WebSearch'})
        for name in ADV_ALL:
            with self.subTest(tool=name):
                self.assertIn(name, TOOL_LABELS)
                self.assertNotEqual(tool_label(name, {}), '正在处理…', name)


class AdvancedPosePermissions(unittest.TestCase):
    def test_all_seven_in_target_tools_and_none_in_save_tools(self):
        for name in ADV_ALL:
            with self.subTest(tool=name):
                self.assertIn(name, TARGET_TOOLS)
                # 候选写禁止 SAVE：不进 SAVE_TOOLS，不触发入库确认。
                self.assertNotIn(name, SAVE_TOOLS)

    def test_write_tools_are_candidate_tools(self):
        for name in ADV_WRITE:
            with self.subTest(tool=name):
                self.assertIn(name, motion_scope._CANDIDATE_TOOLS)
                self.assertNotIn(name, SAVE_TOOLS)
        for name in ADV_READONLY:
            self.assertNotIn(name, motion_scope._CANDIDATE_TOOLS)

    def test_unauthorized_target_rejected_for_all_seven(self):
        for name in ADV_ALL:
            with self.subTest(tool=name):
                scope = MotionScope()
                scope.begin('', '高级姿势')  # 没有绑定任何引用
                with self.assertRaises(ValueError):
                    scope.authorize(name, _args(name))

    def test_readonly_tools_need_no_sampling(self):
        for name in ADV_READONLY:
            with self.subTest(tool=name):
                scope = MotionScope()
                scope.begin(json.dumps([_TARGET]), '扫描')
                scope.authorize(name, _args(name))
                self.assertEqual(scope.sampled, set())

    def test_write_tools_require_sampling_and_version_in_same_turn(self):
        for name in ADV_WRITE:
            with self.subTest(tool=name):
                scope = MotionScope()
                scope.begin(json.dumps([_TARGET, _SOURCE]), '试改')
                # 有引用但未采样 -> 拒绝。
                with self.assertRaises(ValueError):
                    scope.authorize(name, _args(name))
                # inspect 但空采样 -> 仍未采样 -> 拒绝。
                scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET}})
                with self.assertRaises(ValueError):
                    scope.authorize(name, _args(name))
                # target 与（迁移工具的）source 都非空采样 -> 通过，
                # target 被替换为已校验的 checked（仍含 version）。
                scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1, 2]}})
                scope.record('inspect_motion', {'ok': True, 'data': {'target': _SOURCE, 'samples': [3]}})
                args = _args(name)
                scope.authorize(name, args)
                self.assertIn(('clip', 'c1'), scope.sampled)
                self.assertEqual(args['target']['version'], 'v1')

    def test_write_tools_reject_version_mismatch(self):
        for name in ADV_WRITE:
            with self.subTest(tool=name):
                scope = _scope_target_source()
                wrong = {'kind': 'clip', 'id': 'c1', 'version': 'WRONG'}
                with self.assertRaises(ValueError):
                    scope.authorize(name, {'target': wrong, **_MIN_ARGS[name]})

    def test_contact_tools_reject_missing_or_false_confirmation(self):
        for name in ('contact_hands', 'stabilize_contact'):
            with self.subTest(tool=name):
                scope = _scope_target_source()
                # confirmed 缺失 -> 拒绝（不得编造确认）。
                args = _args(name)
                del args['confirmed']
                with self.assertRaises(ValueError):
                    scope.authorize(name, args)
                # confirmed=false -> 拒绝。
                with self.assertRaises(ValueError):
                    scope.authorize(name, _args(name, confirmed=False))
                # 非 True 的值（如 1）也拒绝。
                with self.assertRaises(ValueError):
                    scope.authorize(name, _args(name, confirmed=1))
                # confirmed=true -> 通过。
                scope.authorize(name, _args(name, confirmed=True))

    def test_transfer_rejects_same_reference_as_target(self):
        scope = _scope_target_source()
        with self.assertRaises(ValueError):
            scope.authorize('transfer_body_part', _args('transfer_body_part', source=dict(_TARGET)))

    def test_transfer_rejects_unauthorized_source(self):
        scope = _scope_target_source()
        ghost = {'kind': 'clip', 'id': 'ghost', 'version': 'v'}
        with self.assertRaises(ValueError):
            scope.authorize('transfer_body_part', _args('transfer_body_part', source=ghost))

    def test_transfer_rejects_bad_source_structure(self):
        scope = _scope_target_source()
        for bad in (
            None,                                   # 缺失
            'c2',                                   # 非 dict
            {'kind': 'video', 'id': 'x'},           # 结构不符（video 不是动作）
            {'kind': 'clip'},                       # 缺 id
            {'kind': 'clip', 'id': ''},             # 空 id
        ):
            with self.subTest(source=bad):
                with self.assertRaises(ValueError):
                    scope.authorize('transfer_body_part', _args('transfer_body_part', source=bad))

    def test_transfer_rejects_unsampled_source(self):
        # source 已 @ 授权但未 inspect 采样 -> 拒绝。
        scope = MotionScope()
        scope.begin(json.dumps([_TARGET, _SOURCE]), '迁移')
        scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        with self.assertRaises(ValueError):
            scope.authorize('transfer_body_part', _args('transfer_body_part'))

    def test_transfer_rejects_stale_or_unread_source_version(self):
        scope = _scope_target_source()
        # 来源版本与 @ 引用不符 -> 拒绝。
        with self.assertRaises(ValueError):
            scope.authorize('transfer_body_part',
                            _args('transfer_body_part', source={'kind': 'clip', 'id': 'c2', 'version': 'WRONG'}))
        # 来源缺 version（未读取 checked）-> 拒绝。
        with self.assertRaises(ValueError):
            scope.authorize('transfer_body_part',
                            _args('transfer_body_part', source={'kind': 'clip', 'id': 'c2'}))

    def test_transfer_source_range_must_be_within_checked(self):
        scope = _scope_target_source(target_checked=True)  # source checked 为 from 0..to 100
        scope.authorize('transfer_body_part', _args('transfer_body_part'))  # 5..40 在范围内
        for start, end in ((5, 100), (False, 40), (120, 150), (-10, 40), (50, 150), (60, 50)):
            with self.subTest(source=(start, end)):
                with self.assertRaises(ValueError):
                    scope.authorize('transfer_body_part',
                                    _args('transfer_body_part', sourceStart=start, sourceEnd=end))

    def test_transfer_replaces_source_with_checked(self):
        scope = _scope_target_source(target_checked=True)
        sent = {'kind': 'clip', 'id': 'c2', 'version': 'v2'}
        args = _args('transfer_body_part', source=sent)
        scope.authorize('transfer_body_part', args)
        # source 整体被 checked 回执覆盖（副本，含授权区间），不是模型传入的原对象。
        self.assertEqual(args['source'], _SOURCE_CHECKED)
        self.assertIsNot(args['source'], sent)

    def test_advanced_tools_cannot_be_smuggled_via_preview_or_refine_operations(self):
        scope = _scope_target_source()
        for name in ADV_ALL:
            for tool in ('preview_motion', 'refine_hands'):
                with self.subTest(tool=tool, op=name):
                    with self.assertRaises(ValueError):
                        scope.authorize(tool, {'target': dict(_TARGET), 'operations': [{'op': name}]})

    def test_direct_save_rejects_pose_operations_and_internal_data(self):
        scope = _scope_target_source()
        for op in ({'op': 'move_effector'}, {'op': 'thumbs_up'}, {'op': 'adjust_joint_pose'},
                   {'op': 'repair', 'patch': {}}, {'op': 'repair', 'sourceReceipt': _SOURCE}):
            with self.subTest(op=op), self.assertRaises(ValueError):
                scope.authorize('preview_motion', {'target': dict(_TARGET), 'operations': [op]})

    def test_ordinary_preview_and_refine_operations_still_permitted(self):
        scope = _scope_target_source()
        scope.authorize('preview_motion', {'target': dict(_TARGET), 'operations': [{'op': 'repair'}]})
        scope.authorize('refine_hands', {'target': dict(_TARGET), 'operations': [{'op': 'thumbs_up'}]})

    def test_intended_advanced_flow_is_permitted(self):
        # 扫描 -> 锁脚 -> 跟随 -> 接触 -> 迁移，全程同一原件版本与候选链。
        scope = _scope_target_source(target_checked=True)
        scope.authorize('find_motion_artifacts', _args('find_motion_artifacts'))
        scope.authorize('find_support_intervals', _args('find_support_intervals'))
        scope.authorize('stabilize_contact', _args('stabilize_contact'))
        scope.authorize('follow_body_point', _args('follow_body_point', pendingVersion='pv-1'))
        scope.authorize('contact_hands', _args('contact_hands', pendingVersion='pv-2'))
        scope.authorize('repair_motion_artifacts', _args('repair_motion_artifacts', pendingVersion='pv-3'))
        scope.authorize('transfer_body_part', _args('transfer_body_part', pendingVersion='pv-4'))


class AdvancedPoseForwarding(unittest.IsolatedAsyncioTestCase):
    async def test_all_seven_forward_original_names(self):
        bridge = AsyncMock()
        bridge.call.return_value = {'ok': True, 'data': {'pendingVersion': 'pv1'}}
        forward = server.make_forward(bridge)
        for name in ADV_ALL:
            with self.subTest(tool=name):
                args = _args(name)
                result = await forward(name, args)
                self.assertFalse(result.get('is_error'), name)
                # 薄转发：工具原名原样送到前端（editor_v2/ 前缀）。
                self.assertEqual(bridge.call.await_args.args[0], name)
                self.assertEqual(bridge.call.await_args.args[1]['target'], args['target'])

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

    async def test_write_tool_forwards_original_name_and_edit_params(self):
        bridge, captured = await self._bridge_capturing({'pendingVersion': 'pv1', 'target': _TARGET})
        bridge.scope.begin(json.dumps([_TARGET, _SOURCE]), '迁移')
        bridge.scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        bridge.scope.record('inspect_motion', {
            'ok': True, 'data': {'target': _SOURCE_CHECKED, 'samples': [3]},
        })
        forward = server.make_forward(bridge)
        result = await forward('transfer_body_part', _args('transfer_body_part'))
        self.assertFalse(result.get('is_error'))
        self.assertEqual(captured['tool'], EDITOR_PREFIX + 'transfer_body_part')
        # 编辑参数原样转发；target / source 被替换为已校验的 checked（仍含 version）。
        self.assertEqual(captured['args']['side'], '双')
        self.assertEqual(captured['args']['part'], 'arm')
        self.assertEqual(captured['args']['sourceStart'], 5)
        self.assertEqual(captured['args']['target']['version'], 'v1')
        self.assertEqual(captured['args']['source'], _SOURCE_CHECKED)

    async def test_write_tool_blocked_without_sampling_never_reaches_frontend(self):
        bridge, captured = await self._bridge_capturing({})
        bridge.scope.begin(json.dumps([_TARGET]), '试改')  # 未采样
        forward = server.make_forward(bridge)
        result = await forward('follow_body_point', _args('follow_body_point'))
        self.assertTrue(result.get('is_error'))
        self.assertNotIn('tool', captured)  # 未广播到前端

    async def test_contact_without_confirmation_never_reaches_frontend(self):
        bridge, captured = await self._bridge_capturing({})
        bridge.scope.begin(json.dumps([_TARGET]), '接触')
        bridge.scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        forward = server.make_forward(bridge)
        args = _args('contact_hands')
        del args['confirmed']
        result = await forward('contact_hands', args)
        self.assertTrue(result.get('is_error'))
        self.assertNotIn('tool', captured)

    async def test_smuggled_advanced_op_never_reaches_frontend(self):
        bridge, captured = await self._bridge_capturing({})
        bridge.scope.begin(json.dumps([_TARGET]), '试改')
        bridge.scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        forward = server.make_forward(bridge)
        result = await forward('preview_motion', {
            'target': dict(_TARGET), 'operations': [{'op': 'contact_hands'}],
        })
        self.assertTrue(result.get('is_error'))
        self.assertNotIn('tool', captured)

    async def test_candidate_write_result_without_saved_flag_is_not_a_save(self):
        # 候选写工具不在 SAVE_TOOLS：回执没有 saved:true 也不算入库失败。
        bridge, _captured = await self._bridge_capturing({'pendingVersion': 'pv2', 'target': _TARGET})
        bridge.scope.begin(json.dumps([_TARGET]), '试改')
        bridge.scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        forward = server.make_forward(bridge)
        result = await forward('repair_motion_artifacts', _args('repair_motion_artifacts'))
        self.assertFalse(result.get('is_error'))


class AdvancedPosePrompts(unittest.TestCase):
    def test_advanced_flow_is_stated(self):
        prefix = build_static_prefix()
        for token in ('find_motion_artifacts', 'find_support_intervals', 'follow_body_point',
                      'repair_motion_artifacts', 'transfer_body_part', 'contact_hands', 'stabilize_contact',
                      '先锁脚、后跟随、再接触', '禁止编造确认', 'confirmed=true',
                      'pelvis 重心微调仅用户明确允许才传', '仅骨点约束，不保证网格无穿插',
                      'ground 是足首近地世界Y，不是地板Y', 'threshold 为度、默认12',
                      'source 必须独立 @ 授权、同轮非空采样并做过版本检查',
                      '不得与 target 是同一引用', '区间落在其已检查范围内',
                      '禁止经 preview_motion 的 operations 或 refine_hands 的 operations 夹带绕过'):
            with self.subTest(token=token):
                self.assertIn(token, prefix)

    def test_phase_one_guidance_preserved(self):
        prefix = build_static_prefix()
        for token in ('先 inspect_motion 带 frames 非空采样原件',
                      '不能用 preview_motion 代替或保存',
                      '未获用户确认前不得说已保存或已入库',
                      '首次不传 pendingVersion',
                      'retime_body_part 先调速再调姿态',
                      'pendingVersion 必填，仅与当前同原件候选对比',
                      '试改阶段只报告已试改，未确认前不得说已保存或已入库',
                      'set_toe_pose',
                      '仅原足ＩＫ已有轨且启用时按角色自身方向增量修正局部旋转'):
            with self.subTest(token=token):
                self.assertIn(token, prefix)

    def test_prompt_is_deterministic(self):
        self.assertEqual(build_static_prefix(), build_static_prefix())


class PhaseOnePreserved(unittest.TestCase):
    def test_phase_one_tools_still_registered_and_enabled(self):
        names = [n for n, _, _ in server.TOOL_SPECS]
        for name in PHASE1_TOOLS:
            with self.subTest(tool=name):
                self.assertIn(name, names)
                self.assertIn(name, server._ENABLED)
                self.assertIn(name, TARGET_TOOLS)
        self.assertEqual(
            motion_scope._CANDIDATE_TOOLS - set(ADV_WRITE),
            {'refine_hands', 'adjust_joint_pose', 'move_effector', 'orient_palm',
             'set_hand_shape', 'retime_body_part', 'set_toe_pose', 'set_upper_body_pose', 'set_initial_pose'},
        )

    def test_save_tools_unchanged(self):
        self.assertEqual(SAVE_TOOLS, {
            'preview_motion', 'import_vmd_bytes', 'import_emotion_vmd_bytes',
            'import_capture', 'transfer_video_face',
            'generate_motion', 'generate_walk_cycle', 'generate_idle_breath',
        })

    def test_phase_one_candidate_flow_still_permitted(self):
        scope = MotionScope()
        scope.begin(json.dumps([_TARGET]), '精修')
        scope.record('inspect_motion', {'ok': True, 'data': {'target': _TARGET, 'samples': [1]}})
        scope.authorize('move_effector', {'target': dict(_TARGET), 'start': 0, 'end': 12, 'side': '左', 'x': 0.05})


if __name__ == '__main__':
    unittest.main()
