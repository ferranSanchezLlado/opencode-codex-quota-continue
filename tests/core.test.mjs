import test from "node:test"
import assert from "node:assert/strict"
import { createQuotaContinue, isQuotaError, retryDelay } from "../src/core.mjs"
import { formatUsage, readUsage, usageBlock } from "../src/usage.mjs"

const v1Quota = (data = {}) => ({ name: "APIError", data: { message: "You have hit your usage limit", statusCode: 429, ...data } })
const v2Quota = (data = {}) => ({ type: "ApiError", message: "You have hit your usage limit", status: 429, ...data })
const now = Date.parse("2026-10-03T12:00:00Z")

test("reset extraction supports V1 and V2 error envelopes", () => {
  assert.equal(retryDelay(v1Quota(), {}, now), 600_000)
  assert.equal(retryDelay(v1Quota({ responseHeaders: { "Retry-After": "3600" } }), {}, now), 3_615_000)
  assert.equal(retryDelay(v1Quota({ message: "Try again in 45 minutes." }), {}, now), 2_715_000)
  assert.equal(retryDelay(v2Quota({ response: { body: '{"error":{"resets_in_seconds":7200}}' } }), {}, now), 7_215_000)
  assert.equal(retryDelay(v2Quota({ message: "Usage limit resets at 2026-10-03T14:00:00Z" }), {}, now), 7_215_000)
  assert.equal(isQuotaError(v1Quota()), true)
  assert.equal(isQuotaError(v2Quota()), true)
  assert.equal(isQuotaError({ type: "MessageAbortedError", message: "usage limit", status: 429 }), false)
  assert.equal(isQuotaError(v2Quota({ message: "insufficient_quota" })), false)
})

test("observed Codex error waits for exhausted primary window, not unused weekly window", () => {
  const occurredAt = Date.parse("2026-10-03T13:25:40.569Z")
  const observed = v1Quota({
    responseHeaders: {
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-reset-after-seconds": "12612",
      "x-codex-secondary-used-percent": "77",
      "x-codex-secondary-reset-after-seconds": "516363",
    },
    responseBody: '{"error":{"type":"usage_limit_reached","resets_in_seconds":12611}}',
  })
  assert.equal(retryDelay(observed, {}, occurredAt), 12_627_000)
  observed.data.responseHeaders["x-codex-secondary-used-percent"] = "100"
  assert.equal(retryDelay(observed, {}, occurredAt), 516_378_000)
})

const flush = () => new Promise(setImmediate)
function deferred() {
  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}

