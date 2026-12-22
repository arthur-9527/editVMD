"""真实 SDK + 本机模拟 Messages，测试视频图片只进入查看请求。"""
import asyncio
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from app.ai.tools import server, uploaded_video
from app.ai.tools.bridge import ToolBridge
from app.ai.video_input import VideoRelay

REF = 'a' * 32
VIDEO = {'kind': 'video', 'id': REF, 'label': 'test', 'duration_ms': 12000}


class PreviewTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.bridge = ToolBridge(lambda: 'video-test', broadcast=None)
        self.scope = self.bridge.scope
        self.forward = server.make_forward(self.bridge)
        self.context = self.scope.begin(json.dumps([{**VIDEO, 'path': 'invalid', 'image_base64': 'invalid'}]), '')

    async def test_frames(self):
        import cv2
        import numpy as np
        self.assertNotIn('invalid', self.context)
        self.assertIn('media/capture/videos/', self.context)
        self.assertIn('12000', self.context)
        with TemporaryDirectory() as root:
            path = Path(root) / 'clip.avi'
            writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*'MJPG'), 10, (64, 48))
            for i in range(120):
                writer.write(np.full((48, 64, 3), i, dtype=np.uint8))
            writer.release()
            with patch.object(uploaded_video, '_upload', return_value=(SimpleNamespace(status='ready'), path)):
                async def run(tool, **args):
                    result = await self.forward(tool, {'reference': REF, **args})
                    self.assertFalse(result.get('is_error'), result)
                    self.assertEqual([c['type'] for c in result['content']], ['text'])
                    self.assertLess(len(json.dumps(result)), 2048)
                    return json.loads(result['content'][0]['text'])
                self.assertEqual((await run('inspect_video'))['frames'], 120)
                self.assertEqual(len((await run('analyze_video_for_capture'))['sheets']), 2)
                sheet = (await run('make_contact_sheet', start_seconds=10, end_seconds=11))['sheets'][0]
                self.assertTrue(all(10000 <= t < 11000 for t in sheet['frame_times_ms']))
                frames = (await run('extract_video_frames', seconds=[1, 2.5]))['frames']
                self.assertEqual([f['frame'] for f in frames], [10, 25])
                self.assertEqual((await run('extract_video_frames', frames=[12]))['frames'][0]['time_ms'], 1200)
                await run('view_image', path=sheet['path'])
                self.assertIsNone(self.scope.images.lookup('other', sheet['path']))
                self.scope.begin(json.dumps([VIDEO]), '')
                for value in (sheet['path'], '../clip.avi'):
                    self.assertTrue((await self.forward('view_image', {'reference': REF, 'path': value}))['is_error'])

    @unittest.skipUnless(os.getenv('EDITVMD_TEST_VIDEO_SDK') == '1', '显式启用 bundled CLI 本机回放')
    async def test_sdk_history(self):
        import numpy as np
        from claude_agent_sdk import ClaudeSDKClient, ClaudeAgentOptions
        path = self.scope.images.save(REF, np.zeros((64, 64, 3), dtype=np.uint8))
        counts = []
        name = 'mcp__editvmd__view_image'

        class Endpoint(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                main = any(t.get('name') == name for t in body.get('tools', []))
                if main:
                    counts.append(json.dumps(body['messages']).count('image/jpeg'))
                tool = main and len(counts) == 1
                reason = 'tool_use' if tool else 'end_turn'
                block = ({'type': 'tool_use', 'id': 'toolu_test', 'name': name, 'input': {}} if tool
                         else {'type': 'text', 'text': ''})
                delta = ({'type': 'input_json_delta', 'partial_json': json.dumps({'reference': REF, 'path': path})}
                         if tool else {'type': 'text_delta', 'text': 'ok'})
                message = {'id': 'msg_' + str(len(counts)), 'type': 'message', 'role': 'assistant', 'content': [],
                           'model': body['model'], 'stop_reason': None, 'stop_sequence': None,
                           'usage': {'input_tokens': 10, 'output_tokens': 1}}
                self.send_response(200)
                if not body.get('stream'):
                    self.send_header('Content-Type', 'application/json')
                    self.end_headers()
                    self.wfile.write(json.dumps({**message, 'content': [{'type': 'text', 'text': 'ok'}], 'stop_reason': 'end_turn'}).encode())
                    return
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                for event, info in [('message_start', {'message': message}),
                                    ('content_block_start', {'index': 0, 'content_block': block}),
                                    ('content_block_delta', {'index': 0, 'delta': delta}),
                                    ('content_block_stop', {'index': 0}),
                                    ('message_delta', {'delta': {'stop_reason': reason, 'stop_sequence': None}, 'usage': {'output_tokens': 12}}),
                                    ('message_stop', {})]:
                    data = json.dumps({'type': event, **info})
                    self.wfile.write(f'event: {event}\ndata: {data}\n\n'.encode())

        with TemporaryDirectory() as root, ThreadingHTTPServer(('127.0.0.1', 0), Endpoint) as endpoint:
            Thread(target=endpoint.serve_forever, daemon=True).start()
            env = {'CLAUDE_CONFIG_DIR': root, 'ANTHROPIC_AUTH_TOKEN': 'test', 'ANTHROPIC_API_KEY': '',
                   'ANTHROPIC_BASE_URL': f'http://127.0.0.1:{endpoint.server_port}',
                   'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY': '1'}
            relay = VideoRelay(env, self.scope)
            try:
                sid = None
                for prompts in [('look', 'next'), ('resume',)]:
                    opts = ClaudeAgentOptions(env=env, model='claude-sonnet-4-6', tools=[], allowed_tools=[name],
                                              setting_sources=[], cwd=root, permission_mode='dontAsk', resume=sid,
                                              strict_mcp_config=True, mcp_servers={'editvmd': server.build_server(self.bridge)})
                    async with ClaudeSDKClient(opts) as client:
                        for prompt in prompts:
                            await client.query(prompt)
                            async with asyncio.timeout(35):
                                async for reply in client.receive_response():
                                    pass
                            self.assertFalse(reply.is_error, reply.result)
                            sid = reply.session_id
                            self.scope.begin('', '')
                self.assertEqual(counts, [0, 1, 0, 0])
                history = ''.join(f.read_text(encoding='utf8') for f in Path(root).rglob('*.jsonl'))
                self.assertIn(path, history)
                self.assertNotIn('image/jpeg', history)
                self.assertNotIn('/9j/', history)
            finally:
                await asyncio.to_thread(relay.close)
                await asyncio.to_thread(endpoint.shutdown)
