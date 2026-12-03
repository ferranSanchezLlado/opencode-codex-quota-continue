import test from "node:test"
import assert from "node:assert/strict"
import { createQuotaContinue, isQuotaError, retryDelay } from "../src/core.mjs"

// Shape observed in OpenCode 2.3.2's session_message table: headers live in the body JSON.
const storedQuota = ({ window, primary, secondary, resetsIn, now }) => ({
  type: "provider.quota",
  message: "The usage limit has been reached",
  response: { body: JSON.stringify({
    type: "error",
    error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "team",
      resets_at: Math.floor(now / 1000) + resetsIn, limit_window_minutes: window, resets_in_seconds: resetsIn },
    status_code: 429,
    headers: {
      "X-Codex-Primary-Used-Percent": String(primary), "X-Codex-Primary-Window-Minutes": "300",
      "X-Codex-Primary-Reset-After-Seconds": String(window === 300 ? resetsIn : 3000),
      "X-Codex-Secondary-Used-Percent": String(secondary), "X-Codex-Secondary-Window-Minutes": "10080",
      "X-Codex-Secondary-Reset-After-Seconds": String(window === 10080 ? resetsIn : 400000),
      "X-Codex-Rate-Limit-Reached-Type": "workspace_member_credits_depleted",
    },
  }) },
})

test("stored V2 weekly error waits for the weekly reset although the 5-hour window is at 9%", () => {
  const now = Date.parse("2026-11-25T08:52:17Z")
  const error = storedQuota({ window: 10080, primary: 9, secondary: 100, resetsIn: 170416, now })
  assert.equal(isQuotaError(error), true)
  assert.equal(retryDelay(error, { resetBufferMs: 0 }, now), 170_416_000)
  const fiveHour = storedQuota({ window: 300, primary: 100, secondary: 99, resetsIn: 7200, now })
  assert.equal(retryDelay(fiveHour, { resetBufferMs: 0 }, now), 7_200_000)
})

