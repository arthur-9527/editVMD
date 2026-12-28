"""AI 生成动作入库的适配元数据：形状、来源、ordinaryMarch、每轮上下文、截断保护。

全部离线：模型与浏览器边界用 mock，不请求任何外部服务。
"""
import json
import struct
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.ai import adaptation, dimensions
from app.ai.motion_scope import MotionScope
from app.ai.prompts import build_static_prefix
from app.ai.tools import expression_model, motion_model, server
from app.ai.tools import capture_jobs as jobs
from app.config import settings


def action():
    header = struct.pack('<30s20sI', b'Vocaloid Motion Data 0002', b'Model', 1)
    bone = struct.pack('<15sI7f64s', b'center', 30, 0, 1, 0, 0, 0, 0, 1, bytes(64))
    tail = struct.pack('<IIIII?I20s?', 0, 0, 0, 1, 10, True, 1, b'IK', False)
    return header + bone + struct.pack('<I', 0) + tail


def payload(result):
    if result.get('is_error'):
        raise AssertionError(result['content'])
    return json.loads(result['content'][0]['text'])


def import_args(bridge):
    """取桥上调 import_vmd_bytes 的参数（tool, args）。"""
    call = bridge.call.await_args
    return call.args[0], call.args[1]


class OrdinaryMarch(unittest.TestCase):
    def test_chinese_march(self):
        for text in ('原地踏步', '原地踏步走', '原地缓慢踏步', '在原地踏步两次'):
            self.assertTrue(adaptation.is_ordinary_march(text), text)

    def test_english_march(self):
        for text in ('march in place', 'Marching in place', 'step in place',
                     'stepping in place', 'in place marching'):
            self.assertTrue(adaptation.is_ordinary_march(text), text)

    def test_exclusions_chinese(self):
        for text in ('高抬腿踏步', '原地踏步后踢腿', '原地踏步然后跳跃', '踢腿'):
            self.assertFalse(adaptation.is_ordinary_march(text), text)

    def test_exclusions_english(self):
        for text in ('march in place with high knee', 'marching in place, kick',
                     'step in place then jump'):
            self.assertFalse(adaptation.is_ordinary_march(text), text)

    def test_non_march(self):
        for text in ('挥手', '向前走两步', '举起右手', '', None, '走路'):
            self.assertFalse(adaptation.is_ordinary_march(text), repr(text))

    def test_mixed_texts_any_match(self):
        self.assertTrue(adaptation.is_ordinary_march('', '原地踏步'))
        self.assertTrue(adaptation.is_ordinary_march('march in place', '挥手'))


class BuildPayload(unittest.TestCase):
    def test_full_shape(self):
        data = adaptation.build('youla', 'a1', {'センター': 'center'},
                                {'legLength': 10.0}, {'legLength': 9.5}, True)
        self.assertEqual(set(data), {'source', 'assetId', 'boneMap', 'target', 'reference', 'ordinaryMarch'})
        self.assertEqual(data['source'], 'youla')
        self.assertEqual(data['assetId'], 'a1')
        self.assertEqual(data['boneMap'], {'センター': 'center'})
        self.assertEqual(data['target'], {'legLength': 10.0})
        self.assertEqual(data['reference'], {'legLength': 9.5})
        self.assertTrue(data['ordinaryMarch'])

    def test_defaults_fail_open(self):
        data = adaptation.build('nonsense', None, None, None, None, None)
        self.assertEqual(data['source'], 'unknown')
        self.assertIsNone(data['assetId'])
        self.assertEqual(data['boneMap'], {})
        self.assertIsNone(data['target'])
        self.assertEqual(data['reference'], {})
        self.assertFalse(data['ordinaryMarch'])

    def test_empty_target_is_none(self):
        data = adaptation.build('target', 'a1', {}, {}, {}, False)
        self.assertIsNone(data['target'])


