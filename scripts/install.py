"""Install a self-contained plugin in user config; preserve settings and JSONC."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
TUI_SPEC = "./quota-continue"
SHIM = 'export { default } from "../quota-continue/server.mjs"\n'
TOKEN = re.compile(r'"(?:\\.|[^"\\])*"|[{}\[\]:,]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null')


def mask_comments(text):
    result = list(text)
    i = 0
    in_string = False
    while i < len(text):
        if in_string:
            if text[i] == "\\":
                i += 2
                continue
            if text[i] == '"':
                in_string = False
        elif text[i] == '"':
            in_string = True
        elif text.startswith("//", i) or text.startswith("/*", i):
            block = text.startswith("/*", i)
            end = text.find("*/", i + 2) if block else text.find("\n", i + 2)
            if block and end == -1:
                raise ValueError("Unterminated JSONC block comment")
            end = end + 2 if block else len(text) if end == -1 else end
            for position in range(i, end):
                if text[position] not in "\r\n":
                    result[position] = " "
            i = end
            continue
        i += 1
    return "".join(result)


def parse_jsonc(text):
    masked = mask_comments(text)
    tokens = list(TOKEN.finditer(masked))
    clean = list(masked)
    for i, token in enumerate(tokens[:-1]):
        if token.group() == "," and tokens[i + 1].group() in ("}", "]"):
            clean[token.start()] = " "
    data = json.loads("".join(clean))
    if not isinstance(data, dict):
        raise ValueError("Configuration must be a JSON object")
    return data, tokens


def append_value(text, tokens, close, value, newline=False):
    previous = tokens[close - 1]
    separator = "\n  " if newline else " "
    if previous.group() in ("[", "{"):
        addition = separator + value
    elif previous.group() == ",":
        addition = separator + value + ","
    else:
        addition = "," + separator + value
    position = previous.end()
    return text[:position] + addition + text[position:]


def is_tui_plugin(entry):
    spec = entry[0] if isinstance(entry, list) and entry else entry
    if isinstance(spec, dict):
        spec = spec.get("package")
    if not isinstance(spec, str) or spec.startswith("-"):
        return False
    spec = spec.replace("\\", "/").rstrip("/")
    return (spec in (TUI_SPEC, TUI_SPEC + "/tui.mjs")
            or spec.endswith("/quota-continue") or spec.endswith("/quota-continue/tui.mjs"))


def edit_tui_plugins(text, remove=False):
    """Migrate the first registration and erase duplicates, retaining trivia/options."""
    data, tokens = parse_jsonc(text)
    entries = data.get("plugins", [])
    if not isinstance(entries, list):
        raise ValueError("CLI plugins field must be an array")
    matches = [i for i, entry in enumerate(entries) if is_tui_plugin(entry)]
    if not matches:
        return text
    depth = 0
    for start, token in enumerate(tokens):
        value = token.group()
        if depth == 1 and value.startswith('"') and json.loads(value) == "plugins" and tokens[start + 1].group() == ":":
            start += 2
            break
        if value in ("{", "["):
            depth += 1
        elif value in ("}", "]"):
            depth -= 1
    groups, current, depth = [], [], 0
    for i in range(start + 1, len(tokens)):
        value = tokens[i].group()
        if depth == 0 and value in (",", "]"):
            if current:
                groups.append((current, i if value == "," else None))
                current = []
            if value == "]":
                break
            continue
        current.append(i)
        if value in ("{", "["):
            depth += 1
        elif value in ("}", "]"):
            depth -= 1
    if len(groups) != len(entries):
        raise ValueError("Cannot safely split CLI plugin entries")
    removed = set(matches if remove else matches[1:])
    edits = {}
    for i, (indices, comma) in enumerate(groups):
        if i in removed:
            edits.update((index, "") for index in indices)
        if comma is not None and (i in removed or not any(j not in removed for j in range(i + 1, len(groups)))):
            # Only remove a surviving entry's comma when removing following entries.
            if removed:
                edits[comma] = ""
    if not remove:
        first = matches[0]
        indices = groups[first][0]
        entry = entries[first]
        if isinstance(entry, dict):
            depth = 0
            for index in indices:
                value = tokens[index].group()
                if depth == 1 and value.startswith('"') and json.loads(value) == "package" and tokens[index + 1].group() == ":":
                    spec_index = index + 2
                    break
                if value in ("{", "["):
                    depth += 1
                elif value in ("}", "]"):
                    depth -= 1
        else:
            spec_index = indices[1] if isinstance(entry, list) else indices[0]
        spec = json.loads(tokens[spec_index].group()).replace("\\", "/").rstrip("/")
        if spec.endswith("/tui.mjs"):
            spec = spec[:-len("/tui.mjs")]
        edits[spec_index] = json.dumps(spec)
    for index in sorted(edits, reverse=True):
        token = tokens[index]
        text = text[:token.start()] + edits[index] + text[token.end():]
    parse_jsonc(text)
    return text


def add_tui_plugin(text):
    data, tokens = parse_jsonc(text)
    entries = data.get("plugins", [])
    if not isinstance(entries, list):
        raise ValueError("CLI plugins field must be an array")
    for entry in entries:
        if is_tui_plugin(entry):
            return edit_tui_plugins(text)
    if "plugins" not in data:
        return append_value(text, tokens, len(tokens) - 1,
                            '"plugins": [' + json.dumps(TUI_SPEC) + ']', newline=True)
    depth = 0
    for i, token in enumerate(tokens):
        value = token.group()
        if depth == 1 and value.startswith('"') and json.loads(value) == "plugins" and tokens[i + 1].group() == ":":
            start = i + 2
            if tokens[start].group() != "[":
                raise ValueError("CLI plugins field must be an array")
            level = 1
            for close in range(start + 1, len(tokens)):
                if tokens[close].group() == "[":
                    level += 1
                elif tokens[close].group() == "]":
                    level -= 1
                    if level == 0:
                        return append_value(text, tokens, close, json.dumps(TUI_SPEC))
        if value in ("{", "["):
            depth += 1
        elif value in ("}", "]"):
            depth -= 1
    raise ValueError("Cannot locate top-level CLI plugins array")


def default_config_dir():
    override = os.environ.get("OPENCODE_CONFIG_DIR")
    if override:
        return Path(override).expanduser()
    return Path(os.environ.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))) / "opencode"


def object_member(tokens, start, name):
    """Locate a direct object's member value and closing brace, ignoring children."""
    depth = 0
    matches = []
    for i in range(start, len(tokens)):
        value = tokens[i].group()
        if (depth == 1 and value.startswith('"') and json.loads(value) == name
                and tokens[i + 1].group() == ":"):
            matches.append(i + 2)
        if value in ("{", "["):
            depth += 1
        elif value in ("}", "]"):
            depth -= 1
            if depth == 0:
                if len(matches) > 1:
                    raise ValueError(f"Duplicate configuration key: {name}")
                return (matches[0] if matches else None), i
    raise ValueError("Cannot locate configuration object")


