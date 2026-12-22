import json
import os
import sys
import types
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

from app.ai import options
from app.ai.tools import server, uploaded_video
from app.ai.tools.bridge import ToolBridge
from app.media import MediaError, ai_videos, glb2vmd, pipeline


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
            self.scope.bind_video_choices('## options\n```json\n{"choices":["继续","取消"]}\n```')
            self.scope.begin('', '取消')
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

    async def test_capture_failure_forwards_safe_reason(self):
        """动捕失败时把后端记录的安全原因透传给模型，与「结果已移除」文案区分。"""
        asset = SimpleNamespace(
            status='failed',
            error='动捕转换依赖缺失（pygltflib / pymeshio 等未安装或加载失败），请检查后端依赖安装后重试',
        )
        with patch.object(uploaded_video, '_upload', return_value=(asset, Path('video.mp4'))), \
                patch.object(uploaded_video.media, 'convert_video') as convert, \
                patch('asyncio.sleep'):
            result = await self.forward('capture_video_motion', {'reference': REF})
        self.assertTrue(result['is_error'])
        text = result['content'][0]['text']
        self.assertIn('动捕失败', text)
        self.assertIn('动捕转换依赖缺失', text)
        self.assertNotIn('结果已移除', text)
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
            self.scope.bind_video_choices('## options\n```json\n{"choices":["继续","取消"]}\n```')
            self.scope.begin('', '取消')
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


class FailurePaths(unittest.TestCase):
    """失败路径单测：动捕依赖预检 / 安全错误回传 / CLI 配置目录。"""

    def test_require_converter_maps_import_error(self):
        """转换器模块缺失（sys.modules 置 None）→ 安全 MediaError，不裸抛 ImportError。"""
        fake_pkg = types.ModuleType('app.media.glb2vmd_core')
        with patch.dict(sys.modules, {
            'app.media.glb2vmd_core': fake_pkg,
            'app.media.glb2vmd_core.run': None,
        }):
            with self.assertRaises(MediaError) as ctx:
                glb2vmd.require_converter()
        self.assertEqual(ctx.exception.code, 'missing_dependency')

    def test_require_converter_maps_os_error(self):
        """底层原生库加载失败（OSError）→ 同样转成安全 MediaError。"""
        fake_pkg = types.ModuleType('app.media.glb2vmd_core')

        class _Broken(types.ModuleType):
            """模拟底层库加载即抛 OSError 的转换器模块（类级 __getattr__ 必定被 getattr 触发）。"""

            def __getattr__(self, name):
                raise OSError(f'模拟原生库加载失败：{name}')

        broken = _Broken('app.media.glb2vmd_core.run')
        with patch.dict(sys.modules, {
            'app.media.glb2vmd_core': fake_pkg,
            'app.media.glb2vmd_core.run': broken,
        }):
            with self.assertRaises(MediaError) as ctx:
                glb2vmd.require_converter()
        self.assertEqual(ctx.exception.code, 'missing_dependency')

    def test_convert_prechecks_converter_before_import(self):
        """convert() 也先走预检：缺依赖时在延迟 import 之前就抛 MediaError。"""
        with TemporaryDirectory() as root:
            glb = Path(root) / 'a.glb'
            pmx = Path(root) / 'a.pmx'
            glb.write_bytes(b'g')
            pmx.write_bytes(b'p')
            with patch.object(glb2vmd, 'require_converter', side_effect=MediaError('缺依赖')) as precheck:
                with self.assertRaisesRegex(MediaError, '缺依赖'):
                    glb2vmd.convert(glb, Path(root) / 'a.vmd', pmx)
            precheck.assert_called_once()

    def test_pipeline_prechecks_before_mocap_upload(self):
        """online 分支：预检失败时不上传动捕（AnimChar）、不做转换，直接安全回传。"""
        with TemporaryDirectory() as root:
            with patch.object(pipeline, 'settings', SimpleNamespace(mocap_is_offline=False, media_glb_dir=Path(root))), \
                    patch.object(pipeline.glb2vmd, 'current_model_pmx', return_value=Path(root) / 'model.pmx'), \
                    patch.object(pipeline.glb2vmd, 'require_converter', side_effect=MediaError('缺依赖')) as precheck, \
                    patch.object(pipeline.animchar, 'capture_motion') as capture, \
                    patch.object(pipeline.glb2vmd, 'convert') as convert:
                with self.assertRaisesRegex(MediaError, '缺依赖'):
                    pipeline._video_to_vmd_bytes(Mock(), Path(root) / 'video.mp4')
            precheck.assert_called_once()
            capture.assert_not_called()
            convert.assert_not_called()

    def test_status_failed_with_error_reports_reason(self):
        """failed 且记录安全原因 → 透传「动捕失败：原因」。"""
        asset = SimpleNamespace(status='failed', error='动捕转换依赖缺失，请检查后端依赖安装后重试')
        with patch.object(uploaded_video, '_upload', return_value=(asset, Path('video.mp4'))):
            with self.assertRaisesRegex(MediaError, '动捕失败：动捕转换依赖缺失'):
                uploaded_video._status(REF, False)

    def test_status_failed_without_error_keeps_generic_message(self):
        """failed 但无原因记录（结果被移除）→ 通用文案；asset 无 error 属性也不能崩。"""
        asset = SimpleNamespace(status='failed')  # 刻意不提供 error 属性
        with patch.object(uploaded_video, '_upload', return_value=(asset, Path('video.mp4'))):
            with self.assertRaisesRegex(MediaError, '结果已移除'):
                uploaded_video._status(REF, False)

    def test_frames_requires_opencv(self):
        """cv2 缺失 → 明确 MediaError，不裸抛 ImportError。"""
        with patch.dict(sys.modules, {'cv2': None}):
            with self.assertRaisesRegex(MediaError, 'OpenCV'):
                uploaded_video._frames(Path('video.mp4'), False)

    def test_cli_env_respects_external_config_dir(self):
        """CLAUDE_CONFIG_DIR 已设置：直接使用，且不创建仓库内默认目录。"""
        fake = SimpleNamespace(ai_base_url='http://litellm', ai_model='m', ai_api_key='k')
        with TemporaryDirectory() as root:
            default = Path(root) / 'claude_default'
            with patch.object(options, 'settings', fake), \
                    patch.object(options, '_CLAUDE_DIR', default), \
                    patch.dict(os.environ, {'CLAUDE_CONFIG_DIR': '/custom/config'}):
                env = options.cli_env()
            self.assertEqual(env['CLAUDE_CONFIG_DIR'], '/custom/config')
            self.assertFalse(default.exists())

    def test_cli_env_creates_default_dir_when_unset(self):
        """CLAUDE_CONFIG_DIR 未设置 / 仅空白 → 创建并使用仓库内默认目录。"""
        fake = SimpleNamespace(ai_base_url='http://litellm', ai_model='m', ai_api_key='k')
        with TemporaryDirectory() as root:
            default = Path(root) / 'claude_default'
            with patch.object(options, 'settings', fake), \
                    patch.object(options, '_CLAUDE_DIR', default), \
                    patch.dict(os.environ, {'CLAUDE_CONFIG_DIR': '   '}):
                env = options.cli_env()
            self.assertEqual(env['CLAUDE_CONFIG_DIR'], str(default))
            self.assertTrue(default.is_dir())
