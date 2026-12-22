import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

from app.ai import options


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
