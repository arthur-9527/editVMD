import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

from app.ai import options, prompts
from app.ai.session import AISession
from app.ai.tools import server


class DesktopCLI(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / '.claude' / 'settings.json'
        env = patch.dict(os.environ, EDITVMD_DESKTOP='1', CLAUDE_CONFIG_DIR=str(self.path.parent))
        env.start()
        self.addCleanup(env.stop)

    def test_first_run_and_restart(self):
        self.assertEqual(json.loads(options.cli_settings()), {'autoMemoryEnabled': False})
        self.assertEqual(json.loads(self.path.read_text()), {'autoMemoryEnabled': False})
        original = '{"autoMemoryEnabled": true, "env": {"EXAMPLE": "ignored"}, "hooks": {}}'
        self.path.write_text(original)
        self.assertEqual(json.loads(options.cli_settings()), {'autoMemoryEnabled': True})
        self.assertEqual(self.path.read_text(), original)

    def test_invalid_config_preserved(self):
        self.path.parent.mkdir()
        for content in ('{', '[]', '{"autoMemoryEnabled": "false"}'):
            self.path.write_text(content)
            with self.assertLogs(options._log, level='WARNING'), self.assertRaises(RuntimeError):
                options.cli_settings()
            self.assertEqual(self.path.read_text(), content)

    def test_server_does_not_seed_desktop_config(self):
        os.environ.pop('EDITVMD_DESKTOP')
        self.assertIsNone(options.cli_settings())
        self.assertFalse(self.path.exists())

    def test_stderr_only_reports_category(self):
        output = io.StringIO()
        with redirect_stderr(output):
            options._log_cli('No conversation found with session ID: private-id')
            options._log_cli('unknown private-detail')
        self.assertIn('code=missing_session', output.getvalue())
        self.assertIn('code=unknown', output.getvalue())
        self.assertNotIn('private', output.getvalue())


class VisionCheckHiding(unittest.TestCase):
    """模型视觉自检失败：提示改用无图工具稳定变体，看图工具不注册、不发放。"""

    IMAGE_TOOLS = frozenset({
        'capture_pose_image', 'capture_motion_sheet', 'capture_hand_section',
        'make_contact_sheet', 'extract_video_frames', 'analyze_video_for_capture', 'view_image',
    })

    def test_prompt_variants_differ(self):
        normal = prompts.build_static_prefix()
        blind = prompts.build_static_prefix(with_image_tools=False)
        self.assertNotEqual(normal, blind)
        # 失败变体全文不出现看图工具名，也不含旧的独立读图指引。
        for name in ('view_image', 'make_contact_sheet', 'capture_pose_image', 'extract_video_frames',
                     'capture_hand_section'):
            self.assertNotIn(name, blind)
        self.assertNotIn('独立读图', blind)
        # 正常变体去掉 vision_status，并给出 view_image / quad 姿态截图指引。
        self.assertNotIn('vision_status', normal)
        self.assertIn('quad', normal)
        self.assertIn('直接按需使用 view_image', normal)
        self.assertNotIn('直接按需使用 view_image', blind)

    def test_tool_names_honour_exclude(self):
        self.assertEqual(server.image_tool_names(), self.IMAGE_TOOLS)
        full = server.mcp_tool_names()
        self.assertIn('mcp__editvmd__capture_pose_image', full)
        kept = server.mcp_tool_names(self.IMAGE_TOOLS)
        for name in self.IMAGE_TOOLS:
            self.assertNotIn(f'mcp__editvmd__{name}', kept)
        self.assertEqual(len(kept), len(full) - len(self.IMAGE_TOOLS))

    def test_session_hides_image_tools_when_failed(self):
        session = AISession('vision-check-session', broadcast=lambda *a, **k: None)
        self.assertTrue(session._image_tools_active)
        with patch('app.ai.model_check.state', return_value={'status': 'failed'}):
            self.assertTrue(session._vision_check_failed())
            self.assertEqual(session._hidden_image_tools(), self.IMAGE_TOOLS)
        with patch('app.ai.model_check.state', return_value={'status': 'ok'}):
            self.assertFalse(session._vision_check_failed())
            self.assertEqual(session._hidden_image_tools(), frozenset())
