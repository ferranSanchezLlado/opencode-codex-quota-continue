"""Verify the installed slash-command menu in a temporary terminal session."""
import fcntl
import os
import pty
import select
import struct
import subprocess
import termios
import time

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
process = subprocess.Popen(["opencode"], stdin=slave, stdout=slave, stderr=slave,
                           env={**os.environ, "TERM": "xterm-256color"})
os.close(slave)
chunks = []


def drain(seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if select.select([master], [], [], 0.1)[0]:
            try:
                data = os.read(master, 65536)
            except OSError:
                break
            if not data:
                break
            chunks.append(data)


try:
    drain(5)
    os.write(master, b"/auto-continue")
    drain(1)
    os.write(master, b"\r")
    drain(2)
    output = b"".join(chunks).decode(errors="replace")
    assert "Enable automatic quota continuation" in output, output[-12000:]
    assert "Disable and cancel scheduled retry" in output, output[-12000:]
    assert "Show status and next retry" in output, output[-12000:]
    assert "failed to initialize cli plugin" not in output.lower()
    print("Live OpenCode V2 CLI smoke test passed: /auto-continue opens the on/off/status menu.")
finally:
    process.terminate()
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
    os.close(master)