def disable_location_idle_timeout(text):
    """Patch only the documented server setting, preserving JSONC trivia."""
    data, tokens = parse_jsonc(text)
    experimental, close = object_member(tokens, 0, "experimental")
    if experimental is None:
        return append_value(text, tokens, close,
                            '"experimental": {"location_idle_timeout": false}', newline=True)
    if not isinstance(data["experimental"], dict):
        raise ValueError("Server experimental field must be an object")
    timeout, close = object_member(tokens, experimental, "location_idle_timeout")
    if timeout is None:
        return append_value(text, tokens, close, '"location_idle_timeout": false')
    value = data["experimental"]["location_idle_timeout"]
    if value is False:
        return text
    if not isinstance(value, str):
        raise ValueError("Server location_idle_timeout must be a duration string or false")
    token = tokens[timeout]
    return text[:token.start()] + "false" + text[token.end():]


def server_config_file(config_dir):
    for name in ("opencode.jsonc", "opencode.json"):
        path = config_dir / name
        if path.exists():
            return path
    return config_dir / "opencode.jsonc"


def payload():
    files = {f"quota-continue/{name}": (ROOT / "src" / name).read_bytes()
             for name in ("core.mjs", "defaults.mjs", "server.mjs", "tui.mjs", "rpc.mjs", "usage.mjs")}
    files["plugins/codex-quota-continue.js"] = SHIM.encode()
    files["commands/quota-continue.md"] = (ROOT / "commands/quota-continue.md").read_bytes()
    return files


