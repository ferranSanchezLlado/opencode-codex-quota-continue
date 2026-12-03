"""Uninstall quota continuation, preserving settings unless --purge is used."""
import argparse
from datetime import datetime, timezone
from pathlib import Path
import shutil
import sys

from install import default_config_dir, edit_tui_plugins

RUNTIME_FILES = (
    "plugins/codex-quota-continue.js",
    "commands/quota-continue.md",
    "quota-continue/core.mjs",
    "quota-continue/defaults.mjs",
    "quota-continue/server.mjs",
    "quota-continue/tui.mjs",
    "quota-continue/rpc.mjs",
    "quota-continue/usage.mjs",
    "quota-continue/install-manifest.json",
)


def remove_tui_plugin(text):
    return edit_tui_plugins(text, remove=True)


def uninstall(config_dir, purge=False, dry_run=False):
    config_dir = Path(config_dir).expanduser().resolve()
    edits = []
    # Validate client config before removing any runtime files.
    for name in ("cli.json",):
        path = config_dir / name
        if path.exists():
            text = path.read_text(encoding="utf-8")
            updated = remove_tui_plugin(text)
            if updated != text:
                edits.append((path, updated))
    names = RUNTIME_FILES + (("quota-continue/settings.json",) if purge else ())
    files = [config_dir / name for name in names if (config_dir / name).is_file() or (config_dir / name).is_symlink()]
    if dry_run:
        for path, _ in edits:
            print(f"Would remove CLI plugin registration from {path}")
        for path in files:
            print(f"Would remove {path}")
        print("Dry run; no files changed.")
        return True

    stamp = datetime.now(timezone.utc).strftime("uninstall-%Y%m%dT%H%M%S%fZ")
    backups = config_dir / ".quota-continue-backups" / stamp
    for path, updated in edits:
        backups.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, backups / path.name)
        path.write_text(updated, encoding="utf-8")
    for path in files:
        path.unlink()
    runtime = config_dir / "quota-continue"
    if runtime.is_dir() and not runtime.is_symlink() and not any(runtime.iterdir()):
        runtime.rmdir()
    print(f"Uninstalled from {config_dir} ({len(files)} files removed).")
    if (runtime / "settings.json").exists():
        print(f"Settings preserved: {runtime / 'settings.json'}")
    if edits:
        print(f"Original CLI config backed up in {backups}")
    print("Quit and restart OpenCode to unload the plugin. Existing backups and unrelated files are retained.")
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config-dir", type=Path, default=default_config_dir())
    parser.add_argument("--purge", action="store_true", help="Also remove the installed settings file")
    parser.add_argument("--dry-run", action="store_true", help="Show changes without applying them")
    args = parser.parse_args()
    try:
        return 0 if uninstall(args.config_dir, args.purge, args.dry_run) else 1
    except (OSError, ValueError) as error:
        print(f"Uninstall failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