function harness(saved = new Map(), options = {}) {
  let now = options.now ?? 100000
  const timers = new Map(), hooks = new Map(), prompts = [], events = []
  let wake, subscriptions = 0
  let count = 0
  const error = { type: "RateLimit", status: 429, message: "Usage limit reached", retryAfterMs: 2000 }
  const messages = [{ id: "m1", type: "idle", outcome: "failed", error, time: { created: now } }]
  const session = options.session ?? { id: "s1", model: { providerID: "openai" }, location: { directory: "/test" } }
  const ctx = {
    location: options.location ?? { directory: "/test" },
    storage: {
      get: async (key) => saved.get(key),
      set: async (key, value) => saved.set(key, value),
      remove: async (key) => saved.delete(key),
      scan: async ({ prefix, after, limit }) => {
        const entries = [...saved].filter(([key]) => key.startsWith(prefix) && (!after || key > after))
          .sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ key, value }))
        return { entries: entries.slice(0, limit), next: entries.length > limit ? entries[limit - 1].key : undefined }
      },
    },
    session: {
      get: async () => session,
      list: async () => ({ data: [session], cursor: {} }),
      context: async () => messages,
      wait: async () => {},
      hook: async (name, callback) => hooks.set(name, callback),
      prompt: async (input) => {
        await hooks.get("prompt")({ ...input, prompt: { text: input.text } })
        prompts.push(input)
        messages.push({ id: `user${prompts.length}`, type: "user", time: { created: now }, metadata: input.metadata })
        return { data: { id: `inbox${prompts.length}` } }
      },
    },
    command: { transform: async () => assert.fail("RPC controls must not register duplicate server commands") },
    event: { subscribe: async function* ({ signal }) {
      subscriptions++
      const abort = () => wake?.()
      signal.addEventListener("abort", abort)
      try {
        while (!signal.aborted) {
          if (!events.length) await new Promise((resolve) => { wake = resolve })
          if (signal.aborted) break
          const event = events.shift()
          if (event instanceof Error) throw event
          if (event) yield event
        }
      } finally { signal.removeEventListener("abort", abort) }
    } },
  }
  const plugin = createQuotaContinue({ ctx, usage: options.usage, settings: { resetBufferMs: 0, prompt: "Continue", ...options.settings }, clock: {
    now: () => now,
    setTimeout: (fn, delay) => { const id = ++count; timers.set(id, { fn, delay, due: now + delay }); return id },
    clearTimeout: (id) => timers.delete(id),
  } })
  return { plugin, timers, prompts, messages, saved, error, hooks, ctx, session,
    get subscriptions() { return subscriptions },
    emit(event) { events.push(event); wake?.() },
    failure: async () => plugin.onEvent({ type: "session.execution.failed", created: now, location: session.location, data: { sessionID: "s1", error } }),
    retryTimers: () => [...timers.values()].filter((timer) => timer.delay < 600000),
    async tick() {
      const [id, timer] = [...timers.entries()].sort(([, a], [, b]) => a.due - b.due)[0]
      timers.delete(id); now = timer.due; timer.fn()
      for (const [otherID, other] of [...timers]) {
        if (other.due <= now) { timers.delete(otherID); other.fn() }
      }
      await flush()
    },
  }
}

test("V2 failed idle record resumes once at the reset deadline", async () => {
  const h = harness()
  h.messages.length = 0
  await h.plugin.setup()
  await h.plugin.control("s1", "on")
  assert.equal(h.retryTimers().length, 0)
  h.messages.push({ id: "failure1", type: "idle", outcome: "failed", error: h.error, time: { created: 100000 } })
  await h.failure()
  assert.equal(h.retryTimers().length, 1)
  assert.equal(h.retryTimers()[0].delay, 2000)
  await h.tick()
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].delivery, "queue")
  await h.plugin.dispose()
})

test("default-model failures use the actual assistant model for events and restart recovery", async () => {
  const h = harness()
  delete h.session.model
  h.messages.length = 0
  await h.plugin.setup()
  await h.plugin.control("s1", "on")
  h.messages.push(
    { id: "assistant1", type: "assistant", model: { providerID: "openai", id: "test" }, error: h.error, time: { created: 100000 } },
    { id: "idle1", type: "idle", outcome: "failed", error: h.error, time: { created: 100000 } },
  )
  await h.failure()
  assert.equal(h.retryTimers().length, 1)
  await h.plugin.dispose()
  const restored = harness(h.saved)
  delete restored.session.model
  restored.messages.splice(0, restored.messages.length, ...h.messages)
  await restored.plugin.setup()
  await restored.tick()
  assert.equal(restored.prompts.length, 1)
  await restored.plugin.dispose()
})

test("explicit stop cancels continuation and survives reload", async () => {
  const h = harness()
  await h.plugin.setup(); await h.plugin.control("s1", "on")
  await h.plugin.onEvent({ type: "session.execution.interrupted", data: { sessionID: "s1", reason: "user" } })
  assert.equal(h.retryTimers().length, 0)
  await h.plugin.dispose()
  const restored = harness(h.saved)
  await restored.plugin.setup()
  assert.equal(await restored.plugin.control("s1", "status"), "OFF")
  assert.equal(restored.retryTimers().length, 0)
  await restored.plugin.dispose()
})

test("enabled failed session is re-armed after reload; new user input cancels it", async () => {
  const h = harness(new Map([["session/s1", true]]))
  await h.plugin.setup()
  assert.equal(h.retryTimers().length, 1)
  await h.hooks.get("prompt")({ sessionID: "s1", prompt: { text: "New task" } })
  assert.equal(h.retryTimers().length, 0)
  await h.plugin.dispose()
})