class FromBridge(unittest.TestCase):
    def test_reads_round_context(self):
        bridge = SimpleNamespace(round_context={
            'assetId': 'a1', 'boneMap': {'センター': 'center'}, 'target': {'legLength': 10.0},
        })
        data = adaptation.from_bridge(bridge, 'youla', '原地踏步')
        self.assertEqual(data['source'], 'youla')
        self.assertEqual(data['assetId'], 'a1')
        self.assertEqual(data['boneMap'], {'センター': 'center'})
        self.assertEqual(data['target'], {'legLength': 10.0})
        self.assertEqual(data['reference'], dimensions.YOULA)
        self.assertTrue(data['ordinaryMarch'])

    def test_missing_context_fail_open(self):
        bridge = SimpleNamespace()  # 无 round_context（老桥/手工构造）
        data = adaptation.from_bridge(bridge, 'target')
        self.assertEqual(data['source'], 'target')
        self.assertIsNone(data['assetId'])
        self.assertEqual(data['boneMap'], {})
        self.assertIsNone(data['target'])
        self.assertEqual(data['reference'], dimensions.YOULA)
        self.assertFalse(data['ordinaryMarch'])


class RoundContext(unittest.TestCase):
    def test_model_entry_canonicalizes(self):
        context = json.dumps([{'kind': 'model', 'assetId': 'a1',
                               'boneMap': {'センター': 'center', '左足': 'l_thigh', '未知骨': 'x'}}])
        with patch.object(dimensions, 'values_for_model', return_value={'legLength': 10.0}):
            ctx = dimensions.round_context_sync(context)
        self.assertEqual(ctx['assetId'], 'a1')
        self.assertEqual(ctx['target'], {'legLength': 10.0})
        # 只保留 9 个尺寸键；非字符串/缺失 → None；未知骨剔除。
        self.assertEqual(set(ctx['boneMap']), set(dimensions._DIM_KEYS))
        self.assertEqual(ctx['boneMap']['センター'], 'center')
        self.assertEqual(ctx['boneMap']['左足'], 'l_thigh')
        self.assertIsNone(ctx['boneMap']['右足'])
        self.assertNotIn('未知骨', ctx['boneMap'])

    def test_explicit_empty_model_does_not_fallback(self):
        context = json.dumps([{'kind': 'model', 'assetId': None}])
        with patch.object(dimensions, 'resolve_current_model',
                          side_effect=AssertionError('不应回落工作区')):
            ctx = dimensions.round_context_sync(context)
        self.assertIsNone(ctx['assetId'])
        self.assertEqual(ctx['boneMap'], {})
        self.assertIsNone(ctx['target'])

    def test_old_client_falls_back_to_workspace(self):
        with patch.object(dimensions, 'resolve_current_model', return_value=('a1', None)), \
             patch.object(dimensions, 'values_for_model', return_value={'centerHeight': 9.0}):
            ctx = dimensions.round_context_sync('[]')
        self.assertEqual(ctx['assetId'], 'a1')
        self.assertEqual(ctx['boneMap'], {})  # 无映射 → 标准模型空映射
        self.assertEqual(ctx['target'], {'centerHeight': 9.0})

    def test_no_values_target_none(self):
        context = json.dumps([{'kind': 'model', 'assetId': 'a1'}])
        with patch.object(dimensions, 'values_for_model', return_value=None):
            ctx = dimensions.round_context_sync(context)
        self.assertEqual(ctx['assetId'], 'a1')
        self.assertIsNone(ctx['target'])


