"""Offline tool contracts. No requests to model or video services."""
import json
import unittest
from unittest.mock import AsyncMock, patch

from app import gen_client
from app.ai.prompts import build_static_prefix
from app.ai.tools import expression_model, server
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
        target = {'kind': 'clip', 'id': 'B'}
        args = {'target': target}
        self.assertFalse((await bridge.call('inspect_motion', args))['ok'])
        bridge.scope.begin(json.dumps([target]), '查看动作')
        self.assertFalse((await bridge.call('inspect_motion', {}))['ok'])
        self.assertEqual(await bridge.call('inspect_motion', args), {'ok': True, 'data': {'frames': [0]}})
        self.assertEqual(EDITOR_PREFIX, 'editor_v2/')

    def test_registration_and_routing(self):
        schemas = {name: schema for name, _, schema in server.TOOL_SPECS}
        self.assertEqual(len(schemas), len(server.TOOL_SPECS))
        self.assertNotIn('save_vmd_to_storage', schemas)
        self.assertNotIn('finish_motion', schemas)
        for name in ('preview_motion', 'export_vmd', 'inspect_motion',
                     'capture_motion_sheet', 'spatial_proposal', 'schedule_motion'):
            self.assertIs(schemas[name]['target'], dict)
        prefix = build_static_prefix()
        self.assertEqual(prefix, build_static_prefix())
        for rule in ('只用只读工具', 'importReceipt.target', 'blink=false', 'preview_motion'):
            self.assertIn(rule, prefix)

    def test_t14_t28_target_contract_and_export_routing(self):
        descriptions = {name: text for name, text, _ in server.TOOL_SPECS}
        contracts = {name: server._tool_schema(name, fields)
                     for name, _, fields in server.TOOL_SPECS}
        for name in ('inspect_motion', 'preview_motion', 'export_vmd', 'spatial_proposal',
                     'schedule_motion', 'compare_motion'):
            with self.subTest(tool=name):
                schema = contracts[name]
                self.assertIn('target', schema['required'])
                target = schema['properties']['target']
                self.assertEqual(set(target['properties']['kind']['enum']), {'clip', 'placement'})
                self.assertEqual(set(target['properties']['modelVersion']['type']), {'string', 'null'})
                if name in ('preview_motion', 'export_vmd'):
                    self.assertIn('version', target['required'])
        self.assertNotIn('finish_motion', build_static_prefix())
        self.assertIn('export_vmd', descriptions['generate_vmd'])
        self.assertIn('preview_motion', descriptions['generate_emotion'])
        self.assertIn('导出现有动作必须有用户明确下载要求，用 export_vmd', build_static_prefix())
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

    async def test_t13_image_tools_without_blind_gate(self):
        # 盲测已移除：vision_status / vision_probe / vision_answer 不再注册。
        for name in ('vision_status', 'vision_probe', 'vision_answer'):
            self.assertTrue((await self.forward(name, {}))['is_error'])
        # 图片工具不再检查识图能力，直接转发前端。
        self.bridge.call.return_value = {'ok': True, 'data': {'frames': [0, 15]}}
        data = payload(await self.forward('capture_pose_image',
                                          {'target': {'kind': 'clip', 'id': 'B'}, 'frame': 0}))
        self.assertEqual(data['frames'], [0, 15])
        # view_image reference 可选：无有效视频引用 → 复读会话姿态图，无需重新 @。
        import tempfile
        from pathlib import Path
        from types import SimpleNamespace
        from app.ai.motion_scope import MotionScope
        from app.config import settings
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(settings, 'ai_workdir', Path(tmp)):
                bridge = SimpleNamespace(scope=MotionScope(), session_id='session', call=AsyncMock())
                forward = server.make_forward(bridge)
                # 姿态图目录之外的绝对路径一律拒绝（防穿越），不要求重新 @。
                missing = await forward('view_image', {'reference': 'a' * 32, 'path': '/tmp/none.jpg'})
                self.assertTrue(missing['is_error'])
                self.assertIn('仅可查看本会话姿态图目录内的 PNG/JPEG 文件', missing['content'][0]['text'])
                # 目录内相对路径：落盘后复读，重新登记看图凭证，question 原样透传。
                folder = Path(tmp) / 'session' / 'tmp' / 'pose_images'
                folder.mkdir(parents=True)
                (folder / 'pose.png').write_bytes(b'\x89PNG\r\n\x1a\n' + b'\x00' * 16)
                got = payload(await forward('view_image', {'path': 'pose.png', 'question': '看手'}))
                self.assertEqual(got['question'], '看手')
                self.assertIsInstance(got.get('image_ticket'), str)
                self.assertTrue(got['path'].endswith('pose.png'))

    async def test_pose_angle_maps_view_and_forwards_receipt(self):
        # 六个角度全部映射色彩视口（前端实现固定视角：front 正视/side 转90°/top 顶视）；回执 angle 按原角度透传。
        import base64
        import tempfile
        from pathlib import Path
        from types import SimpleNamespace
        from app.ai.motion_scope import MotionScope
        from app.config import settings
        png = base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'\x00' * 16).decode()
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(settings, 'ai_workdir', Path(tmp)):
                bridge = SimpleNamespace(scope=MotionScope(), session_id='pose', call=AsyncMock())
                forward = server.make_forward(bridge)
                bridge.call.return_value = {'ok': True, 'data': {'image_base64': png}}
                for angle in ('current', 'front', 'side', 'top', 'angle45', 'quad'):
                    data = payload(await forward('capture_pose_image',
                                                 {'target': {'kind': 'clip', 'id': 'B'}, 'angle': angle}))
                    name, args = bridge.call.await_args.args
                    self.assertEqual(name, 'capture_pose_image')
                    self.assertEqual(args['view'], 'color')
                    self.assertEqual(data['angle'], angle)
                # 非法角度拒绝；旧 view 原样透传，不做映射（front/side/top 仍走骨架投影）。
                self.assertTrue((await forward('capture_pose_image', {'angle': 'diagonal'}))['is_error'])
                data = payload(await forward('capture_pose_image', {'view': 'color'}))
                self.assertEqual(bridge.call.await_args.args[1]['view'], 'color')
                self.assertNotIn('angle', data)
                data = payload(await forward('capture_pose_image', {'view': 'side'}))
                self.assertEqual(bridge.call.await_args.args[1]['view'], 'side')
                self.assertNotIn('angle', data)

    def test_hand_section_schema_required_and_defaults(self):
        # 必需参数 target/frame/side；view/scale/pendingVersion 可选，与 measure_hands 同约定。
        specs = {name: fields for name, _, fields in server.TOOL_SPECS}
        schema = server._tool_schema('capture_hand_section', specs['capture_hand_section'])
        self.assertEqual(schema['required'], ['target', 'frame', 'side'])
        self.assertEqual(schema['properties']['target']['required'], ['kind', 'id'])
        self.assertEqual(schema['properties']['frame'], {'type': 'integer', 'minimum': 0})
        self.assertEqual(schema['properties']['side'], {'type': 'string', 'enum': ['左', '右']})
        self.assertEqual(schema['properties']['view'],
                         {'type': 'string', 'enum': ['longitudinal', 'transverse', 'both'],
                          'default': 'both'})
        self.assertEqual(schema['properties']['scale'],
                         {'type': 'string', 'enum': ['overview', 'normal', 'detail'],
                          'default': 'normal'})
        self.assertNotIn('angle', schema['properties'])
        # 枚举只属于本工具：其他工具的 view 不被加枚举，也没有 scale。
        for name in ('capture_pose_image', 'capture_motion_sheet', 'measure_hands', 'wrist_events'):
            other = server._tool_schema(name, specs[name])['properties']
            self.assertNotIn('scale', other, name)
            self.assertNotIn('enum', other.get('view', {}), name)

    async def test_hand_section_forwards_verbatim_and_saves_image(self):
        # 薄转发：frame/side/view/scale/pendingVersion 原样送达；回执只含路径+元数据+看图凭证。
        import base64
        import tempfile
        from pathlib import Path
        from app.config import settings
        png = base64.b64encode(b'\x89PNG\r\n\x1a\n' + b'\x00' * 16).decode()
        target = {'kind': 'clip', 'id': 'B', 'version': 'v1'}
        note = {'side': '右', 'view': 'transverse', 'scale': 'detail', 'pendingVersion': 'pv1'}
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(settings, 'ai_workdir', Path(tmp)):
                captured = {}
                holder = {}

                async def broadcast(event, data):
                    captured['tool'] = data['tool']
                    captured['args'] = data['args']
                    holder['bridge'].resolve(data['request_id'], True,
                                             {'image_base64': png, 'note': note})

                bridge = server.ToolBridge(lambda: 'session', broadcast=broadcast, timeout=0.5)
                holder['bridge'] = bridge
                bridge.scope.begin(json.dumps([target]), '剖面')
                forward = server.make_forward(bridge)
                args = {'target': {'kind': 'clip', 'id': 'B'}, 'frame': 5, 'side': '右',
                        'view': 'transverse', 'scale': 'detail', 'pendingVersion': 'pv1'}
                result = await forward('capture_hand_section', args)
                self.assertFalse(result.get('is_error'))
                self.assertEqual(captured['tool'], EDITOR_PREFIX + 'capture_hand_section')
                sent = captured['args']
                self.assertEqual(sent['frame'], 5)
                self.assertEqual(sent['side'], '右')
                self.assertEqual(sent['view'], 'transverse')
                self.assertEqual(sent['scale'], 'detail')
                self.assertEqual(sent['pendingVersion'], 'pv1')
                self.assertEqual(sent['target'], target)  # version 由 @ 引用补齐
                data = payload(result)
                self.assertTrue(data['path'].endswith('.png'))
                self.assertIsInstance(data['image_ticket'], str)
                self.assertEqual(data['side'], '右')
                self.assertEqual(data['scale'], 'detail')
                self.assertNotIn('image_base64', json.dumps(data))

    async def test_hand_section_rejects_without_ref(self):
        # 无 @ 引用：授权拒绝，不广播到前端。
        holder = {}

        async def broadcast(event, data):
            holder['called'] = True

        bridge = server.ToolBridge(lambda: 'session', broadcast=broadcast, timeout=0.5)
        holder['bridge'] = bridge
        forward = server.make_forward(bridge)
        result = await forward('capture_hand_section',
                               {'target': {'kind': 'clip', 'id': 'B'}, 'frame': 0, 'side': '左'})
        self.assertTrue(result['is_error'])
        self.assertIn('请用 @ 选择', result['content'][0]['text'])
        self.assertNotIn('called', holder)

    def test_hand_section_hidden_when_vision_unavailable(self):
        # 视觉自检失败：不注册、不发放 CLI 名，提示也不提及该工具。
        self.assertIn('capture_hand_section', server.image_tool_names())
        self.assertIn('mcp__editvmd__capture_hand_section', server.mcp_tool_names())
        self.assertIn('capture_hand_section', build_static_prefix())
        self.assertNotIn('capture_hand_section', build_static_prefix(with_image_tools=False))