test("location includes workspaceID for recovery and events", async () => {
  const h = harness(new Map([["session/s1", true]]), { location: { directory: "/test", workspaceID: "A" } })
  h.session.location.workspaceID = "B"
  await h.plugin.setup()
  await h.failure()
  assert.equal(h.retryTimers().length, 0)
  await assert.rejects(h.plugin.control("s1", "on"), /another location/)
  await h.plugin.dispose()
})

test("a moved session reads durable OFF instead of a stale location preference", async () => {
  const saved = new Map([["session/s1", true]])
  const a = harness(saved)
  const b = harness(saved, { location: { directory: "/other" }, session: a.session })
  await a.plugin.setup(); await b.plugin.setup()
  await a.plugin.control("s1", "off")
  a.session.location = { directory: "/other" }
  await b.failure()
  assert.equal(await b.plugin.control("s1", "status"), "OFF")
  assert.equal(b.retryTimers().length, 0)
  await a.plugin.dispose(); await b.plugin.dispose()
})

test("concurrent controls serialize writes and last invocation wins", async () => {
  const h = harness(), gate = deferred(), writes = []
  await h.plugin.setup()
  h.ctx.storage.set = async (key, value) => {
    if (key === "session/s1") { writes.push(value); if (value) await gate.promise }
    h.saved.set(key, value)
  }
  const on = h.plugin.control("s1", "on")
  const off = h.plugin.control("s1", "off")
  await flush()
  assert.deepEqual(writes, [true])
  gate.resolve()
  await Promise.all([on, off])
  assert.deepEqual(writes, [true, false])
  assert.equal(h.saved.get("session/s1"), false)
  assert.equal(h.retryTimers().length, 0)
  await h.plugin.dispose()
})

test("new input invalidates in-flight rejection and suppresses recovery of the old failure", async () => {
  const h = harness(new Map([["session/s1", true]])), gate = deferred()
  await h.plugin.setup()
  h.ctx.session.prompt = () => gate.promise
  await h.tick()
  await h.hooks.get("prompt")({ sessionID: "s1", metadata: {} })
  gate.reject(new Error("admission failed"))
  await flush()
  assert.equal(h.retryTimers().length, 0)
  await h.tick() // periodic reconciliation must not undo cancellation
  assert.equal(h.retryTimers().length, 0)
  await h.plugin.dispose()
  const restored = harness(h.saved)
  await restored.plugin.setup()
  assert.equal(restored.retryTimers().length, 0)
  await restored.plugin.dispose()
})

test("OFF during admission reports the supported cancellation boundary", async () => {
  const h = harness(new Map([["session/s1", true]])), gate = deferred()
  await h.plugin.setup()
  h.ctx.session.prompt = () => gate.promise
  await h.tick()
  assert.match(await h.plugin.control("s1", "off"), /submitted continuation may still run/)
  gate.resolve({ data: { id: "inbox1" } })
  await flush()
  assert.equal(h.retryTimers().length, 0)
  await h.plugin.dispose()
})

test("cancellation while waiting prevents admission", async () => {
  const h = harness(new Map([["session/s1", true]])), gate = deferred()
  await h.plugin.setup()
  h.ctx.session.wait = () => gate.promise
  await h.tick()
  await h.plugin.control("s1", "off")
  gate.resolve(); await flush()
  assert.equal(h.prompts.length, 0)
  await h.plugin.dispose()
})

test("default-enabled failures persist tracking and recover without explicit ON", async () => {
  const h = harness(new Map(), { settings: { defaultSessionEnabled: true } })
  await h.plugin.setup()
  assert.equal(h.saved.get("tracked/s1"), true)
  assert.equal(h.saved.has("session/s1"), false)
  await h.plugin.dispose()
  const restored = harness(h.saved, { settings: { defaultSessionEnabled: true } })
  await restored.plugin.setup()
  await restored.tick()
  assert.equal(restored.prompts.length, 1)
  await restored.plugin.dispose()
})