LEGACY_PROMPTS = {
    "Continue the unfinished task from where the usage limit interrupted it. Check the existing work and task list first, avoid repeating completed actions, and stop when the requested task is complete.",
}

def install(config_dir, check=False):
    config_dir = Path(config_dir).expanduser().resolve()
    files = payload()
    defaults = (ROOT / "settings.example.json").read_bytes()
    json.loads(defaults)
    settings = config_dir / "quota-continue/settings.json"
    if settings.exists():
        value = json.loads(settings.read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            raise ValueError("Installed settings.json must be an object")
        # Upgrade an untouched previous default prompt; custom prompts are kept.
        if value.get("prompt") in LEGACY_PROMPTS and not check:
            value["prompt"] = json.loads(defaults)["prompt"]
            files["quota-continue/settings.json"] = (json.dumps(value, indent=2) + "\n").encode()
    elif not check:
        files["quota-continue/settings.json"] = defaults

    tui_file = config_dir / "cli.json"
    text = tui_file.read_text(encoding="utf-8") if tui_file.exists() else '{\n  "$schema": "https://opencode.ai/v2/cli.json"\n}\n'
    updated = add_tui_plugin(text)
    parse_jsonc(updated)
    server_file = server_config_file(config_dir)
    server_text = (server_file.read_text(encoding="utf-8") if server_file.exists()
                   else '{\n  "$schema": "https://opencode.ai/config.json"\n}\n')
    server_updated = disable_location_idle_timeout(server_text)
    parse_jsonc(server_updated)
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    manifest = {"name": "opencode-codex-quota-continue", "version": version,
                "files": {name: hashlib.sha256(content).hexdigest() for name, content in payload().items()}}
    files["quota-continue/install-manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode()
    if not check:
        files[tui_file.name] = updated.encode()
        files[server_file.name] = server_updated.encode()
    if check:
        errors = [name for name, content in files.items()
                  if not (config_dir / name).is_file() or (config_dir / name).read_bytes() != content]
        if not settings.exists():
            errors.append("quota-continue/settings.json")
        if not tui_file.exists() or updated != text:
            errors.append(f"{tui_file.name} (TUI registration)")
        if not server_file.exists() or server_updated != server_text:
            errors.append(f"{server_file.name} (experimental.location_idle_timeout must be false)")
        if errors:
            print("Missing or outdated installation: " + ", ".join(errors))
            return False
        print(f"Installation matches this checkout: {config_dir}")
        return True

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    backups = config_dir / ".quota-continue-backups" / stamp
    changed = 0
    backed_up = 0
    for name, content in files.items():
        destination = config_dir / name
        if destination.exists() and destination.read_bytes() == content:
            continue
        if destination.exists():
            backup = backups / name
            backup.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(destination, backup)
            backed_up += 1
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(content)
        changed += 1
    print(f"Installed in {config_dir} ({changed} changed files; existing settings preserved).")
    if backed_up:
        print(f"Backups of {backed_up} replaced files: {backups}")
    print("OpenCode reloads configuration automatically; use /auto-continue-on in the desired session.")
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config-dir", type=Path, default=default_config_dir())
    parser.add_argument("--check", action="store_true", help="Verify the installation without changing files")
    args = parser.parse_args()
    try:
        return 0 if install(args.config_dir, check=args.check) else 1
    except (OSError, ValueError) as error:
        print(f"Installation failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
