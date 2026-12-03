import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("installer", ROOT / "scripts/install.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class InstallTests(unittest.TestCase):
    def test_server_setting_preserves_json_jsonc_and_is_idempotent(self):
        fixtures = [
            '{}',
            '{"model":"keep","experimental":{}}',
            '{"experimental":{"location_idle_timeout":"60 minutes","todo":true},"plugins":["other"]}',
            '{"experimental":{"location_idle_timeout":false,"todo":true}}',
            '''{ // root comment
              "model": "url://example/*keep*/",
              "experimental": { /* experimental comment */
                "todo": true,
                "nested": {"location_idle_timeout": "keep", "array": [1, {}]},
                "location_idle_timeout": /* value comment */ "4 hours", // duration
              },
            }''',
            '{"experimental": {"todo":true // last comment\n}}',
            '{"experimental": {/* empty */}, "model":"keep"}',
        ]
        for text in fixtures:
            with self.subTest(text=text):
                before, _ = installer.parse_jsonc(text)
                expected = before.copy()
                expected["experimental"] = {**before.get("experimental", {}), "location_idle_timeout": False}
                updated = installer.disable_location_idle_timeout(text)
                self.assertEqual(installer.parse_jsonc(updated)[0], expected)
                self.assertEqual(installer.disable_location_idle_timeout(updated), updated)
                # Token edits retain all existing comments and unrelated formatting.
                if '"4 hours"' in text:
                    self.assertEqual(updated, text.replace('"4 hours"', 'false'))
                if before.get("experimental", {}).get("location_idle_timeout") is False:
                    self.assertEqual(updated, text)

    def test_server_file_selection_backup_check_and_idempotence(self):
        for names in ((), ("opencode.json",), ("opencode.jsonc",), ("opencode.json", "opencode.jsonc")):
            with self.subTest(names=names), tempfile.TemporaryDirectory() as directory:
                config = Path(directory)
                original = '{"model":"keep","experimental":{"todo":true,"location_idle_timeout":"2 hours"}}\n'
                for name in names:
                    (config / name).write_text(original)
                selected = "opencode.jsonc" if "opencode.jsonc" in names or not names else "opencode.json"
                installer.install(config)
                path = config / selected
                self.assertIs(installer.parse_jsonc(path.read_text())[0]["experimental"]["location_idle_timeout"], False)
                for name in set(names) - {selected}:
                    self.assertEqual((config / name).read_text(), original)
                backups = list((config / ".quota-continue-backups").glob(f"*/{selected}"))
                self.assertEqual(len(backups), int(bool(names)))
                if backups:
                    self.assertEqual(backups[0].read_text(), original)
                snapshot = {p.relative_to(config): p.read_bytes() for p in config.rglob("*") if p.is_file()}
                installer.install(config)
                self.assertTrue(installer.install(config, check=True))
                self.assertEqual(snapshot, {p.relative_to(config): p.read_bytes() for p in config.rglob("*") if p.is_file()})
                for changed in ('{"experimental":{"location_idle_timeout":"60 minutes"}}', '{}'):
                    path.write_text(changed)
                    self.assertFalse(installer.install(config, check=True))
                    self.assertEqual(path.read_text(), changed)
                path.unlink()
                self.assertFalse(installer.install(config, check=True))
                self.assertFalse(path.exists())

    def test_invalid_server_config_fails_before_writes(self):
        for text in ('{"experimental":null}', '{broken',
                     '{"experimental":{"location_idle_timeout":true}}',
                     '{"experimental":{},"experimental":{}}'):
            with self.subTest(text=text), tempfile.TemporaryDirectory() as directory:
                config = Path(directory)
                path = config / "opencode.jsonc"
                path.write_text(text)
                with self.assertRaises(ValueError):
                    installer.install(config)
                self.assertEqual(list(config.iterdir()), [path])
                self.assertEqual(path.read_text(), text)

    def test_upgrade_migrates_registration_and_preserves_settings_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            runtime = config / "quota-continue"
            runtime.mkdir()
            settings = runtime / "settings.json"
            settings.write_text('{ "defaultSessionEnabled": true, "custom": "preserve" }\n')
            original_settings = settings.read_bytes()
            cli = config / "cli.json"
            original_cli = '{/* keep */ "plugins": ["other", "./quota-continue/tui.mjs", "./quota-continue"]}'
            cli.write_text(original_cli)
            installer.install(config)
            self.assertEqual(settings.read_bytes(), original_settings)
            self.assertEqual(installer.parse_jsonc(cli.read_text())[0]["plugins"], ["other", installer.TUI_SPEC])
            self.assertIn("/* keep */", cli.read_text())
            backups = list((config / ".quota-continue-backups").glob("*/cli.json"))
            self.assertEqual(backups[0].read_text(), original_cli)
            self.assertTrue(installer.install(config, check=True))

    def test_migration_preserves_options_comments_and_removes_duplicates(self):
        text = '''{ // keep root
          "plugins": [
            {"options": {"package": "untouched", "compact": true},
             "package": "./quota-continue/tui.mjs"}, // keep options
            "other", "./quota-continue", /* keep duplicate comment */
            ["./quota-continue/tui.mjs", {}],
          ], "theme": {"name": "keep"}
        }'''
        updated = installer.add_tui_plugin(text)
        data, _ = installer.parse_jsonc(updated)
        self.assertEqual(data["plugins"], [
            {"options": {"package": "untouched", "compact": True}, "package": installer.TUI_SPEC}, "other"])
        for comment in ("// keep root", "// keep options", "/* keep duplicate comment */"):
            self.assertIn(comment, updated)
        self.assertEqual(data["theme"], {"name": "keep"})
        self.assertEqual(installer.add_tui_plugin(updated), updated)

    def test_migration_handles_strings_tuples_and_absolute_file_paths(self):
        for old in ("./quota-continue/tui.mjs", "/tmp/config/quota-continue/tui.mjs",
                    "file:///tmp/config/quota-continue/tui.mjs"):
            for entry in (old, [old, {"enabled": True}], {"package": old, "options": {"enabled": True}}):
                updated = installer.add_tui_plugin(json.dumps({"plugins": [entry, "other"]}))
                migrated = json.loads(updated)["plugins"][0]
                if isinstance(entry, list):
                    self.assertEqual(migrated, [old[:-8], entry[1]])
                elif isinstance(entry, dict):
                    self.assertEqual(migrated, {**entry, "package": old[:-8]})
                else:
                    self.assertEqual(migrated, old[:-8])
                self.assertEqual(installer.add_tui_plugin(updated), updated)

    def test_manifest_includes_new_runtime_and_check_detects_stale_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            installer.install(config)
            path = config / "quota-continue/install-manifest.json"
            manifest = json.loads(path.read_text())
            self.assertEqual(manifest["version"], "0.4.0")
            for name in ("rpc.mjs", "usage.mjs"):
                self.assertIn("quota-continue/" + name, manifest["files"])
                self.assertEqual((config / "quota-continue" / name).read_bytes(), (ROOT / "src" / name).read_bytes())
            manifest["version"] = "0.2.0"
            path.write_text(json.dumps(manifest))
            self.assertFalse(installer.install(config, check=True))
            installer.install(config)
            self.assertTrue(installer.install(config, check=True))

    def test_reinstall_preserves_settings_and_repairs_deleted_runtime(self):
        with tempfile.TemporaryDirectory(prefix="quota config with spaces ") as directory:
            config = Path(directory)
            unrelated = config / "opencode.json"
            unrelated.write_text('{"provider":{"custom":{"name":"Keep me"}}}')
            original = unrelated.read_bytes()
            installer.install(config)
            settings = config / "quota-continue/settings.json"
            custom = {"enabled": True, "defaultSessionEnabled": True, "fallbackIntervalMs": 900000}
            settings.write_text(json.dumps(custom))
            installer.install(config)
            self.assertEqual(json.loads(settings.read_text()), custom)
            self.assertEqual(json.loads(unrelated.read_text())["provider"], json.loads(original)["provider"])
            self.assertIs(json.loads(unrelated.read_text())["experimental"]["location_idle_timeout"], False)
            self.assertTrue(installer.install(config, check=True))
            self.assertEqual(json.loads((config / "cli.json").read_text())["plugins"], [installer.TUI_SPEC])
            (config / "quota-continue/core.mjs").unlink()
            self.assertFalse(installer.install(config, check=True))
            installer.install(config)
            self.assertTrue(installer.install(config, check=True))
            self.assertEqual(json.loads(settings.read_text()), custom)

    def test_untouched_legacy_prompt_is_upgraded_and_custom_prompt_kept(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            settings = config / "quota-continue/settings.json"
            settings.parent.mkdir(parents=True)
            legacy = next(iter(installer.LEGACY_PROMPTS))
            settings.write_text(json.dumps({"defaultSessionEnabled": True, "prompt": legacy}))
            installer.install(config)
            value = json.loads(settings.read_text())
            self.assertTrue(value["defaultSessionEnabled"])
            self.assertIn("existing sessionID", value["prompt"])
            self.assertTrue(installer.install(config, check=True))
            settings.write_text(json.dumps({"prompt": "Mine"}))
            installer.install(config)
            self.assertEqual(json.loads(settings.read_text())["prompt"], "Mine")

    def test_jsonc_comments_trailing_commas_nested_arrays_and_strings_survive(self):
        text = '''{
  // keep this comment
  "theme": "url://example/*not a comment*/",
  "plugins": [["other", {"example": ",}"}], // keep options
  ],
  "attention": {"enabled": true,},
}'''
        updated = installer.add_tui_plugin(text)
        data, _ = installer.parse_jsonc(updated)
        self.assertIn("// keep this comment", updated)
        self.assertIn("// keep options", updated)
        self.assertEqual(data["plugins"][0], ["other", {"example": ",}"}])
        self.assertEqual(data["plugins"][1], installer.TUI_SPEC)
        self.assertEqual(data["theme"], "url://example/*not a comment*/")
        self.assertEqual(installer.add_tui_plugin(updated), updated)

    def test_missing_array_empty_array_and_final_line_comment(self):
        for text in ('{}', '{"theme":"keep"}', '{"plugins":[]}',
                     '{"plugins":["other" // last comment\n]}'):
            updated = installer.add_tui_plugin(text)
            parsed, _ = installer.parse_jsonc(updated)
            self.assertIn(installer.TUI_SPEC, parsed["plugins"])
            self.assertEqual(installer.add_tui_plugin(updated), updated)

    def test_existing_jsonc_is_patched_and_original_is_backed_up(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            existing = config / "cli.json"
            content = '{ // existing config\n "theme":"keep", "plugins":["another-plugin"],\n}\n'
            existing.write_text(content)
            installer.install(config)
            parsed, _ = installer.parse_jsonc(existing.read_text())
            self.assertEqual(parsed["plugins"], ["another-plugin", installer.TUI_SPEC])
            self.assertIn("existing config", existing.read_text())
            backups = list((config / ".quota-continue-backups").glob("*/cli.json"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(backups[0].read_text(), content)
            installer.install(config)
            self.assertEqual(len(list((config / ".quota-continue-backups").glob("*/cli.json"))), 1)

    def test_invalid_config_fails_before_any_runtime_is_written(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory)
            (config / "cli.json").write_text('{"plugins":"wrong type"}')
            with self.assertRaises(ValueError):
                installer.install(config)
            self.assertFalse((config / "quota-continue").exists())


if __name__ == "__main__":
    unittest.main()