class ImportAdaptation(unittest.IsolatedAsyncioTestCase):
    """四个入库路径的 adaptation 透传；表情与手工导入不带。"""

    def setUp(self):
        self.bridge = AsyncMock()
        self.bridge.call.return_value = {'ok': True, 'data': {
            'saved': True, 'name': '踏步', 'target': {'kind': 'clip', 'id': 'new', 'version': 'v'},
            'adaptationReport': {'applied': True},
        }}
        self.bridge.round_context = {
            'assetId': 'a1',
            'boneMap': {'センター': 'center'},
            'target': {'centerHeight': 9.0, 'legLength': 10.0, 'footIkWidth': 1.0},
        }
        self.forward = server.make_forward(self.bridge)
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(settings, 'media_enabled', True))
        self.stack.enter_context(patch.object(expression_model, 'available', return_value=False))
        self.generate = self.stack.enter_context(patch.object(motion_model, 'generate', autospec=True))
        self.video = self.stack.enter_context(patch.object(server, '_video_action_bytes'))

    async def test_local_generate_carries_youla_adaptation(self):
        self.generate.return_value = {'ok': True, 'name': '踏步', 'text': '原地踏步',
                                      'vmd_bytes': action(), 'frames': 30, 'bone_count': 1, 'morph_count': 0}
        result = payload(await self.forward('generate_action', {'text': '原地踏步'}))
        tool, args = import_args(self.bridge)
        self.assertEqual(tool, 'import_vmd_bytes')
        data = args['adaptation']
        self.assertEqual(data['source'], 'youla')
        self.assertEqual(data['assetId'], 'a1')
        self.assertEqual(data['boneMap'], {'センター': 'center'})
        self.assertEqual(data['target'], self.bridge.round_context['target'])
        self.assertEqual(data['reference'], dimensions.YOULA)
        self.assertTrue(data['ordinaryMarch'])
        self.assertTrue(result['已加入动作片段库'])
        self.assertEqual(result['importReceipt']['adaptationReport'], {'applied': True})

    async def test_local_non_march_not_ordinary(self):
        self.generate.return_value = {'ok': True, 'name': '挥手', 'text': '右手轻轻挥手',
                                      'vmd_bytes': action(), 'frames': 30, 'bone_count': 1, 'morph_count': 0}
        await self.forward('generate_action', {'text': '右手轻轻挥手'})
        _, args = import_args(self.bridge)
        self.assertFalse(args['adaptation']['ordinaryMarch'])
        self.assertEqual(args['adaptation']['source'], 'youla')

    async def test_video_path_carries_target_adaptation(self):
        self.video.return_value = {'name': '踏步', 'vmd_bytes': action(), 'frames': 30,
                                   'bone_count': 1, 'morph_count': 0, 'video_asset_id': 'v1'}
        await self.forward('generate_action_from_text', {'text': '原地踏步'})
        _, args = import_args(self.bridge)
        self.assertEqual(args['adaptation']['source'], 'target')
        self.assertTrue(args['adaptation']['ordinaryMarch'])
        self.assertEqual(args['video_asset_id'], 'v1')

    async def test_video_ref_edit_carries_target_adaptation(self):
        async def fake_to_thread(fn, *args, **kwargs):
            # 跳过真实管线/DB：直接给视频结果。
            return {'name': '踏步改', 'vmd_bytes': action(), 'frames': 30, 'bone_count': 1,
                    'morph_count': 0, 'video_asset_id': 'v2', 'parent_video_id': None}

        with patch.object(server.asyncio, 'to_thread', fake_to_thread):
            await self.forward('generate_action_from_video',
                               {'reference': 'v2', 'text': '原地踏步加快'})
        _, args = import_args(self.bridge)
        self.assertEqual(args['adaptation']['source'], 'target')
        self.assertTrue(args['adaptation']['ordinaryMarch'])

    async def test_generate_vmd_local_source(self):
        self.generate.return_value = {'ok': True, 'name': '踏步', 'text': '原地踏步',
                                      'vmd_bytes': action(), 'frames': 30, 'bone_count': 1, 'morph_count': 0}
        await self.forward('generate_vmd', {'text': '原地踏步'})
        _, args = import_args(self.bridge)
        self.assertEqual(args['adaptation']['source'], 'youla')
        self.assertTrue(args['adaptation']['ordinaryMarch'])

    async def test_generate_vmd_video_source(self):
        self.video.return_value = {'name': '踏步', 'vmd_bytes': action(), 'frames': 30,
                                   'bone_count': 1, 'morph_count': 0, 'video_asset_id': 'v3'}
        await self.forward('generate_vmd', {'text': '原地踏步', 'video': True})
        _, args = import_args(self.bridge)
        self.assertEqual(args['adaptation']['source'], 'target')

    async def test_emotion_import_has_no_adaptation(self):
        from app.ai.tools import expression_model as em
        with patch.object(em, 'generate', return_value={
                'ok': True, 'name': '微笑', 'vmd_bytes': action(), 'frames': 30, 'morph_count': 2}):
            result = payload(await self.forward('generate_emotion', {'text': '微笑'}))
        tool, args = import_args(self.bridge)
        self.assertEqual(tool, 'import_emotion_vmd_bytes')
        self.assertNotIn('adaptation', args)
        self.assertTrue(result['已加入动作片段库'])

    async def test_failed_import_never_claims_success(self):
        self.bridge.call.return_value = {'ok': False, 'error': '前端拒绝'}
        self.generate.return_value = {'ok': True, 'name': '踏步', 'text': '原地踏步',
                                      'vmd_bytes': action(), 'frames': 30, 'bone_count': 1, 'morph_count': 0}
        result = await self.forward('generate_action', {'text': '原地踏步'})
        self.assertTrue(result.get('is_error'))
        self.assertIn('未能自动加入动作片段库', result['content'][0]['text'])

    async def test_missing_target_never_claims_success(self):
        self.bridge.call.return_value = {'ok': True, 'data': {'saved': True, 'name': '踏步'}}
        self.generate.return_value = {'ok': True, 'name': '踏步', 'text': '原地踏步',
                                      'vmd_bytes': action(), 'frames': 30, 'bone_count': 1, 'morph_count': 0}
        result = await self.forward('generate_action', {'text': '原地踏步'})
        self.assertTrue(result.get('is_error'))


