"""新动作创作契约（离线）。不请求动作 / 表情 / 视频外部服务。"""
import base64
import json
import re
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from app.config import settings
from app.ai.motion_scope import MotionScope
from app.ai.tools import expression_model, motion_model, server


def payload(result):
    if result.get('is_error'):
        raise AssertionError(result['content'])
    return json.loads(result['content'][0]['text'])


def ref_id_of(result):
    """从回执文本提取 referenceId（分页结果先解出 jsonPart 再匹配）。"""
    text = result['content'][0]['text']
    try:
        data = json.loads(text)
        if isinstance(data, dict) and isinstance(data.get('jsonPart'), str):
            text = data['jsonPart']
    except ValueError:
        pass
    match = re.search(r'"referenceId":"([0-9a-f]+)"', text)
    return match.group(1) if match else None


class MotionCreation(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.bridge = AsyncMock()
        self.bridge.scope = MotionScope()
        self.bridge.call = AsyncMock(return_value={'ok': True, 'data': {}})
        self.forward = server.make_forward(self.bridge)

    async def grant_reference(self, kind='reference', last_frame=30, foot=False, support=None):
        """真实流程取身体参考：begin 开新轮 → get_motion_reference(source=local) 成功。
        返回本轮有效的 referenceId（凭证在发放时 valid=False，非分页结果立即生效）。
        参考 motion 须含实际权重键；foot=True 另写足 IK 位置键，support 传支撑区间。"""
        self.bridge.scope.begin('', '取参考')
        keys = [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}}}]
        if foot:
            keys[0]['leftFootIk'] = {'right': 0.1, 'up': 0.2, 'forward': 0.0}
        self.bridge.call.return_value = {'ok': True, 'data': {
            'kind': kind, 'motion': {'version': 1, 'lastFrame': last_frame, 'keys': keys,
                                     'support': support or []},
            'landings': [], 'warnings': [],
        }}
        with patch.object(
            server, '_gen_local',
            AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm', 'name': '挥手', 'text': '挥手'}),
        ):
            await self.forward('get_motion_reference', {'text': '挥手'})
        return list(self.bridge.scope.motion_refs)[-1]

    # ------------------------------------------------------------ generate_motion 校验

    async def test_generate_motion_rejects_empty_payload(self):
        result = await self.forward('generate_motion', {})
        self.assertTrue(result['is_error'])

    async def test_generate_motion_rejects_keyposes_mix(self):
        for args in (
            {'motion': {'version': 1}, 'keyposes': []},
            {'keyposes': [], 'morphTracks': {'笑い': [[0, 0]]}},
            {'keyposes': [], 'lastFrame': 10},
        ):
            result = await self.forward('generate_motion', args)
            self.assertTrue(result['is_error'], args)

    async def test_generate_motion_rejects_last_frame_without_tracks(self):
        result = await self.forward('generate_motion', {'lastFrame': 30})
        self.assertTrue(result['is_error'])

    async def test_generate_motion_payloads_forward_as_is(self):
        # 弱峰值原样保留：不归一化、不精简。身体提交先走真实参考流程取得凭证。
        ref_id = await self.grant_reference()
        tracks = {'笑い': [[0, 0], [8, 0.3], [24, 0.3], [36, 0]]}
        segment = {'action': '笑', 'referenceId': ref_id, 'from': 0, 'to': 30}
        for args in (
            {'morphTracks': tracks, 'lastFrame': 36, 'opts': {'name': '笑'}},
            {'motion': {'version': 1, 'fps': 30}, 'morphTracks': tracks, 'lastFrame': 36,
             'referenceSegments': [segment]},
            {'keyposes': [{'frame': 0, 'joints': {}}, {'frame': 30, 'joints': {}}],
             'referenceSegments': [{'action': '笑', 'referenceId': ref_id, 'from': 0, 'to': 31}]},
        ):
            await self.forward('generate_motion', args)
            tool, forwarded = self.bridge.call.call_args[0]
            self.assertEqual(tool, 'generate_motion')
            for key, value in args.items():
                if key == 'referenceSegments':
                    continue  # 仅后端校验，不转发前端。
                self.assertEqual(forwarded[key], value, f'{key} 未原样转发')
            self.assertNotIn('referenceSegments', forwarded)

    # ------------------------------------------------------------ 参考凭证门槛

    async def test_body_requires_reference_segments(self):
        self.bridge.scope.begin('', '挥手')
        result = await self.forward('generate_motion', {'motion': {'version': 1}})
        self.assertTrue(result['is_error'])
        self.assertIn('referenceSegments', result['content'][0]['text'])
        self.assertEqual(self.bridge.call.call_count, 0)

    async def test_body_rejects_empty_segments(self):
        ref_id = await self.grant_reference()
        before = self.bridge.call.call_count
        result = await self.forward(
            'generate_motion', {'motion': {'version': 1}, 'referenceSegments': []})
        self.assertTrue(result['is_error'])
        self.assertEqual(self.bridge.call.call_count, before)
        self.assertIsInstance(ref_id, str)

    async def test_unknown_or_fabricated_reference_id_rejected(self):
        self.bridge.scope.begin('', '挥手')
        result = await self.forward('generate_motion', {
            'motion': {'version': 1},
            'referenceSegments': [{'action': '挥手', 'referenceId': 'f' * 32, 'from': 0, 'to': 30}],
        })
        self.assertTrue(result['is_error'])
        self.assertIn('referenceId', result['content'][0]['text'])

    async def test_reference_expired_next_round(self):
        ref_id = await self.grant_reference()
        before = self.bridge.call.call_count
        self.bridge.scope.begin('', '新一轮')  # begin 清空上轮凭证
        result = await self.forward('generate_motion', {
            'motion': {'version': 1},
            'referenceSegments': [{'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 30}],
        })
        self.assertTrue(result['is_error'])
        self.assertEqual(self.bridge.call.call_count, before)

    async def test_pure_expression_exempt_from_reference(self):
        self.bridge.scope.begin('', '笑')
        args = {'morphTracks': {'笑い': [[0, 0], [36, 0]]}, 'lastFrame': 36}
        await self.forward('generate_motion', args)
        tool, forwarded = self.bridge.call.call_args[0]
        self.assertEqual(tool, 'generate_motion')
        self.assertEqual(forwarded['morphTracks'], args['morphTracks'])

    async def test_pure_expression_rejects_reference_segments(self):
        ref_id = await self.grant_reference()
        before = self.bridge.call.call_count
        result = await self.forward('generate_motion', {
            'morphTracks': {'笑い': [[0, 0]]}, 'lastFrame': 30,
            'referenceSegments': [{'action': '笑', 'referenceId': ref_id, 'from': 0, 'to': 30}],
        })
        self.assertTrue(result['is_error'])
        self.assertEqual(self.bridge.call.call_count, before)

    async def test_segment_out_of_product_range_rejected(self):
        # from/to 是成品时间线半开区间：参考长度不限成品，成品 lastFrame=30 → 上界 31。
        ref_id = await self.grant_reference(last_frame=30)
        product = {'version': 1, 'lastFrame': 30}
        before = self.bridge.call.call_count
        for bad in ({'from': 0, 'to': 32}, {'from': -1, 'to': 30}, {'from': 5, 'to': 5},
                    {'from': '0', 'to': 30}, {'from': 20, 'to': 10}):
            result = await self.forward('generate_motion', {
                'motion': product,
                'referenceSegments': [{'action': '挥手', 'referenceId': ref_id, **bad}],
            })
            self.assertTrue(result['is_error'], bad)
        self.assertEqual(self.bridge.call.call_count, before)
        # to=31（末帧+1）是合法上界，须覆盖成品 0–30 帧。
        ok = await self.forward('generate_motion', {
            'motion': product,
            'referenceSegments': [{'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 31}],
        })
        self.assertFalse(ok.get('is_error'))

    async def test_rotation_only_rejects_footwork_segment(self):
        ref_id = await self.grant_reference(kind='rotation_only')
        before = self.bridge.call.call_count
        result = await self.forward('generate_motion', {
            'motion': {'version': 1},
            'referenceSegments': [{'action': '向前走两步', 'referenceId': ref_id,
                                  'from': 0, 'to': 30, 'requiresFootwork': True}],
        })
        self.assertTrue(result['is_error'])
        self.assertIn('rotation_only', result['content'][0]['text'])
        self.assertEqual(self.bridge.call.call_count, before)

    async def test_rotation_only_allows_non_footwork_segment(self):
        ref_id = await self.grant_reference(kind='rotation_only')
        result = await self.forward('generate_motion', {
            'motion': {'version': 1},
            'referenceSegments': [{'action': '点头', 'referenceId': ref_id, 'from': 0, 'to': 30}],
        })
        self.assertFalse(result.get('is_error'))

    async def test_reference_reuse_and_overlap_allowed(self):
        ref_id = await self.grant_reference(last_frame=60)
        segments = [
            {'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 30},
            {'action': '点头', 'referenceId': ref_id, 'from': 24, 'to': 60},
        ]
        result = await self.forward('generate_motion', {'motion': {'version': 1}, 'referenceSegments': segments})
        self.assertFalse(result.get('is_error'))
        _, forwarded = self.bridge.call.call_args[0]
        self.assertNotIn('referenceSegments', forwarded)

    async def test_unavailable_reference_grants_no_credential(self):
        self.bridge.scope.begin('', '挥手')
        with patch.object(server, '_gen_local', AsyncMock(return_value={'ok': False, 'reason': '动作模型未启用'})):
            data = payload(await self.forward('get_motion_reference', {'text': '挥手'}))
        self.assertEqual(data['kind'], 'unavailable')
        self.assertEqual(self.bridge.scope.motion_refs, {})
        result = await self.forward('generate_motion', {
            'motion': {'version': 1},
            'referenceSegments': [{'action': '挥手', 'referenceId': 'f' * 32, 'from': 0, 'to': 30}],
        })
        self.assertTrue(result['is_error'])

    async def test_pagination_credential_valid_only_after_last_page(self):
        self.bridge.scope.begin('', '分页参考')
        warnings = ['w' * 20] * 3000  # 参考文本超过 20000 字符进入分页
        self.bridge.call.return_value = {'ok': True, 'data': {
            'kind': 'reference',
            'motion': {'version': 1, 'lastFrame': 30,
                       'keys': [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}}}]},
            'landings': [], 'warnings': warnings,
        }}
        with patch.object(server, '_gen_local', AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm'})):
            result = await self.forward('get_motion_reference', {'text': '挥手'})
        page_data = payload(result)
        self.assertIsNotNone(page_data.get('cursor'))
        ref_id = ref_id_of(result)
        self.assertTrue(ref_id)

        segment = {'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 30}
        gated = await self.forward('generate_motion', {'motion': {'version': 1}, 'referenceSegments': [segment]})
        self.assertTrue(gated['is_error'])  # 分页未读完，凭证未生效
        self.assertEqual(self.bridge.call.call_count, 1)

        while payload(result).get('cursor'):
            result = await self.forward('motion_page', {'cursor': payload(result)['cursor']})
        self.assertIsNone(payload(result).get('cursor'))

        passed = await self.forward('generate_motion', {'motion': {'version': 1}, 'referenceSegments': [segment]})
        self.assertFalse(passed.get('is_error'))
        self.assertEqual(self.bridge.call.call_count, 2)

    async def test_expression_reference_grants_no_body_credential(self):
        self.bridge.scope.begin('', '表情参考')
        self.bridge.call.return_value = {'ok': True, 'data': {
            'kind': 'expression', 'lastFrame': 36, 'morphTracks': {'笑い': [[0, 0]]}, 'warnings': [],
        }}
        with patch.object(expression_model, 'generate', return_value={'ok': True, 'vmd_bytes': b'ex'}):
            await self.forward('get_motion_reference', {'text': '开心', 'source': 'expression'})
        self.assertEqual(self.bridge.scope.motion_refs, {})

    async def test_video_reference_grants_no_body_credential(self):
        # 视频管线即使返回 body 形态的参考（kind='reference' + motion），source=video 也不发放凭证。
        self.bridge.scope.begin('', '视频参考')
        self.bridge.call.return_value = {'ok': True, 'data': {
            'kind': 'reference',
            'motion': {'version': 1, 'lastFrame': 30,
                       'keys': [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}}}]},
            'landings': [], 'warnings': [],
        }}
        with patch.object(
            server, '_video_action_bytes',
            AsyncMock(return_value={'vmd_bytes': b'vid', 'video_asset_id': 3, 'video_path': 'v.mp4'}),
        ):
            result = await self.forward('get_motion_reference', {'text': '挥手', 'source': 'video'})
        self.assertEqual(self.bridge.scope.motion_refs, {})
        self.assertNotIn('referenceId', result['content'][0]['text'])

    async def test_empty_keys_grant_no_credential(self):
        # 回执有末帧但 motion 无可用动作键（空 keys / 空 weights）→ 拒发凭证。
        for motion in (
            {'version': 1, 'lastFrame': 30, 'keys': []},
            {'version': 1, 'lastFrame': 30, 'keys': [{'frame': 0, 'weights': {}}]},
            {'version': 1, 'lastFrame': 30},
        ):
            self.bridge.scope.begin('', '空键参考')
            self.bridge.call.return_value = {'ok': True, 'data': {
                'kind': 'reference', 'motion': motion, 'landings': [], 'warnings': [],
            }}
            with patch.object(server, '_gen_local', AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm'})):
                result = await self.forward('get_motion_reference', {'text': '挥手'})
            self.assertTrue(result['is_error'], motion)
            self.assertEqual(self.bridge.scope.motion_refs, {})

    async def test_cross_turn_late_receipt_grants_no_credential(self):
        # await 期间 begin() 开新轮：迟到的旧轮回执按代数拒发，不进新 scope。
        self.bridge.scope.begin('', '挥手')

        async def late(tool, args):
            self.bridge.scope.begin('', '新一轮')  # 轮次切换，ref_epoch 递增
            return {'ok': True, 'data': {
                'kind': 'reference',
                'motion': {'version': 1, 'lastFrame': 30,
                           'keys': [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}}}]},
                'landings': [], 'warnings': [],
            }}

        self.bridge.call = AsyncMock(side_effect=late)
        with patch.object(server, '_gen_local', AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm'})):
            result = await self.forward('get_motion_reference', {'text': '挥手'})
        self.assertTrue(result['is_error'])
        self.assertIn('轮次', result['content'][0]['text'])
        self.assertEqual(self.bridge.scope.motion_refs, {})

    async def test_cross_turn_cursor_rejected(self):
        # 上轮分页 cursor 不得把旧文本/旧凭证带进新轮。
        self.bridge.scope.begin('', '分页参考')
        self.bridge.call.return_value = {'ok': True, 'data': {
            'kind': 'reference',
            'motion': {'version': 1, 'lastFrame': 30,
                       'keys': [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}}}]},
            'landings': [], 'warnings': ['w' * 20] * 3000,
        }}
        with patch.object(server, '_gen_local', AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm'})):
            result = await self.forward('get_motion_reference', {'text': '挥手'})
        cursor = payload(result)['cursor']
        self.assertIsNotNone(cursor)
        self.bridge.scope.begin('', '新一轮')  # 轮次切换，旧 cursor 作废
        result = await self.forward('motion_page', {'cursor': cursor})
        self.assertTrue(result['is_error'])
        self.assertIn('轮次', result['content'][0]['text'])

    async def test_product_longer_than_reference_allowed(self):
        # 参考时长与成品时长解耦：参考 10 帧，成品 60 帧，区间按成品时间线声明。
        ref_id = await self.grant_reference(last_frame=10)
        keys = [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}}},
                {'frame': 60, 'weights': {'躯干': {'pitch_forward': 0.2}}}]
        product = {'version': 1, 'lastFrame': 60, 'keys': keys}
        result = await self.forward('generate_motion', {
            'motion': product,
            'referenceSegments': [{'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 61}],
        })
        self.assertFalse(result.get('is_error'))

    async def test_coverage_gap_rejected(self):
        ref_id = await self.grant_reference()
        product = {'version': 1, 'lastFrame': 60}
        segments = [
            {'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 10},
            {'action': '点头', 'referenceId': ref_id, 'from': 20, 'to': 61},
        ]
        result = await self.forward('generate_motion', {'motion': product, 'referenceSegments': segments})
        self.assertTrue(result['is_error'])
        self.assertIn('缺口', result['content'][0]['text'])

    async def test_coverage_must_reach_product_end_rejected(self):
        ref_id = await self.grant_reference()
        product = {'version': 1, 'lastFrame': 60}
        result = await self.forward('generate_motion', {
            'motion': product,
            'referenceSegments': [{'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 30}],
        })
        self.assertTrue(result['is_error'])
        self.assertIn('须覆盖', result['content'][0]['text'])

    async def test_keyposes_timeline_range(self):
        # keyposes 无 lastFrame：成品上界取末帧+1（50 → 51）。
        ref_id = await self.grant_reference()
        keyposes = [{'frame': 0, 'joints': {}}, {'frame': 50, 'joints': {}}]
        ok = await self.forward('generate_motion', {
            'keyposes': keyposes,
            'referenceSegments': [{'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 51}],
        })
        self.assertFalse(ok.get('is_error'))
        bad = await self.forward('generate_motion', {
            'keyposes': keyposes,
            'referenceSegments': [{'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 52}],
        })
        self.assertTrue(bad['is_error'])
        gap = await self.forward('generate_motion', {
            'keyposes': keyposes,
            'referenceSegments': [{'action': '挥手', 'referenceId': ref_id, 'from': 0, 'to': 40}],
        })
        self.assertTrue(gap['is_error'])

    async def test_product_foot_changes_reject_rotation_only_without_flag(self):
        # 成品明确写了足 IK 位置变化：即使不声明 requiresFootwork，rotation_only 参考也不能当唯一参考。
        ref_id = await self.grant_reference(kind='rotation_only')
        product = {'version': 1, 'lastFrame': 30,
                   'keys': [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}},
                             'leftFootIk': {'right': 0.1, 'up': 0.2, 'forward': 0.0}}]}
        before = self.bridge.call.call_count
        result = await self.forward('generate_motion', {
            'motion': product,
            'referenceSegments': [{'action': '向前走两步', 'referenceId': ref_id, 'from': 0, 'to': 31}],
        })
        self.assertTrue(result['is_error'])
        self.assertIn('rotation_only', result['content'][0]['text'])
        self.assertEqual(self.bridge.call.call_count, before)

    async def test_product_foot_changes_require_foot_data_in_reference(self):
        product = {'version': 1, 'lastFrame': 30,
                   'keys': [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}},
                             'leftFootIk': {'right': 0.1, 'up': 0.2, 'forward': 0.0}}]}
        # 参考无脚部数据（无足 IK 键、无 support）→ 拒绝。
        ref_id = await self.grant_reference()
        before = self.bridge.call.call_count
        result = await self.forward('generate_motion', {
            'motion': product,
            'referenceSegments': [{'action': '向前走两步', 'referenceId': ref_id, 'from': 0, 'to': 31}],
        })
        self.assertTrue(result['is_error'])
        self.assertIn('脚部数据', result['content'][0]['text'])
        self.assertEqual(self.bridge.call.call_count, before)
        # 参考含足 IK 位置键 → 通过。
        foot_ref = await self.grant_reference(foot=True)
        ok = await self.forward('generate_motion', {
            'motion': product,
            'referenceSegments': [{'action': '向前走两步', 'referenceId': foot_ref, 'from': 0, 'to': 31}],
        })
        self.assertFalse(ok.get('is_error'))

    async def test_mcp_current_heading_and_reference_contract(self):
        schema = {name: server._tool_schema(name, fields)['properties'] for name, _, fields in server.TOOL_SPECS}
        self.assertEqual(schema['get_motion_reference']['source']['enum'], ['local', 'expression'])
        props = schema['generate_motion']['motion']['properties']
        self.assertEqual(props['space']['const'], 'heading_leg')
        self.assertIn('pivot', props['support']['items']['properties'])
        ref = await self.grant_reference(kind='rotation_only')
        mcp = server.make_forward(self.bridge, mcp=True)
        segments = [{'action': '看手', 'referenceId': ref, 'from': 0, 'to': 11},
                    {'action': '招手', 'referenceId': ref, 'from': 11, 'to': 31}]
        motion = {'version': 1, 'fps': 30, 'base': 'neutral', 'space': 'heading_leg',
                  'interpolation': 'smooth', 'lastFrame': 30, 'support': [],
                  'keys': [{'frame': 10, 'weights': {'head': {'pitch_forward': .4}}},
                           {'frame': 20, 'weights': {'right': {'elbow_flex': .5}}}]}
        for patch, message in [({'space': 'start_leg'}, 'heading_leg'), ({'lastFrame': None}, 'lastFrame')]:
            result = await mcp('generate_motion', {'motion': {**motion, **patch}, 'referenceSegments': segments})
            self.assertTrue(result['is_error'])
            self.assertIn(message, result['content'][0]['text'])
        missing = await mcp('generate_motion', {'motion': motion, 'referenceSegments': segments[:1]})
        self.assertIn('覆盖', missing['content'][0]['text'])
        self.bridge.call.return_value = {'ok': True, 'data': {'saved': True}}
        ok = await mcp('generate_motion', {'motion': motion, 'referenceSegments': segments})
        self.assertFalse(ok.get('is_error'))
        self.assertNotIn('referenceSegments', self.bridge.call.call_args.args[1])

    def test_unknown_support_and_foot_yaw_do_not_supply_footwork(self):
        key = {'frame': 0, 'weights': {'rightFootIk': {'yaw_right': .1}}}
        motion = {'keys': [key], 'support': [{'from': 0, 'to': 31, 'state': 'unknown'}]}
        self.assertEqual(server._reference_motion_facts(motion), (True, False))
        self.assertFalse(server._has_spatial({'leftFootIk': {'yaw_left': .4}}, ('leftFootIk',)))

    def test_overlap_allows_wave_reference_but_requires_concurrent_walk_data(self):
        creds = {'arms': {'valid': True, 'kind': 'rotation_only', 'foot': False},
                 'legs': {'valid': True, 'kind': 'reference', 'foot': True}}
        wave = {'action': '招手', 'referenceId': 'arms', 'from': 0, 'to': 31}
        walk = {'action': '向前走', 'referenceId': 'legs', 'from': 10, 'to': 31, 'requiresFootwork': True}
        check = server._validate_reference_segments
        for segments in ([wave, walk], [walk, wave]):
            self.assertIsNone(check(segments, creds, 31, {10, 30}))
            self.assertIn('脚部数据', check(segments, creds, 31, {9, 30}))
        self.assertIn('rotation_only', check([{**wave, 'requiresFootwork': True}, walk], creds, 31))
        creds['legs']['foot'] = False
        self.assertIn('脚部数据', check([wave, walk], creds, 31))

    async def test_reference_support_intervals_count_as_foot_data(self):
        # 支撑区间（support）也视为脚部数据。
        ref_id = await self.grant_reference(support=[{'from': 0, 'to': 10, 'state': 'left'}])
        product = {'version': 1, 'lastFrame': 30,
                   'keys': [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}},
                             'leftFootIk': {'right': 0.1, 'up': 0.2, 'forward': 0.0}}]}
        result = await self.forward('generate_motion', {
            'motion': product,
            'referenceSegments': [{'action': '向前走两步', 'referenceId': ref_id, 'from': 0, 'to': 31}],
        })
        self.assertFalse(result.get('is_error'))

    # ------------------------------------------------------------ get_motion_reference

    async def test_reference_local_is_default(self):
        with patch.object(
            server, '_gen_local',
            AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm', 'name': '挥手', 'text': '右手轻轻挥手'}),
        ):
            await self.forward('get_motion_reference', {'text': '右手轻轻挥手'})
        tool, forwarded = self.bridge.call.call_args[0]
        self.assertEqual(tool, 'get_motion_reference')
        self.assertEqual(forwarded['data_base64'], base64.b64encode(b'vm').decode('ascii'))
        self.assertEqual(forwarded['adaptation']['source'], 'youla')
        self.assertNotIn('referenceKind', forwarded)

    async def test_reference_expression_only_forwards_server_fields(self):
        with patch.object(
            expression_model, 'generate',
            return_value={'ok': True, 'name': '笑', 'vmd_bytes': b'ex', 'frames': 30},
        ):
            await self.forward('get_motion_reference', {'text': '开心', 'source': 'expression'})
        tool, forwarded = self.bridge.call.call_args[0]
        self.assertEqual(tool, 'get_motion_reference')
        self.assertEqual(forwarded['referenceKind'], 'expression')
        self.assertEqual(forwarded['data_base64'], base64.b64encode(b'ex').decode('ascii'))
        self.assertNotIn('adaptation', forwarded)
        # 参考不入库：只转发一次，不走 import_vmd_bytes。
        self.assertEqual(self.bridge.call.call_count, 1)

    async def test_reference_expression_passes_duration(self):
        gen = MagicMock(return_value={'ok': True, 'vmd_bytes': b'ex'})
        with patch.object(expression_model, 'generate', gen):
            await self.forward('get_motion_reference', {'text': '开心', 'source': 'expression', 'duration': 2})
        self.assertEqual(gen.call_args.kwargs['duration'], 2.0)
        gen.reset_mock()
        with patch.object(expression_model, 'generate', gen):
            await self.forward('get_motion_reference', {'text': '开心', 'source': 'expression', 'duration': 0})
        self.assertIsNone(gen.call_args.kwargs['duration'])

    async def test_reference_expression_unavailable(self):
        with patch.object(
            expression_model, 'generate', return_value={'ok': False, 'reason': '表情生成服务已禁用'},
        ):
            data = payload(await self.forward('get_motion_reference', {'text': '开心', 'source': 'expression'}))
        self.assertEqual(data['kind'], 'unavailable')
        self.assertEqual(self.bridge.call.call_count, 0)

    async def test_reference_video_uses_target_adaptation(self):
        with patch.object(
            server, '_video_action_bytes',
            AsyncMock(return_value={
                'name': '挥手', 'frames': 60, 'bone_count': 30, 'morph_count': 0,
                'vmd_bytes': b'vid', 'video_asset_id': 3, 'video_path': 'v.mp4',
            }),
        ):
            await self.forward('get_motion_reference', {'text': '挥手', 'source': 'video'})
        tool, forwarded = self.bridge.call.call_args[0]
        self.assertEqual(tool, 'get_motion_reference')
        self.assertEqual(forwarded['data_base64'], base64.b64encode(b'vid').decode('ascii'))
        self.assertEqual(forwarded['adaptation']['source'], 'target')

    async def test_reference_video_failure_has_no_fallback(self):
        with patch.object(server, '_video_action_bytes', AsyncMock(side_effect=RuntimeError('媒体功能未启用'))):
            result = await self.forward('get_motion_reference', {'text': '挥手', 'source': 'video'})
        self.assertTrue(result['is_error'])
        self.assertEqual(self.bridge.call.call_count, 0)

    async def test_reference_unknown_source(self):
        result = await self.forward('get_motion_reference', {'text': '挥手', 'source': 'magic'})
        self.assertTrue(result['is_error'])
        self.assertEqual(self.bridge.call.call_count, 0)

    # ------------------------------------------------------------ 结果校验

    async def test_reference_result_expression_shape(self):
        self.bridge.call.return_value = {'ok': True, 'data': {
            'kind': 'expression', 'lastFrame': 36,
            'morphTracks': {'笑い': [[0, 0], [8, 0.9], [24, 0.9], [36, 0]]}, 'warnings': [],
        }}
        with patch.object(expression_model, 'generate', return_value={'ok': True, 'vmd_bytes': b'ex'}):
            data = payload(await self.forward('get_motion_reference', {'text': '开心', 'source': 'expression'}))
        self.assertEqual(data['kind'], 'expression')
        self.assertEqual(data['lastFrame'], 36)
        self.assertIn('笑い', data['morphTracks'])

    async def test_reference_result_motion_shape(self):
        self.bridge.call.return_value = {'ok': True, 'data': {
            'kind': 'reference',
            'motion': {'version': 1, 'lastFrame': 30,
                       'keys': [{'frame': 0, 'weights': {'躯干': {'pitch_forward': 0.4}}}]},
            'landings': [], 'warnings': [],
        }}
        with patch.object(
            server, '_gen_local',
            AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm', 'name': '挥手'}),
        ):
            data = payload(await self.forward('get_motion_reference', {'text': '挥手'}))
        self.assertEqual(data['kind'], 'reference')
        self.assertIn('referenceId', data)

    async def test_reference_result_rejects_missing_last_frame(self):
        self.bridge.call.return_value = {'ok': True, 'data': {
            'kind': 'reference', 'motion': {'version': 1}, 'landings': [], 'warnings': [],
        }}
        with patch.object(server, '_gen_local', AsyncMock(return_value={'ok': True, 'vmd_bytes': b'vm'})):
            result = await self.forward('get_motion_reference', {'text': '挥手'})
        self.assertTrue(result['is_error'])
        self.assertEqual(self.bridge.scope.motion_refs, {})

    async def test_reference_result_rejects_incomplete_expression(self):
        self.bridge.call.return_value = {'ok': True, 'data': {'kind': 'expression'}}
        with patch.object(expression_model, 'generate', return_value={'ok': True, 'vmd_bytes': b'ex'}):
            result = await self.forward('get_motion_reference', {'text': '开心', 'source': 'expression'})
        self.assertTrue(result['is_error'])

    # ------------------------------------------------------------ 保存回执

    async def test_generate_motion_receipt_confirms_save(self):
        ref_id = await self.grant_reference()
        self.bridge.call.return_value = {'ok': True, 'data': {
            'importReceipt': {'name': '笑', 'saved': True, 'frames': 36},
            '已加入动作片段库': True, 'name': '笑',
        }}
        data = payload(await self.forward('generate_motion', {
            'motion': {'version': 1},
            'referenceSegments': [{'action': '笑', 'referenceId': ref_id, 'from': 0, 'to': 30}],
        }))
        self.assertTrue(data['已加入动作片段库'])

    async def test_generate_motion_receipt_failure_reports_error(self):
        ref_id = await self.grant_reference()
        self.bridge.call.return_value = {'ok': True, 'data': {
            'importReceipt': {'name': '笑'}, '已加入动作片段库': False, 'note': '适配失败，未入库',
        }}
        result = await self.forward('generate_motion', {
            'motion': {'version': 1},
            'referenceSegments': [{'action': '笑', 'referenceId': ref_id, 'from': 0, 'to': 30}],
        })
        self.assertTrue(result['is_error'])