test("transient recovery reads retry, confirmed deletion removes durable keys", async () => {
  const h = harness(new Map([["session/s1", true]]))
  const context = h.ctx.session.context
  h.ctx.session.context = async () => { throw new Error("temporary read failure") }
  await h.plugin.setup()
  h.ctx.session.context = context
  await h.tick()
  assert.equal(h.retryTimers().length, 1)
  await h.tick()
  assert.equal(h.prompts.length, 1)
  await h.plugin.onEvent({ type: "session.deleted", data: { sessionID: "s1" } })
  assert.equal(h.saved.size, 0)
  await h.plugin.dispose()
})

test("subscription starts before recovery and reconnect reconciles missed failures", async () => {
  const h = harness(new Map([["session/s1", true]]))
  h.messages.length = 0
  const context = h.ctx.session.context
  h.ctx.session.context = async () => { assert.ok(h.subscriptions > 0); return context() }
  await h.plugin.setup()
  h.emit(new Error("stream disconnected"))
  await flush()
  h.messages.push({ id: "failed2", type: "idle", outcome: "failed", error: h.error, time: { created: 100000 } })
  await h.tick() // reconnect and reconcile
  assert.equal(h.subscriptions, 2)
  assert.equal(h.retryTimers().length, 1)
  await h.tick()
  assert.equal(h.prompts.length, 1)
  await h.plugin.dispose()
  assert.equal(h.timers.size, 0)
})

test("periodic reconciliation closes the subscription attach gap", async () => {
  const h = harness(new Map([["session/s1", true]]))
  h.messages.length = 0
  await h.plugin.setup()
  h.messages.push({ id: "missed", type: "idle", outcome: "failed", error: h.error, time: { created: 100000 } })
  await h.tick()
  assert.equal(h.retryTimers().length, 1)
  await h.tick()
  assert.equal(h.prompts.length, 1)
  await h.plugin.dispose()
})

test("repeated quota failure during admission schedules a fresh continuation", async () => {
  const h = harness(new Map([["session/s1", true]])), gate = deferred()
  await h.plugin.setup()
  h.ctx.session.prompt = () => gate.promise
  await h.tick()
  h.messages.push({ id: "failed2", type: "idle", outcome: "failed", error: h.error, time: { created: 102000 } })
  await h.failure()
  gate.resolve(); await flush()
  assert.equal(h.retryTimers().length, 1)
  await h.plugin.dispose()
})

test("disabled interface is stable and invalid configuration is rejected", async () => {
  const disabled = createQuotaContinue({ ctx: {}, settings: { enabled: false } })
  await disabled.setup()
  assert.match(await disabled.control("s1", "on"), /globally disabled/)
  await disabled.dispose()
  for (const settings of [{ resetBufferMs: "bad" }, { resetBufferMs: -1 }, { fallbackIntervalMs: 0 }, { providers: "openai" }, { prompt: "" }, { defaultSessionEnabled: "true" }]) {
    assert.throws(() => createQuotaContinue({ ctx: {}, settings }), /Invalid quota-continue/)
  }
})

test("a non-exhausted weekly window does not delay the five-hour reset", () => {
  assert.equal(retryDelay({ responseHeaders: {
    "x-codex-primary-used-percent": "100", "x-codex-primary-reset-after-seconds": "60",
    "x-codex-secondary-used-percent": "10", "x-codex-secondary-reset-after-seconds": "604800",
  } }, { resetBufferMs: 0 }), 60000)
})

test("usage formats remaining percent and reports missing values honestly", () => {
  const text = formatUsage({ plan_type: "team", rate_limit: { primary_window: { used_percent: 44, limit_window_seconds: 18000, reset_after_seconds: 3600 } } }, 100000)
  assert.match(text, /44% used · 56% remaining/)
  assert.match(text, /in 1h 0m/)
  assert.match(formatUsage({}), /No usage windows/)
})

