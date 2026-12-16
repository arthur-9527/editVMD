import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

from app.ai.tools import server, uploaded_video
from app.ai.tools.bridge import ToolBridge
from app.media import MediaError, ai_videos, pipeline


REF = 'a' * 32
VIDEO = {'kind': 'video', 'id': REF, 'label': '视频:舞蹈'}
TARGET = {'kind': 'clip', 'id': 'original', 'version': '1'}
SAVED = {'kind': 'clip', 'id': 'saved', 'version': '2'}


class VideoTools(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.calls = []

        async def broadcast(event, payload):
            self.calls.append(payload)
            self.bridge.resolve(payload['request_id'], True, {'saved': True, 'name': '新动作', 'target': SAVED})

        self.bridge = ToolBridge(lambda: 'session', broadcast=broadcast)
        self.forward = server.make_forward(self.bridge)
        self.scope = self.bridge.scope
        self.scope.begin(json.dumps([VIDEO, TARGET]), '参考视频')

    async def test_inspect_is_read_only_and_expires(self):
        args = {'reference': REF}
        with patch.object(uploaded_video, 'analyze', return_value={'seconds': 2}) as analyze:
            result = await self.forward('inspect_video', args)
            self.assertIn('seconds', result['content'][0]['text'])
            analyze.assert_called_once_with(REF, False)
            self.scope.begin('', REF)
            for tool in ('inspect_video', 'capture_video_motion', 'transfer_video_face'):
                self.assertTrue((await self.forward(tool, args))['is_error'])
            analyze.assert_called_once()
        self.assertFalse(self.calls)
        with self.assertRaises(ValueError):
            self.scope.authorize('inspect_motion', {'target': VIDEO})

    async def test_face_requires_checked_target(self):
        args = {'reference': REF, 'target': TARGET, 'samples': 'ignored'}
        face = {'channels': [['あ']], 'samples': [[0, 0], [.5, 1], [1, 0]]}
        with patch.object(uploaded_video, 'analyze', return_value=face) as analyze:
            self.assertTrue((await self.forward('transfer_video_face', args))['is_error'])
            analyze.assert_not_called()
            self.scope.record('inspect_motion', {'ok': True, 'data': {'target': TARGET}})
            result = await self.forward('transfer_video_face', args)
            self.assertFalse(result.get('is_error'), result)
            self.assertEqual(self.calls[0]['args'], {'target': TARGET, **face})
            self.assertIn(('clip', 'saved'), self.scope.saved)

    async def test_capture_reuses_ready_and_authorizes_result(self):
        asset = SimpleNamespace(status='ready')
        with patch.object(uploaded_video, '_upload', return_value=(asset, Path('video.mp4'))), \
                patch.object(uploaded_video.media, '_capture_action_file', return_value=Path('motion.vmd')), \
                patch.object(uploaded_video.media, 'convert_video') as convert:
            result = await self.forward('capture_video_motion', {'reference': REF})
            self.assertFalse(result.get('is_error'), result)
            self.assertEqual(self.calls[0]['tool'], 'editor_v2/import_capture')
            self.scope.authorize('inspect_motion', {'target': SAVED})
            convert.assert_not_called()

    async def test_new_capture_starts_once_and_waits(self):
        states = [(SimpleNamespace(status=s), Path('video.mp4')) for s in ['queued', 'converting', 'ready']]
        with patch.object(uploaded_video, '_upload', side_effect=states), \
                patch.object(uploaded_video.media, '_capture_action_file', return_value=Path('motion.vmd')), \
                patch.object(uploaded_video.media, 'convert_video') as convert, patch('asyncio.sleep'):
            await uploaded_video.capture(REF)
            convert.assert_called_once()

    async def test_edit_video_captures_the_generated_file_and_imports_once(self):
        args = {'reference': REF, 'text': '最后改为鞠躬', 'duration': 6}
        source = SimpleNamespace(id=REF, origin='uploaded', session_id=None, rel_path='original.mp4')
        edited = SimpleNamespace(id='b' * 32, rel_path='edited.mp4', parent_video_id=REF)
        motion = dict(name='鞠躬', frame_count=180, bone_count=30, morph_count=0, vmd_bytes=b'vmd')
        with (
            TemporaryDirectory() as root,
            patch('app.config.settings', media_enabled=True),
            patch('app.db.SessionLocal') as sessions,
            patch.object(ai_videos, 'settings', storage_root=Path(root), video_max_mb=10),
            patch.object(pipeline.minimax, 'generate_ref2v', return_value=b'edited') as generate,
            patch.object(ai_videos, 'save', return_value=edited) as save,
            patch.object(pipeline, '_session_alive', return_value=True),
            patch.object(pipeline, '_abs', side_effect=lambda rel: Path(root) / rel),
            patch.object(pipeline, '_video_to_vmd_bytes', return_value=b'vmd') as capture,
            patch.object(pipeline, '_result', return_value=motion),
            patch.object(pipeline, 'write_ai_video_action') as write,
            patch.object(ai_videos, 'mark_ready'),
        ):
            sessions.return_value.get.return_value = source
            original = Path(root) / source.rel_path
            original.write_bytes(b'original')
            result = await self.forward('generate_action_from_video', args)
            self.assertFalse(result.get('is_error'), result)
            self.assertEqual(generate.call_args.args[0], original)
            self.assertIn(args['text'], generate.call_args.args[1])
            self.assertEqual(generate.call_args.kwargs['duration'], 6)
            self.assertEqual(save.call_args.kwargs['parent_video_id'], REF)
            self.assertEqual(capture.call_args.args[1], Path(root) / edited.rel_path)
            write.assert_called_once_with('session', edited.id, b'vmd')
            self.assertEqual(len(self.calls), 1)
            self.assertEqual(self.calls[0]['args']['video_asset_id'], edited.id)
            self.assertEqual(self.calls[0]['args']['parent_video_id'], REF)
            self.scope.begin('', '继续')
            self.assertTrue((await self.forward('generate_action_from_video', args))['is_error'])
            generate.assert_called_once()

    def test_reference_generation_checks_origin_and_binding(self):
        session = Mock()
        asset = SimpleNamespace(id=REF, origin='uploaded', session_id=None, rel_path='clip.mp4')
        session.get.return_value = asset
        with TemporaryDirectory() as root, patch.object(ai_videos, 'settings', storage_root=Path(root), video_max_mb=10):
            path = Path(root) / asset.rel_path
            path.write_bytes(b'test')
            with self.assertRaises(MediaError):
                ai_videos.resolve_reference(session, 'session', REF)
            with patch.object(pipeline.minimax, 'generate_ref2v', side_effect=MediaError('stop')) as generate:
                with self.assertRaisesRegex(MediaError, 'stop'):
                    pipeline.reference_to_vmd(session, 'session', REF, '挥手', '新动作', uploads=frozenset(self.scope.videos))
                self.assertEqual(generate.call_args.args[0], path)
            asset.origin, asset.session_id = 'generated', 'other'
            with self.assertRaises(MediaError):
                ai_videos.resolve_reference(session, 'session', REF, uploads=frozenset(self.scope.videos))
            asset.session_id = 'session'
            self.assertEqual(ai_videos.resolve_reference(session, 'session', REF), path)
