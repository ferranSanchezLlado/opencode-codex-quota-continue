"""Verify installed controls against OpenCode without invoking a model."""
import base64
import json
import os
import socket
import subprocess
import time
import urllib.error
import urllib.request


with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]

environment = dict(os.environ)
environment.pop("OPENCODE_SERVER_PASSWORD", None)
process = subprocess.Popen(
    ["opencode", "serve", "--hostname", "127.0.0.1", "--port", str(port)],
    stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=environment,
)
base = f"http://127.0.0.1:{port}"
session_id = None
# OpenCode 2.3+ prints a generated password and requires Basic auth.
auth = {}
for _ in range(2):
    line = process.stdout.readline().decode()
    if line.startswith("server password "):
        token = base64.b64encode(f"opencode:{line.split()[-1]}".encode()).decode()
        auth = {"Authorization": f"Basic {token}"}


def request(path, body=None, method=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={"Content-Type": "application/json", **auth,
                                          "x-opencode-directory": os.getcwd()})
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            payload = response.read()
            return json.loads(payload) if payload else None
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"{method or ('POST' if body is not None else 'GET')} {path}: HTTP {error.code} {error.read()[:500]!r}") from None


try:
    for _ in range(100):
        if process.poll() is not None:
            raise RuntimeError("OpenCode server exited early")
        try:
            request("/api/info")
            break
        except (OSError, urllib.error.URLError):
            time.sleep(0.1)
    else:
        raise RuntimeError("OpenCode server did not become ready")

    command_list = request("/api/command")["data"]
    control_commands = {"auto-continue-on", "auto-continue-off", "auto-continue-status"}
    assert not control_commands & {item["name"] for item in command_list}, "Duplicate server/TUI controls"
    # Plugins load lazily per location; wait until the RPC is registered.
    for _ in range(100):
        if any(item["id"] == "codex-quota-continue" and item["state"]["status"] == "active"
               for item in request("/api/plugin")["data"]):
            break
        time.sleep(0.2)
    session = request("/api/session", {"title": "Quota controls smoke test"})["data"]
    session_id = session["id"]
    for action in ("status", "on", "status", "off", "status"):
        result = request("/api/rpc/codex-quota-continue/control", {
            "input": {"sessionID": session_id, "action": action},
        })
        assert isinstance(result["output"]["text"], str), result
    messages = request(f"/api/session/{session_id}/context")["data"]
    assert messages == [], messages
    print("Live OpenCode V2 smoke test passed: controls registered and executed with zero model turns.")
finally:
    if session_id:
        request(f"/api/session/{session_id}", method="DELETE")
    process.terminate()
    try:
        stdout, stderr = process.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        stdout, stderr = process.communicate()
    if process.returncode not in (0, -15):
        print(stderr.decode(errors="replace"))