test("usage uses OAuth only and sanitizes HTTP errors", async () => {
  const ctx = { integration: { connection: { active: async () => ({}), resolve: async () => ({ type: "oauth", access: "secret" }) } } }
  const text = await readUsage(ctx, async (url, options) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage")
    assert.equal(options.headers.Authorization, "Bearer secret")
    return new Response("sensitive body", { status: 401 })
  })
  assert.match(text, /Reconnect/)
  assert.doesNotMatch(text, /secret|sensitive/)
})

// Preserve the source suite's additional behavioral coverage with V2 execution
// events and RPC controls, rather than the removed legacy command registrations.
test("duplicate execution failures produce one automatic queued continuation", async () => {
  const h = harness(new Map([["session/s1", true]]))
  await h.plugin.setup()
  await h.failure(); await h.failure()
  assert.equal(h.retryTimers().length, 1)
  assert.equal(h.prompts.length, 0)
  await h.tick()
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].sessionID, "s1")
  assert.equal(h.prompts[0].delivery, "queue")
  assert.equal(h.prompts[0].metadata["codex-quota-continue"].automatic, true)
  assert.equal(h.retryTimers().length, 0)
  await h.plugin.dispose()
})

test("wait failure retries without spending a model request", async () => {
  const h = harness(new Map([["session/s1", true]]))
  await h.plugin.setup()
  h.ctx.session.wait = async () => { throw new Error("wait failed") }
  await h.tick()
  assert.equal(h.prompts.length, 0)
  assert.ok([...h.timers.values()].some((timer) => timer.due === 702000))
  h.ctx.session.wait = async () => {}
  await h.tick() // periodic reconciliation
  await h.tick() // retry
  assert.equal(h.prompts.length, 1)
  await h.plugin.dispose()
})

test("normal completion, deletion and disposal cancel continuation timers", async () => {
  for (const kind of ["complete", "delete", "dispose"]) {
    const h = harness(new Map([["session/s1", true]]))
    await h.plugin.setup()
    if (kind === "complete") {
      h.messages.push({ id: "done", type: "idle", outcome: "succeeded", time: { created: 100001 } })
      await h.plugin.onEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
    }
    if (kind === "delete") await h.plugin.onEvent({ type: "session.deleted", data: { sessionID: "s1" } })
    if (kind === "dispose") await h.plugin.dispose()
    assert.equal(h.retryTimers().length, 0, kind)
    if (kind !== "dispose") await h.tick()
    assert.equal(h.prompts.length, 0, kind)
    await h.plugin.dispose()
    assert.equal(h.timers.size, 0, kind)
  }
})

test("explicit stop ignores late failures and new input until explicitly enabled", async () => {
  const h = harness(new Map([["session/s1", true]]))
  await h.plugin.setup()
  await h.plugin.onEvent({ type: "session.execution.interrupted", data: { sessionID: "s1", reason: "user" } })
  await h.failure()
  await h.hooks.get("prompt")({ sessionID: "s1", prompt: { text: "hello" } })
  await h.failure()
  assert.equal(h.retryTimers().length, 0)
  assert.equal(await h.plugin.control("s1", "status"), "OFF")
  await h.plugin.control("s1", "on")
  await h.tick()
  assert.equal(h.prompts.length, 1)
  await h.plugin.dispose()
})

test("session controls opt in independently and inspect existing quota history", async () => {
  const h = harness()
  h.ctx.session.get = async ({ sessionID }) => ({ ...h.session, id: sessionID })
  await h.plugin.setup()
  await h.failure()
  assert.equal(h.retryTimers().length, 0)
  await h.plugin.control("s1", "on")
  assert.equal(await h.plugin.control("s2", "status"), "OFF")
  await h.plugin.control("s2", "on")
  await h.plugin.control("s1", "off")
  assert.equal(h.retryTimers().length, 1)
  await h.tick()
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].sessionID, "s2")
  await h.plugin.dispose()
})

