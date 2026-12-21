"""系统配置运行时覆盖的标准库测试，不依赖 pytest/httpx。"""

from __future__ import annotations

import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from backend.app import system_config


class SystemConfigTests(unittest.TestCase):
    def make_settings(self, root: Path):
        return SimpleNamespace(
            storage_root=root,
            ai_base_url="https://old.example",
            ai_model="old-model",
            ai_api_key="old-key",
            metaso_api_key="",
            animchar_api_key="",
        )

    def test_save_is_atomic_private_and_public_snapshot_hides_secrets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            settings = self.make_settings(root)
            public = system_config.apply_updates(
                settings,
                {
                    "ai_base_url": "https://new.example/",
                    "ai_model": "new-model",
                    "ai_api_key": "new-key",
                    "metaso_api_key": "metaso-key",
                },
            )
            path = system_config.config_file_path(root)
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            stored = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(stored["ai_api_key"], "new-key")
            self.assertEqual(public, system_config.public_snapshot(settings))
            self.assertNotIn("new-key", json.dumps(public))
            self.assertTrue(public["ai_api_key_set"])
            self.assertTrue(public["metaso_api_key_set"])

    def test_restart_merges_partial_changes_with_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            settings = self.make_settings(root)
            system_config.apply_updates(settings, {"animchar_api_key": "capture-key"})
            system_config.apply_updates(settings, {"ai_model": "new-model", "animchar_api_key": ""})
            restarted = self.make_settings(root)
            restarted.metaso_api_key = "from-env"
            system_config.init_runtime_overrides(restarted)
            self.assertEqual(restarted.ai_model, "new-model")
            self.assertEqual(restarted.animchar_api_key, "capture-key")
            self.assertEqual(restarted.metaso_api_key, "from-env")
            self.assertEqual(restarted.ai_api_key, "old-key")

    def test_failed_write_preserves_runtime_and_previous_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            settings = self.make_settings(root)
            system_config.apply_updates(settings, {"ai_model": "saved"})
            with patch.object(system_config.os, "replace", side_effect=PermissionError):
                with self.assertRaises(PermissionError):
                    system_config.apply_updates(settings, {"ai_model": "failed"})
            self.assertEqual(settings.ai_model, "saved")
            self.assertEqual(list(root.iterdir()), [system_config.config_file_path(root)])
            restarted = self.make_settings(root)
            system_config.init_runtime_overrides(restarted)
            self.assertEqual(restarted.ai_model, "saved")

    def test_address_change_requires_new_key(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = self.make_settings(Path(directory))
            with self.assertRaises(system_config.SystemConfigError):
                system_config.plan_update(settings, {"ai_base_url": "https://untrusted.example"})

    def test_blank_secrets_keep_existing_values_and_unknown_fields_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = self.make_settings(Path(directory))
            self.assertEqual(system_config.plan_update(settings, {"ai_api_key": "  "}), {})
            with self.assertRaises(system_config.SystemConfigError):
                system_config.plan_update(settings, {"database_url": "https://example"})


if __name__ == "__main__":
    unittest.main()
