"""Offline VMD delivery tests. Only the model and browser boundaries are mocked."""
import base64
import json
import struct
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from app.ai.motion_scope import MotionScope, public_reply
from app.ai.tools import expression_model, server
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

    def test_public_reply(self):
        reply = '已保存 01_精简_招手.vmd\n<details>\n当前候选版本\nrequestId abc\n</details>\ndraftVersion 123\npreview.webm'
        self.assertEqual(public_reply(reply), '已保存 01_精简_招手.vmd')
