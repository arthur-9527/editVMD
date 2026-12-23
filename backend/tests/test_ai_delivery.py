"""Offline VMD delivery tests. Only the model and browser boundaries are mocked."""
import base64
import json
import struct
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import AsyncMock, patch

from app.config import settings
from app.ai.motion_scope import MotionScope, public_reply
from app.ai.tools import expression_model, motion_model, server
from app.media.face_capture import append_expressions
from app.media.pipeline import _finish_capture
from app.vmd_meta import parse_vmd_meta


def action(mouth=False):
    header = struct.pack('<30s20sI', b'Vocaloid Motion Data 0002', b'Model', 1)
    bone = struct.pack('<15sI7f64s', b'center', 30, 0, 1, 0, 0, 0, 0, 1, bytes(64))
    morph = struct.pack('<15sIf', 'い'.encode('cp932'), 12, .6) if mouth else b''
    # Camera, light, shadow, visibility/IK with one key.
    tail = struct.pack('<IIIII?I20s?', 0, 0, 0, 1, 10, True, 1, b'IK', False)
    return header + bone + struct.pack('<I', int(mouth)) + morph + tail


class ActionRouting(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.bridge = AsyncMock()
        self.bridge.call.return_value = {'ok': True, 'data': {
            'saved': True, 'name': '招手', 'target': {'kind': 'clip', 'id': 'new', 'version': 'v'},
        }}
        self.forward = server.make_forward(self.bridge)
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(settings, 'media_enabled', True))
        self.generate = self.stack.enter_context(patch.object(motion_model, 'generate', autospec=True))
        self.capture = self.stack.enter_context(patch.object(server, '_video_action_bytes', return_value={
            'name': '招手', 'vmd_bytes': action(), 'frames': 30, 'bone_count': 1, 'morph_count': 0,
        }))

    async def test_short_command_goes_only_to_motion_model(self):
        self.generate.return_value = {'ok': True, 'name': '招手', 'vmd_bytes': action(),
                                      'frames': 30, 'bone_count': 1, 'morph_count': 0}
        result = await self.forward('generate_action', {'text': '左手慢慢挥手两下', 'duration': 4})
        self.assertFalse(result.get('is_error'), result)
        self.generate.assert_called_once_with('左手慢慢挥手两下', name=None, duration=4.0)
        self.assertEqual(json.loads(result['content'][0]['text'])['来源'], '本地模型')
        self.capture.assert_not_awaited()
        self.bridge.call.assert_awaited_once()

    async def test_empty_motion_requests_new_text_without_importing(self):
        empty_vmd = action()[:50] + bytes(24)
        for response in (None, {}, {'ok': False, 'operation': 'no_output', 'actions': []},
                         {'ok': False, 'operation': 'command'}, {'ok': False, 'operation': 'unsupported'},
                         {'ok': True, 'vmd_bytes': b'', 'bone_count': 1},
                         {'ok': True, 'vmd_bytes': empty_vmd, 'bone_count': 0}):
            with self.subTest(response=response):
                self.generate.return_value = response
                result = await self.forward('generate_action', {'text': '招手', 'duration': 5})
                step = json.loads(result['content'][0]['text'])
                self.assertEqual(step['status'], 'needs_video')
                self.assertEqual(step['next_tool'], 'generate_action_from_text')
                self.assertEqual(step['args'], {'duration': 5})
                self.assertNotIn('importReceipt', step)
        self.capture.assert_not_awaited()
        self.bridge.call.assert_not_awaited()

    async def test_direct_video_skips_motion_model(self):
        args = {'text': '向前走两步，双脚站稳后转身，抬起右手挥手'}
        result = await self.forward('generate_action_from_text', args)
        self.assertFalse(result.get('is_error'), result)
        self.generate.assert_not_called()
        self.capture.assert_awaited_once_with(args, self.bridge)
        self.bridge.call.assert_awaited_once()

    async def test_combined_handoff_preserves_expression_and_imports_once(self):
        self.generate.return_value = {'ok': False, 'operation': 'command'}
        options = {'expression': '微笑', 'blink': False, 'seed': 0, 'duration': 4, 'name': '招手'}
        with patch.object(expression_model, 'available', return_value=True), \
             patch.object(expression_model, 'render_records', return_value={'ok': True, 'records': [('笑い', 12, .5)]}) as render:
            result = await self.forward('generate_vmd', {'text': '右手轻轻挥手', **options})
            step = json.loads(result['content'][0]['text'])
            self.assertEqual(step['status'], 'needs_video')
            self.assertEqual(step['next_tool'], 'generate_vmd')
            self.assertEqual(step['args'], {**options, 'video': True})
            self.capture.assert_not_awaited()
            render.assert_not_called()
            self.bridge.call.assert_not_awaited()
            description = '双脚留在原位，抬起右手到肩膀高度，手掌向前轻轻左右摆动'
            result = await self.forward(step['next_tool'], {**step['args'], 'text': description})
        self.assertFalse(result.get('is_error'), result)
        self.generate.assert_called_once_with('右手轻轻挥手', name='招手', duration=4.0)
        self.capture.assert_awaited_once_with({'text': description, 'name': '招手', 'duration': 4}, self.bridge)
        render.assert_called_once_with('微笑', 30, blink=False, seed=0)
        self.bridge.call.assert_awaited_once()
        data = base64.b64decode(self.bridge.call.await_args.args[1]['data_base64'])
        self.assertEqual(parse_vmd_meta(data)['morph_count'], 1)

    async def test_no_video_for_empty_input_chat_release_or_disabled_media(self):
        for text, operation, enabled in [('', 'unsupported', True), ('你好', 'chat', True),
                                         ('停下', 'release', True), ('招手', 'unsupported', False),
                                         ('点头', 'invalid_parameter', True)]:
            with self.subTest(text=text), patch.object(settings, 'media_enabled', enabled):
                self.generate.return_value = {'ok': False, 'operation': operation, 'actions': []}
                result = await self.forward('generate_action', {'text': text})
                self.assertTrue(result.get('is_error'), result)
                self.assertNotIn('needs_video', str(result))
        self.capture.assert_not_awaited()
        self.bridge.call.assert_not_awaited()