test("completed or non-OpenAI context is not resumed by a pending timer", async () => {
  for (const replacement of [
    { id: "a2", type: "idle", outcome: "succeeded", time: { created: 100001 } },
    { id: "a2", type: "assistant", model: { providerID: "anthropic", id: "claude" }, time: { created: 100001 }, error: v2Quota(), content: [] },
  ]) {
    const h = harness(new Map([["session/s1", true]]))
    await h.plugin.setup()
    h.messages.splice(0, h.messages.length, replacement)
    await h.tick()
    assert.equal(h.prompts.length, 0)
    assert.equal(h.retryTimers().length, 0)
    await h.plugin.dispose()
  }
})

// Synthetic usage windows allow deterministic testing without a Codex account.
const usagePayload = ({ fiveHour, weekly, credits, nowSeconds = 100 }) => ({
  plan_type: "plus",
  rate_limit: {
    allowed: !(fiveHour >= 100 || weekly >= 100),
    limit_reached: fiveHour >= 100 || weekly >= 100,
    primary_window: { used_percent: fiveHour, limit_window_seconds: 18000, reset_at: nowSeconds + 3600 },
    secondary_window: { used_percent: weekly, limit_window_seconds: 604800, reset_at: nowSeconds + 3 * 86400 },
  },
  ...(credits ? { credits } : {}),
})

test("usage check reports the weekly window before the five-hour window", () => {
  const now = 100_000
  const weekly = usageBlock(usagePayload({ fiveHour: 0, weekly: 100 }), now)
  assert.equal(weekly.blocked, true)
  assert.equal(weekly.window, "weekly")
  assert.equal(weekly.resetAt, (100 + 3 * 86400) * 1000)
  const both = usageBlock(usagePayload({ fiveHour: 100, weekly: 100 }), now)
  assert.equal(both.window, "weekly")
  const fiveHour = usageBlock(usagePayload({ fiveHour: 100, weekly: 40 }), now)
  assert.equal(fiveHour.window, "5-hour")
  assert.equal(fiveHour.resetAt, 3_700_000)
  assert.equal(usageBlock(usagePayload({ fiveHour: 20, weekly: 40 }), now).blocked, false)
  assert.equal(usageBlock(usagePayload({ fiveHour: 0, weekly: 100, credits: { has_credits: true, balance: "12" } }), now).blocked, false)
  assert.equal(usageBlock({}, now).known, false)
  assert.match(formatUsage(usagePayload({ fiveHour: 0, weekly: 100 }), now), /Blocked by the weekly window/)
})

test("weekly block is polled until a manual reset is confirmed", async () => {
  let block = usageBlock(usagePayload({ fiveHour: 0, weekly: 100 }), 100_000)
  const h = harness(new Map([["session/s1", true]]), { usage: async () => block })
  await h.plugin.setup()
  assert.equal(h.retryTimers()[0].delay, 60_000)
  assert.match(await h.plugin.control("s1", "status"), /weekly limit reached/)
  await h.tick()
  block = usageBlock({ rate_limit: {} })
  await h.tick()
  assert.equal(h.prompts.length, 0)
  block = usageBlock(usagePayload({ fiveHour: 0, weekly: 0 }), 100_000)
  await h.tick()
  assert.equal(h.prompts.length, 1)
  await h.plugin.dispose()
})

test("a still-exhausted window postpones the continuation instead of prompting", async () => {
  let block = { known: true, blocked: false }
  const h = harness(new Map([["session/s1", true]]), { usage: async () => block })
  await h.plugin.setup()
  assert.equal(h.retryTimers()[0].delay, 2000)
  block = { known: true, blocked: true, window: "weekly", resetAt: 500_000 }
  await h.tick()
  assert.equal(h.prompts.length, 0)
  assert.equal(h.retryTimers()[0].delay, 60_000)
  block = { known: true, blocked: false }
  while (!h.prompts.length) await h.tick()
  assert.equal(h.prompts.length, 1)
  await h.plugin.dispose()
})

test("usage check failures fall back to error reset information", async () => {
  const h = harness(new Map([["session/s1", true]]), { usage: async () => { throw new Error("offline") } })
  await h.plugin.setup()
  assert.equal(h.retryTimers()[0].delay, 2000)
  await h.tick()
  assert.equal(h.prompts.length, 1)
  await h.plugin.dispose()
})