function world(saved = new Map(), settings = {}) {
  let now = 100_000, count = 0
  const timers = new Map(), hooks = new Map(), prompts = []
  const error = { type: "provider.quota", message: "The usage limit has been reached", retryAfterMs: 2000 }
  const location = { directory: "/test" }
  const sessions = {
    parent: { id: "parent", title: "Parent", location },
    child: { id: "child", parentID: "parent", title: "Audit fields", location },
    done: { id: "done", parentID: "parent", title: "Finished child", location },
  }
  const failed = (id) => [
    { id: `${id}-a`, type: "assistant", agent: "explore", model: { providerID: "openai" }, error, time: { created: now } },
    { id: `${id}-idle`, type: "idle", outcome: "failed", error, time: { created: now } },
  ]
  const messages = {
    parent: failed("parent"), child: failed("child"),
    done: [{ id: "done-idle", type: "idle", outcome: "succeeded", time: { created: now } }],
  }
  const ctx = {
    location,
    storage: {
      get: async (key) => saved.get(key), set: async (key, value) => saved.set(key, value),
      remove: async (key) => saved.delete(key), scan: async ({ prefix }) => ({
        entries: [...saved].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    session: {
      get: async ({ sessionID }) => sessions[sessionID],
      list: async ({ parentID }) => ({ data: Object.values(sessions).filter((s) => parentID === undefined || s.parentID === parentID), cursor: {} }),
      context: async ({ sessionID }) => messages[sessionID],
      wait: async () => {},
      hook: async (name, callback) => hooks.set(name, callback),
      prompt: async (input) => { prompts.push(input); messages[input.sessionID].push({ id: `u${prompts.length}`, type: "user", time: { created: now } }) },
    },
    event: { subscribe: async function* ({ signal }) { await new Promise((resolve) => signal.addEventListener("abort", resolve)) } },
  }
  const plugin = createQuotaContinue({ ctx, settings: { resetBufferMs: 0, prompt: "Continue", ...settings }, clock: {
    now: () => now,
    setTimeout: (fn, delay) => { const id = ++count; timers.set(id, { fn, delay, due: now + delay }); return id },
    clearTimeout: (id) => timers.delete(id),
  } })
  const flush = () => new Promise(setImmediate)
  return { plugin, prompts, hooks, messages, saved, timers, get now() { return now },
    fail: (id) => plugin.onEvent({ type: "session.execution.failed", created: now, location, data: { sessionID: id, error } }),
    retries: () => [...timers.values()].filter((t) => t.delay < 600_000),
    async tick() {
      const [id, timer] = [...timers.entries()].sort(([, a], [, b]) => a.due - b.due)[0]
      timers.delete(id); now = timer.due; timer.fn()
      for (let i = 0; i < 5; i++) await flush()
    },
  }
}

test("subagent sessions inherit ON, resume first, and the parent is told to wait for them", async () => {
  const w = world(new Map([["session/parent", true]]))
  await w.plugin.setup()
  await w.fail("child")
  assert.equal(w.retries().length, 2, "parent and child are both scheduled")
  while (w.prompts.length < 2) await w.tick()
  assert.equal(w.prompts[0].sessionID, "child", "the child resumes before the parent")
  assert.equal(w.prompts[1].sessionID, "parent")
  assert.match(w.prompts[1].text, /^Continue\n\n/)
  assert.match(w.prompts[1].text, /"child".*being resumed automatically/)
  assert.doesNotMatch(w.prompts[1].text, /"done"/)
  assert.match(w.prompts[0].text, /^Continue$/)
  await w.plugin.dispose()
})

test("unfinished children that are not auto-resumed are listed with a resume instruction", async () => {
  const w = world(new Map([["session/parent", true], ["session/child", false]]))
  await w.plugin.setup()
  await w.fail("child")
  while (!w.prompts.length) await w.tick()
  assert.equal(w.prompts.length, 1)
  assert.match(w.prompts[0].text, /"child" \(agent: explore\) "Audit fields": is unfinished\. Resume it by calling the subagent tool with this sessionID/)
  await w.plugin.dispose()
})

test("context hook injects guidance into later requests of an interrupted parent", async () => {
  const w = world(new Map([["session/parent", true], ["session/child", false]]))
  await w.plugin.setup()
  await w.fail("child")
  const event = { sessionID: "parent", system: [] }
  await w.hooks.get("context")(event)
  assert.equal(event.system.length, 1)
  assert.match(event.system[0].text, /resume the existing child sessions/)
  const other = { sessionID: "done", system: [] }
  await w.hooks.get("context")(other)
  assert.equal(other.system.length, 0)
  await w.plugin.dispose()
})

test("turning the parent OFF cancels its children's pending continuations", async () => {
  const w = world(new Map([["session/parent", true]]))
  await w.plugin.setup()
  await w.fail("child")
  await w.plugin.control("parent", "off")
  assert.equal(w.retries().length, 0)
  await w.plugin.dispose()
})

test("resumeSubagents=false keeps children independent", async () => {
  const w = world(new Map([["session/parent", true]]), { resumeSubagents: false })
  await w.plugin.setup()
  await w.fail("child")
  assert.equal(w.retries().length, 1, "only the explicitly enabled parent is scheduled")
  while (!w.prompts.length) await w.tick()
  assert.equal(w.prompts[0].text, "Continue")
  assert.equal(w.hooks.has("context"), false)
  assert.throws(() => createQuotaContinue({ ctx: {}, settings: { resumeSubagents: "yes" } }), /Invalid/)
  await w.plugin.dispose()
})

test("children that failed before a later successful parent turn are not listed", async () => {
  const w = world(new Map([["session/parent", true], ["session/child", false]]))
  w.messages.parent.unshift({ id: "old", type: "idle", outcome: "succeeded", time: { created: 50_000 } })
  w.messages.parent.splice(1, 0, { id: "later", type: "idle", outcome: "succeeded", time: { created: 200_000 } })
  await w.plugin.setup()
  while (!w.prompts.length) await w.tick()
  assert.equal(w.prompts[0].text, "Continue")
  await w.plugin.dispose()
})