class MCPBoundary(unittest.IsolatedAsyncioTestCase):
    """MCP 面契约：不暴露视频兜底；内部 make_forward(bridge) 保留原视频路径。"""

    def setUp(self):
        self.bridge = AsyncMock()
        self.bridge.scope = MotionScope()
        self.bridge.call = AsyncMock(return_value={'ok': True, 'data': {}})
        self.mcp_forward = server.make_forward(self.bridge, mcp=True)
        self.internal_forward = server.make_forward(self.bridge)

    def test_specs_do_not_expose_video_fallback(self):
        schemas = {name: schema for name, _, schema in server.TOOL_SPECS}
        self.assertNotIn('generate_action_from_text', schemas)
        self.assertNotIn('video', schemas['generate_vmd'])
        self.assertIn('source', schemas['get_motion_reference'])

    async def test_mcp_rejects_generate_action_from_text(self):
        before = self.bridge.call.call_count
        result = await self.mcp_forward('generate_action_from_text', {'text': '向前走两步'})
        self.assertTrue(result['is_error'])
        self.assertEqual(self.bridge.call.call_count, before)

    async def test_mcp_rejects_video_param_on_generate_vmd(self):
        before = self.bridge.call.call_count
        with patch.object(server, '_video_action_bytes', AsyncMock()) as capture:
            result = await self.mcp_forward('generate_vmd', {'text': '向前走两步', 'video': True})
        self.assertTrue(result['is_error'])
        self.assertIn('video', result['content'][0]['text'])
        capture.assert_not_called()
        self.assertEqual(self.bridge.call.call_count, before)

    async def test_mcp_generate_vmd_without_video_uses_local_model(self):
        with patch.object(motion_model, 'generate',
                          return_value={'ok': True, 'vmd_bytes': b'vm', 'name': '笑',
                                        'frames': 30, 'bone_count': 1, 'morph_count': 0}) as gen, \
             patch.object(server, '_video_action_bytes', AsyncMock()) as capture:
            await self.mcp_forward('generate_vmd', {'text': '微笑'})
        self.assertTrue(gen.called)
        capture.assert_not_called()

    async def test_mcp_reference_source_rejects_video(self):
        before = self.bridge.call.call_count
        with patch.object(server, '_video_action_bytes', AsyncMock()) as capture:
            result = await self.mcp_forward('get_motion_reference', {'text': '挥手', 'source': 'video'})
        self.assertTrue(result['is_error'])
        self.assertIn('local', result['content'][0]['text'])
        capture.assert_not_called()
        self.assertEqual(self.bridge.call.call_count, before)

    async def test_mcp_small_model_miss_reports_plain_failure(self):
        # MCP 面：小模型做不了只报「无法生成」，不给视频指引、不触发视频管线。
        with patch.object(settings, 'media_enabled', True), \
             patch.object(motion_model, 'generate',
                          return_value={'ok': False, 'operation': 'unsupported', 'reason': '做不了'}), \
             patch.object(server, '_video_action_bytes', AsyncMock()) as capture:
            result = await self.mcp_forward('generate_action', {'text': '前空翻三圈', 'name': '翻', 'duration': 3})
        self.assertTrue(result['is_error'])
        text = result['content'][0]['text']
        self.assertIn('无法生成', text)
        self.assertNotIn('needs_video', text)
        self.assertNotIn('generate_action_from_text', text)
        capture.assert_not_called()
        self.assertEqual(self.bridge.call.call_count, 0)

    async def test_mcp_generate_vmd_miss_has_no_video_guidance(self):
        with patch.object(settings, 'media_enabled', True), \
             patch.object(motion_model, 'generate',
                          return_value={'ok': False, 'operation': 'unsupported', 'reason': '做不了'}), \
             patch.object(server, '_video_action_bytes', AsyncMock()) as capture:
            result = await self.mcp_forward('generate_vmd', {'text': '前空翻三圈', 'expression': '惊'})
        self.assertTrue(result['is_error'])
        text = result['content'][0]['text']
        self.assertIn('无法生成', text)
        self.assertNotIn('needs_video', text)
        self.assertNotIn('video', text)
        capture.assert_not_called()

    async def test_internal_forward_keeps_needs_video_receipt(self):
        # 内部兼容：同样的小模型失败在 make_forward(bridge) 下保留 needs_video 回执与视频参数。
        with patch.object(settings, 'media_enabled', True), \
             patch.object(motion_model, 'generate',
                          return_value={'ok': False, 'operation': 'unsupported', 'reason': '做不了'}), \
             patch.object(server, '_video_action_bytes', AsyncMock()) as capture:
            result = await self.internal_forward('generate_vmd', {'text': '前空翻三圈', 'name': '翻'})
        data = payload(result)
        self.assertEqual(data['status'], 'needs_video')
        self.assertEqual(data['next_tool'], 'generate_vmd')
        self.assertTrue(data['args']['video'])
        capture.assert_not_called()

        result = await self.internal_forward('generate_action', {'text': '前空翻三圈', 'name': '翻', 'duration': 3})
        data = payload(result)
        self.assertEqual(data['status'], 'needs_video')
        self.assertEqual(data['next_tool'], 'generate_action_from_text')
        self.assertNotIn('video', data['args'])


if __name__ == '__main__':
    unittest.main()