class Delivery(unittest.IsolatedAsyncioTestCase):
    async def test_generate_without_refining(self):
        for video in (False, True):
            with self.subTest(video=video):
                bridge = AsyncMock()
                target = {'kind': 'clip', 'id': 'new', 'version': 'v'}
                bridge.call.return_value = {'ok': True, 'data': {'saved': True, 'target': target, 'name': '招手'}}
                body = {'ok': True, 'vmd_bytes': action(), 'frames': 30}
                with patch.object(server, '_resolve_action', return_value=body) as text_route, \
                     patch.object(server, '_video_action_bytes', return_value=body) as capture, \
                     patch.object(expression_model, 'available', return_value=True), \
                     patch.object(expression_model, 'render_records', return_value={'ok': True, 'records': [('笑い', 12, .5)]}):
                    result = await server.make_forward(bridge)('generate_vmd', {
                        'text': '招手', 'expression': '微笑', 'video': video,
                    })
                self.assertFalse(result.get('is_error'), result)
                self.assertEqual((text_route.await_count, capture.await_count), (int(not video), int(video)))
                bridge.call.assert_awaited_once()
                name, args = bridge.call.await_args.args
                self.assertEqual(name, 'import_vmd_bytes')
                meta = parse_vmd_meta(base64.b64decode(args['data_base64']))
                self.assertEqual((meta['bone_count'], meta['morph_count']), (1, 1))

    def test_capture_preserves_bones_mouth_and_ik(self):
        data = action(mouth=True)
        samples = {0: (0, 0, 0), 10: (1, .8, .3), 30: (0, 0, 0)}
        supported = {'まばたき', 'あ'}
        result = append_expressions(data, supported, samples)
        offset = 54 + 111
        self.assertEqual(result[:offset], data[:offset])
        self.assertEqual(parse_vmd_meta(result)['morph_count'], 4)
        self.assertEqual(result[offset+4:offset+27], data[offset+4:offset+27])
        self.assertEqual(result[offset+96:], data[offset+27:])
        self.assertEqual(struct.unpack_from('<15sIf', result, offset+50)[1:], (10, 1.0))
        self.assertEqual(append_expressions(result, supported, samples), result)
        self.assertEqual(append_expressions(data, set(), samples), data)
        self.assertEqual(append_expressions(data, supported, {}), data)

    def test_only_upload_analyzes_face(self):
        data = action()
        with patch('app.media.face_capture.add_video_expressions', return_value=b'with-face') as analyze:
            paths = Path('example.mp4'), Path('model.pmx')
            self.assertEqual(_finish_capture(data, *paths, 'chat'), data)
            analyze.assert_not_called()
            self.assertEqual(_finish_capture(data, *paths, None), b'with-face')
            analyze.assert_called_once_with(data, *paths)

    def test_reference_and_continuation(self):
        scope = MotionScope()
        target = {'kind': 'clip', 'id': 'selected', 'version': '1'}
        scope.begin('', '修改招手')
        with self.assertRaises(ValueError):
            scope.authorize('inspect_motion', {'target': target})
        scope.begin(json.dumps([target]), '收一点')
        scope.begin('', '第二次')
        scope.authorize('inspect_motion', {'target': target})
        scope.record('inspect_motion', {'ok': True, 'data': {'target': target}})
        scope.authorize('preview_motion', {'target': target})
        saved = dict(target, id='copy')
        scope.record('preview_motion', {'ok': True, 'data': {'target': saved, 'saved': True}})
        scope.begin('', '再慢点')
        scope.authorize('inspect_motion', {'target': saved})
        with self.assertRaises(ValueError):
            scope.authorize('inspect_motion', {'target': target})
        with self.assertRaises(ValueError):
            scope.authorize('export_vmd', {'target': saved})

    def test_unversioned_mention_can_be_inspected_and_returns_authoritative_target(self):
        for kind in ('clip', 'placement'):
            with self.subTest(kind=kind):
                scope = MotionScope()
                ref = {'kind': kind, 'id': f'library-{kind}', 'from': 0, 'to': 120}
                scope.begin(json.dumps([ref]), '开始的时候帮我将手指全部张开')

                # First inspection succeeds without version, and any model-invented version is stripped.
                inspect_args = {'target': {**ref, 'version': ref['id'], 'modelVersion': 'stale'}}
                scope.authorize('inspect_motion', inspect_args)
                self.assertNotIn('version', inspect_args['target'])
                self.assertNotIn('modelVersion', inspect_args['target'])

                receipt = {**ref, 'version': 'live-clip-version', 'modelVersion': None}
                scope.record('inspect_motion', {'ok': True, 'data': {'target': receipt, 'samples': []}})

                # Write tools still require the exact version returned by inspect_motion.
                scope.authorize('preview_motion', {'target': dict(receipt)})
                with self.assertRaisesRegex(ValueError, '请先读取引用动作的版本'):
                    scope.authorize('preview_motion', {'target': {**receipt, 'version': 'stale'}})
                with self.assertRaisesRegex(ValueError, '请先读取引用动作的版本'):
                    scope.authorize('preview_motion', {'target': dict(ref)})

    def test_public_reply(self):
        reply = '已保存 01_精简_招手.vmd\n<details>\n当前候选版本\nrequestId abc\n</details>\ndraftVersion 123\npreview.webm'
        self.assertEqual(public_reply(reply), '已保存 01_精简_招手.vmd')

    def test_public_reply_choices(self):
        question = '调整哪次挥手？'
        data = {'choices': [' 第一次 ', '第二次', '两次都调整'], 'requestId': 'private'}
        reply = f'```json\n{{"internal": true}}\n```\n{question}\n## options\n```json\n{json.dumps(data)}\n```'
        content = public_reply(reply)
        body, block = content.split('\n\n## options\n```json\n')
        self.assertEqual(body, question)
        self.assertEqual(json.loads(block.removesuffix('\n```')), {'choices': ['第一次', '第二次', '两次都调整']})
        self.assertEqual(public_reply(content), content)
        self.assertEqual(public_reply(reply, allow_options=False), question)
        self.assertEqual(public_reply(f'{question}\n<details>{reply}</details>'), question)

    def test_invalid_choices_leave_only_the_question(self):
        for choices in ([], ['左手'], ['左手', ' 左手 '], ['左手', ' '], list('123456'),
                        ['左手', 2], ['左手', '右手\n另一行'], ['左手', 'requestId 123'],
                        ['左手', 'https://example.org'], ['左手', 'preview.mp4']):
            with self.subTest(choices=choices):
                block = json.dumps({'choices': choices})
                self.assertEqual(public_reply(f'哪只手？\n## options\n```json\n{block}\n```'), '哪只手？')
        for malformed in ('```json\n{', '```json\nnull\n```', '```json\n{bad}\n```'):
            self.assertEqual(public_reply('哪只手？\n## options\n' + malformed), '哪只手？')
