---
description: Manually resume work interrupted by a Codex usage limit
subagent: false
---

Continue the unfinished task from where the usage limit interrupted it. Check existing work and the task list first, avoid repeating completed actions, and stop when the requested task is complete. If subagents were interrupted (a `<subagent ... state="error">` or `state="cancelled"` report), resume each one by calling the subagent tool with its existing sessionID and a prompt asking it to continue where it stopped; do not start new subagents for the same work or redo their work yourself.
