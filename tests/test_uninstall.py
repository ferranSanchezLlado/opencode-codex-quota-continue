import json
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import install as installer
import uninstall as uninstaller


class UninstallTests(unittest.TestCase):
    def test_uninstall_preserves_settings_and_reinstall_restores_plugin(self):
        with tempfile.TemporaryDirectory(prefix="quota uninstall with spaces ") as directory:
            config = Path(directory)
            installer.install(config)
            settings = config / "quota-continue/settings.json"
            settings.write_text('{"defaultSessionEnabled":true}', encoding="utf-8")
            original = settings.read_bytes()
            uninstaller.uninstall(config)
            for name in uninstaller.RUNTIME_FILES:
                self.assertFalse((config / name).exists(), name)
            self.assertEqual(settings.read_bytes(), original)
            self.assertEqual(json.loads((config / "cli.json").read_text())["plugins"], [])
            uninstaller.uninstall(config)
            installer.install(config)
            self.assertEqual(settings.read_bytes(), original)
            self.assertTrue(installer.install(config, check=True))

    def test_purge_removes_settings_but_keeps_unrelated_user_files(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            installer.install(config)
            note = config / "quota-continue/my-notes.txt"
            note.write_text("keep")
            uninstaller.uninstall(config, purge=True)
            self.assertFalse((config / "quota-continue/settings.json").exists())
            self.assertEqual(note.read_text(), "keep")
            uninstaller.uninstall(config, purge=True)

    def test_cli_config_is_cleaned_and_backed_up_without_losing_comments(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            installer.install(config)
            content = '{ // keep comment\n "plugins":[["other", {"x":1}], "./quota-continue/tui.mjs",],\n}\n'
            (config / "cli.json").write_text(content)
            uninstaller.uninstall(config)
            changed = (config / "cli.json").read_text()
            self.assertIn("// keep comment", changed)
            self.assertEqual(installer.parse_jsonc(changed)[0]["plugins"], [["other", {"x": 1}]])
            backup = list((config / ".quota-continue-backups").glob("uninstall-*/cli.json"))
            self.assertEqual(backup[0].read_text(), content)

    def test_removal_handles_first_middle_last_duplicates_tuples_and_file_urls(self):
        own = installer.TUI_SPEC
        for entries in ([own], [own, "a"], ["a", own], ["a", own, "b"],
                        ["a", own, own], [[own, {"enabled": True}], ["a", {"x": 1}]],
                        ["file:///tmp/config/quota-continue/tui.mjs", "a"],
                        [own, "./quota-continue/tui.mjs", {"package": own, "options": {}}],
                        [{"package": "file:///tmp/config/quota-continue", "options": {}}, "a"]):
            updated = uninstaller.remove_tui_plugin(json.dumps({"plugins": entries}))
            self.assertEqual(json.loads(updated)["plugins"], [x for x in entries if not installer.is_tui_plugin(x)])
            self.assertEqual(uninstaller.remove_tui_plugin(updated), updated)

    def test_dry_run_and_invalid_config_leave_installation_intact(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            installer.install(config)
            uninstaller.uninstall(config, purge=True, dry_run=True)
            self.assertTrue(installer.install(config, check=True))
            (config / "cli.json").write_text('{"plugins":"invalid"}')
            with self.assertRaises(ValueError):
                uninstaller.uninstall(config)
            self.assertTrue((config / "plugins/codex-quota-continue.js").exists())

    def test_purge_removes_empty_runtime_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            installer.install(config)
            uninstaller.uninstall(config, purge=True)
            self.assertFalse((config / "quota-continue").exists())


if __name__ == "__main__":
    unittest.main()