class TruncationProtection(unittest.TestCase):
    def test_receipt_and_note_survive_truncation(self):
        data = {
            'frames': 30, 'note': '备注保留', '已加入动作片段库': True,
            'filler': 'x' * 21000,
            'importReceipt': {'target': {'kind': 'clip', 'id': 'c', 'version': 'v'},
                              'name': '踏步', 'saved': True, 'frames': 30, 'morph_tracks': 0,
                              'adaptationReport': {'applied': True}},
        }
        result = server._to_content('generate_action', data)
        text = result['content'][0]['text']
        self.assertIn('adaptationReport', text)
        self.assertIn('备注保留', text)
        self.assertIn('warning', text)
        self.assertNotIn('filler', text)


class CaptureJobsAdaptation(unittest.IsolatedAsyncioTestCase):
    async def test_direct_capture_import_carries_target_adaptation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sandbox = patch.object(jobs, 'ai_session_root', side_effect=lambda sid: root / sid)
            sandbox.start()
            self.addCleanup(sandbox.stop)
            scope = MotionScope()
            ref = 'a' * 32
            scope.begin(json.dumps([{'kind': 'video', 'id': ref}]), '动捕')
            bridge = SimpleNamespace(scope=scope, session_id='session', round_context={
                'assetId': 'a1', 'boneMap': {}, 'target': {'legLength': 10.0},
            })
            ws = jobs.Workspace(bridge)
            importer = AsyncMock(return_value=(True, '', {'target': {'kind': 'clip', 'id': 'clip'}}))

            items = []
            path = ws.root / '1.mp4'
            path.write_bytes(b'video')
            item = ws.register(ref, path, dict(frames=30, width=128, height=72), 'original')
            items.append(dict(segment=1, start_frame=0, end_frame=30, **item))
            set_id = ws.publish(ref, 'prepared', items, 'original')['segment_set_id']

            with patch.object(jobs, '_capture', return_value=b'bytes'), \
                 patch.object(jobs.media, 'merge_segment_vmds', return_value=(b'merged', {'frames': 2})):
                job = await ws.dispatch('capture_video_segments', {'segment_set_id': set_id}, importer)
                done = await ws.dispatch('get_capture_job',
                                         dict(job_id=job['job_id'], wait=True), importer)
            self.assertEqual(done['status'], 'succeeded', done)
            importer.assert_awaited_once()
            extra = importer.await_args.kwargs['extra']
            data = extra['adaptation']
            self.assertEqual(data['source'], 'target')
            self.assertEqual(data['assetId'], 'a1')
            self.assertEqual(data['target'], {'legLength': 10.0})
            self.assertFalse(data['ordinaryMarch'])  # 无文本描述 → 不误报
            self.assertEqual(done['importReceipt'], {'target': {'kind': 'clip', 'id': 'clip'}})


class StaticPrompt(unittest.TestCase):
    def test_adaptation_rules_in_static_prefix(self):
        prefix = build_static_prefix()
        self.assertIn('adaptation', prefix)
        self.assertIn('10–15%', prefix)
        self.assertIn('支撑点', prefix)
        self.assertIn('高抬腿', prefix)
        self.assertIn('inspect_motion 读取实际数值', prefix)


if __name__ == '__main__':
    unittest.main()