"""Offline tool contracts. No requests to model or video services."""
import base64
import json
import unittest
from unittest.mock import AsyncMock, patch

from app import gen_client
from app.ai.prompts import build_static_prefix
from app.ai.tools import expression_model, server
from app.ai.tools.vision_probe import VisionProbe
from app.ai.tools.bridge import EDITOR_PREFIX
from app.media.prompt import build_i2v_prompt, build_refine_prompt


def payload(result):
    if result.get('is_error'):
        raise AssertionError(result['content'])
    return json.loads(result['content'][0]['text'])


class MotionTools(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.bridge = AsyncMock()
        self.forward = server.make_forward(self.bridge)

    async def test_editor_protocol_is_versioned(self):
        async def broadcast(event, data):
            self.assertEqual(event, 'tool:call')
            self.assertEqual(data['tool'], EDITOR_PREFIX + 'inspect_motion')
            self.bridge_call.resolve(data['request_id'], True, {'frames': [0]})
        bridge = server.ToolBridge(lambda: 'session', broadcast=broadcast, timeout=0.1)
        self.bridge_call = bridge
        self.assertEqual(await bridge.call('inspect_motion', {}), {'ok': True, 'data': {'frames': [0]}})
        self.assertEqual(EDITOR_PREFIX, 'editor_v2/')

    def test_registration_and_routing(self):
        schemas = {name: schema for name, _, schema in server.TOOL_SPECS}
        self.assertEqual(len(schemas), len(server.TOOL_SPECS))
        for name in ('preview_motion', 'export_vmd', 'save_vmd_to_storage', 'inspect_motion',
                     'capture_motion_sheet', 'spatial_proposal', 'schedule_motion'):
            self.assertIs(schemas[name]['target'], dict)
        prefix = build_static_prefix()
        self.assertEqual(prefix, build_static_prefix())
        for rule in ('只用只读工具', 'importReceipt.target', 'blink=false', 'preview_motion', 'vision_status'):
            self.assertIn(rule, prefix)

    def test_t14_t28_target_contract_and_export_routing(self):
        descriptions = {name: text for name, text, _ in server.TOOL_SPECS}
        contracts = {name: server._tool_schema(name, fields)
                     for name, _, fields in server.TOOL_SPECS}
        for name, kinds in {
            'inspect_motion': {'clip', 'placement', 'composition', 'draft'},
            'preview_motion': {'clip', 'placement', 'draft'},
            'export_vmd': {'clip', 'placement', 'composition'},
            'save_vmd_to_storage': {'clip', 'placement', 'composition'},
            'spatial_proposal': {'clip', 'placement'},
            'schedule_motion': {'clip', 'placement'},
            'compare_motion': {'clip', 'placement'},
        }.items():
            with self.subTest(tool=name):
                schema = contracts[name]
                self.assertIn('target', schema['required'])
                target = schema['properties']['target']
                self.assertEqual(set(target['properties']['kind']['enum']), kinds)
                self.assertEqual(set(target['properties']['modelVersion']['type']), {'string', 'null'})
                if name in ('preview_motion', 'export_vmd', 'save_vmd_to_storage'):
                    self.assertIn('version', target['required'])
        finish = contracts['finish_motion']
        self.assertEqual(set(finish['required']), {'requestId', 'draftVersion', 'action'})
        self.assertEqual(finish['properties']['draftVersion']['type'], 'string')
        self.assertIn('draft.version', descriptions['finish_motion'])
        self.assertIn('draftVersion', build_static_prefix())
        self.assertIn('export_vmd', descriptions['generate_vmd'])
        self.assertIn('preview_motion', descriptions['generate_emotion'])
        self.assertIn('导出现有动作或编排的最终 VMD', build_static_prefix())
        self.assertNotIn('或用户要「最终 VMD」', build_static_prefix())

    def test_t09_movement_and_timing(self):
        text = '向前一步并转头，随后鞠躬'
        prompt = build_i2v_prompt(text)
        self.assertIn(text, prompt)
        self.assertIn('固定机位', prompt)
        self.assertNotIn('双脚基本不动', prompt)
        change = build_refine_prompt('速度降低20%')
        self.assertIn('速度降低20%', change)
        self.assertNotIn('节奏不要改变', change)

    async def test_t05_t12_emotion_receipt_to_export(self):
        target = {'kind': 'clip', 'id': 'B', 'version': 'b1'}
        self.bridge.call.return_value = {'ok': True, 'data': {'target': target, 'clipId': 'B'}}
        result = dict(ok=True, vmd_bytes=b'vmd', frames=120, name='B', morph_count=2)
        with patch.object(expression_model, 'generate', return_value=result) as generate:
            data = payload(await self.forward('generate_emotion', {'text': '微笑', 'blink': False, 'seed': 0}))
        self.assertIs(generate.call_args.kwargs['blink'], False)
        self.assertEqual(generate.call_args.kwargs['seed'], 0)
        self.assertEqual(data['importReceipt']['target'], target)
        self.assertNotIn('data_base64', json.dumps(data))
        args = dict(target=data['importReceipt']['target'], mode='all', aliases={})
        self.bridge.call.return_value = {'ok': True, 'data': {'target': target, 'delivery': 'download_requested'}}
        receipt = payload(await self.forward('export_vmd', args))
        self.bridge.call.assert_awaited_with('export_vmd', args)
        self.assertEqual(receipt['target'], target)

    def test_t12_expression_http_parameters(self):
        with patch.object(gen_client, '_post', return_value={'ok': True}) as post, \
             patch.object(gen_client, '_fetch_output', return_value=b'vmd'):
            gen_client.generate_expression_vmd('闭眼', blink=False, seed=0, frames=90)
        path, args = post.call_args.args
        self.assertEqual(path, '/api/expression_vmd')
        self.assertEqual((args['text'], args['frames'], args['seed']), ('闭眼', 90, 0))
        self.assertIs(args['blink'], False)

    async def test_video_import_keeps_ids_without_workspace_path(self):
        target = {'id': 'B', 'kind': 'clip', 'version': 'v1'}
        self.bridge.call.return_value = {'ok': True, 'data': {'target': target, 'clipId': 'B'}}
        result = dict(name='edited', frames=90, bone_count=5, morph_count=0, actions=[],
                      video_asset_id='child', parent_video_id='parent', video_path='ai_videos/child.mp4',
                      vmd_bytes=b'vmd')
        response = await server._finish_local(result, self.bridge, tool='generate_action', source='video')
        self.assertEqual(payload(response)['importReceipt']['target'], target)
        name, args = self.bridge.call.await_args.args
        self.assertEqual(name, 'import_vmd_bytes')
        self.assertEqual(args['video_asset_id'], 'child')
        self.assertEqual(args['parent_video_id'], 'parent')
        self.assertNotIn('video_path', args)
        self.assertEqual(server._video_metadata({'parent_video_id': 'unrelated'}), {})

    async def test_failed_import_has_no_fallback_target(self):
        self.bridge.call.return_value = {'ok': False, 'error': '导入失败'}
        ok, message, extra = await server._import_vmd_bytes(self.bridge, 'B', b'vmd')
        self.assertFalse(ok)
        self.assertIn('导入失败', message)
        self.assertNotIn('target', extra)

    async def test_long_result_roundtrip_and_session_isolation(self):
        data = {'poses': ['上半身「右」\\"\n' * 4000]}
        self.bridge.call.return_value = {'ok': True, 'data': data}
        page = payload(await self.forward('inspect_motion', {}))
        cursor = {'cursor': page['cursor']}
        other = server.make_forward(self.bridge)
        self.assertTrue((await other('motion_page', cursor))['is_error'])
        text = page['jsonPart']
        while page['cursor']:
            page = payload(await self.forward('motion_page', {'cursor': page['cursor']}))
            text += page['jsonPart']
        self.assertEqual(json.loads(text), data)
        self.assertTrue((await self.forward('motion_page', cursor))['is_error'])

    async def test_t13_text_only(self):
        with patch('app.ai.tools.vision_probe.make_sheet', side_effect=ImportError):
            self.assertTrue((await self.forward('vision_probe', {}))['is_error'])
        for name in server._IMAGE_TOOLS:
            self.assertTrue((await self.forward(name, {}))['is_error'])
        self.bridge.call.assert_not_awaited()
        self.bridge.call.return_value = {'ok': True, 'data': {'frames': [0, 15]}}
        self.assertEqual(payload(await self.forward('inspect_motion', {}))['frames'], [0, 15])

    def test_t31_probe_scoring_and_replay(self):
        probe = VisionProbe()
        data = probe.start()
        self.assertTrue(base64.b64decode(data['image_base64']).startswith(b'\x89PNG'))
        token = probe.challenge
        answers = [dict(side=side, direction=direction, columns=[1, 4]) for side, direction in probe.cases]
        result = probe.answer(token, answers)
        self.assertTrue(result['sheet'])
        self.assertFalse(result['video'])
        self.assertEqual(result['evaluatedPose'], 'unverified')
        with self.assertRaises(ValueError):
            probe.answer(token, answers)
        probe.start()
        self.assertFalse(probe.answer(probe.challenge, [])['sheet'])
        probe.start()
        wrong = [dict(side=s, direction=d, columns=[2, 3]) for s, d in probe.cases]
        self.assertFalse(probe.answer(probe.challenge, wrong)['sheet'])
