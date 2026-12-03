// Provider quota detection and per-session continuation scheduling.
const MARKER = "codex-quota-continue"
const TEN_MINUTES = 600_000
const MAX_TIMER = 2_147_000_000
// Shared by location instances: control writes must preserve invocation order.
const controls = new Map()
function serialize(id, work) {
  const task = (controls.get(id) ?? Promise.resolve()).catch(() => {}).then(work)
  controls.set(id, task)
  void task.finally(() => { if (controls.get(id) === task) controls.delete(id) }).catch(() => {})
  return task
}

export function isQuotaError(error) {
  if (!error || [error.name, error.type, error._tag].includes("MessageAbortedError")) return false
  const data = error.data ?? error
  const text = `${data.message ?? ""} ${data.responseBody ?? data.response?.body ?? ""}`
  // Exclude billing exhaustion: it needs payment, not a usage-window reset.
  if (/insufficient_quota|billing_hard_limit|billing quota/i.test(text)) return false
  if (error.type === "provider.quota") return true
  return /usage[_ -]limit[_ -]reached|usage limit|quota.{0,40}(exceeded|exhausted|reached)|reached.{0,40}(usage|quota)|rate[_ -]limit[_ -]exceeded|too many requests/i.test(text)
    || (data.statusCode ?? data.status) === 429
}

export function retryDelay(error, settings = {}, now = Date.now()) {
  const fallback = settings.fallbackIntervalMs ?? TEN_MINUTES
  const buffer = settings.resetBufferMs ?? 15_000
  const data = error?.data ?? error ?? {}
  let body
  try { body = JSON.parse(data.responseBody ?? data.response?.body ?? "{}") } catch {}
  // V2 stores provider.quota errors with the Codex headers inside the JSON body.
  const headers = Object.fromEntries(
    Object.entries({ ...(body?.headers ?? {}), ...(data.responseHeaders ?? data.response?.headers ?? {}) })
      .map(([key, value]) => [key.toLowerCase(), value]),
  )
  const delays = []
  const add = (value) => {
    if (Number.isFinite(value) && value > 0) delays.push(value)
  }
  add(data.retryAfterMs)
  const timestamp = (value) => {
    const numeric = Number(value)
    return Number.isFinite(numeric)
      ? (numeric < 1e12 ? numeric * 1000 : numeric)
      : Date.parse(value)
  }
  const duration = (text) => {
    let total = 0
    for (const match of String(text).matchAll(/(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?=\d|\b)/gi)) {
      const unit = match[2].toLowerCase()
      const factor = unit === "ms" || unit.startsWith("millisecond") ? 1
        : unit.startsWith("s") ? 1000 : unit.startsWith("m") ? 60_000
          : unit.startsWith("h") ? 3_600_000 : 86_400_000
      total += Number(match[1]) * factor
    }
    return total
  }
  if (headers["retry-after-ms"]) add(Number(headers["retry-after-ms"]))
  if (headers["retry-after"]) {
    const value = headers["retry-after"]
    add(Number.isFinite(Number(value)) ? Number(value) * 1000 : Date.parse(value) - now)
  }
  for (const [key, value] of Object.entries(headers)) {
    if (/^x-ratelimit-reset/.test(key)) {
      add(duration(value) || timestamp(value) - now)
    }
    const codex = key.match(/^(x-codex-(?:.*-)?(?:primary|secondary))-reset-(at|after-seconds)$/)
    if (!codex) continue
    const used = headers[`${codex[1]}-used-percent`]
    // Codex sends both the five-hour and weekly reset times on every 429.
    // A window below 100% is not blocking the request and must not delay it.
    // Without usage information, trust the error body or ten-minute fallback.
    if (used === undefined || !Number.isFinite(Number(used)) || Number(used) < 100) continue
    add(codex[2] === "after-seconds" ? Number(value) * 1000 : timestamp(value) - now)
  }
  const visit = (object) => {
    if (!object || typeof object !== "object") return
    for (const [key, value] of Object.entries(object)) {
      if (/^(resets_at|reset_at|reset_time|reset_timestamp)$/.test(key)) add(timestamp(value) - now)
      if (/^(resets_in_seconds|reset_after_seconds|retry_after_seconds)$/.test(key)) add(Number(value) * 1000)
      if (value && typeof value === "object") visit(value)
    }
  }
  visit(body)
  const text = `${data.message ?? ""} ${data.responseBody ?? data.response?.body ?? ""}`
  const relative = text.match(/(?:try again|retry|resets?)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b[\s,]*)+)/i)
  if (relative) add(duration(relative[1]))
  const absolute = text.match(/(?:resets?|try again)\s+(?:at|on|after)\s+(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i)
  if (absolute) add(Date.parse(absolute[1]) - now)
  // Multiple active limits must all reset; otherwise poll every ten minutes.
  return delays.length ? Math.max(1000, Math.max(...delays) + buffer) : fallback
}

export function createQuotaContinue({ ctx, settings = {}, usage, clock = {
  now: () => Date.now(), setTimeout, clearTimeout,
} }) {
  const noop = async () => {}
  if (settings.enabled === false) return {
    setup: noop, dispose: noop, schedule: noop, onEvent: noop,
    control: async () => "OFF — globally disabled",
  }
  const interval = settings.fallbackIntervalMs ?? TEN_MINUTES
  const pollInterval = settings.usagePollIntervalMs ?? 60_000
  if (!Number.isSafeInteger(pollInterval) || pollInterval < 1000) throw new Error("Invalid quota-continue usagePollIntervalMs")
  if (!Number.isFinite(interval) || interval < 1000) throw new Error("Invalid quota-continue fallbackIntervalMs")
  if (!Number.isFinite(settings.resetBufferMs ?? 15000) || (settings.resetBufferMs ?? 15000) < 0) throw new Error("Invalid quota-continue resetBufferMs")
  if (settings.providers !== undefined && (!Array.isArray(settings.providers) || settings.providers.some((id) => typeof id !== "string" || !id))) throw new Error("Invalid quota-continue providers")
  if (settings.prompt !== undefined && (typeof settings.prompt !== "string" || !settings.prompt.trim())) throw new Error("Invalid quota-continue prompt")
  for (const key of ["enabled", "defaultSessionEnabled", "resumeSubagents"]) {
    if (settings[key] !== undefined && typeof settings[key] !== "boolean") throw new Error(`Invalid quota-continue ${key}`)
  }
  if (settings.usageCheck !== undefined && typeof settings.usageCheck !== "boolean") throw new Error("Invalid quota-continue usageCheck")
  const providers = new Set(settings.providers ?? ["openai"])
  const buffer = settings.resetBufferMs ?? 15_000
  // Live Codex usage is authoritative: stored V2 errors drop the limit headers,
  // and an exhausted weekly window outlasts any five-hour reset in the error.
  const usageBlock = async (providerID) => {
    if (!usage || settings.usageCheck === false || providerID !== "openai") return
    try { return await usage() } catch (error) {
      await log("Codex usage check failed; using error reset information", { error: String(error) })
    }
  }
  const pending = new Map()
  const generations = new Map()
  const submitted = new Set()
  const notices = new Map()
  const parents = new Map() // session -> parentID ("" for root sessions); parentID is immutable
  const interrupted = new Set() // parents with children stopped by a failure
  const guidanceCache = new Map()
  const subagents = settings.resumeSubagents !== false
  let disposed = false
  let eventController
  let reconcileTimer, reconnectTimer
  let scanning = false
  const generation = (id) => generations.get(id) ?? 0
  const sameLocation = (location) => location?.directory === ctx.location?.directory
    && location?.workspaceID === ctx.location?.workspaceID
  const missing = (error) => [error?.name, error?.type, error?._tag].includes("SessionNotFoundError")
  const parentOf = async (id) => {
    if (!parents.has(id)) {
      const result = await ctx.session.get({ sessionID: id })
      parents.set(id, (result.data ?? result).parentID ?? "")
    }
    return parents.get(id) || undefined
  }
  // Subagent sessions inherit their root session's choice unless set explicitly.
  const enabled = async (id, depth = 0) => {
    await controls.get(id)
    const value = await ctx.storage.get(`session/${id}`)
    if (value !== undefined) return value === true
    if (subagents && depth < 8) {
      const parent = await parentOf(id)
      if (parent) return enabled(parent, depth + 1)
    }
    return settings.defaultSessionEnabled === true
  }

  const log = async (message, extra = {}) => {
    console.info(`[${MARKER}] ${message}`, extra)
  }
  const cancel = (id) => {
    generations.set(id, generation(id) + 1)
    const state = pending.get(id)
    if (state) clock.clearTimeout(state.timer)
    pending.delete(id)
  }
  const live = (id, state) => !disposed && generation(id) === state.generation && pending.get(id) === state
  const arm = (id, state, delay) => {
    state.due = clock.now() + delay
    state.timer = clock.setTimeout(() => void (state.recovery ? recover(id, state) : attempt(id, state)).catch(async (error) => {
      if (missing(error)) { await forget(id); return }
      if (live(id, state)) arm(id, state, interval)
      await log("Continuation check failed; retry scheduled", { sessionID: id, error: String(error) })
    }), Math.min(delay, MAX_TIMER))
    state.timer?.unref?.()
  }
  const latest = async (id) => {
    const sessionResult = await ctx.session.get({ sessionID: id })
    const session = sessionResult.data ?? sessionResult
    if (!sameLocation(session.location)) return
    const result = await ctx.session.context({ sessionID: id })
    const messages = result.data ?? result
    if (!Array.isArray(messages)) throw new Error("Cannot read session context")
    const message = messages
      .filter((message) => !message.metadata?.[MARKER]?.control)
      .at(-1)
    if (message?.type === "idle" && message.outcome === "failed") {
      // Sessions using the configured default have no explicit session.model.
      // The failed assistant record carries the model actually dispatched.
      const assistant = messages.findLast((item) => item.type === "assistant" && item.model)
      return { ...message, type: "assistant", agent: assistant?.agent ?? session.agent, model: assistant?.model ?? session.model }
    }
    return message
  }
  // Children that stopped on an error (quota or otherwise) and were never resumed.
  const unfinishedChildren = async (id) => {
    if (!subagents || !ctx.session.list) return []
    const children = []
    let cursor
    do {
      const page = await ctx.session.list(cursor ? { cursor, limit: 100 } : { parentID: id, limit: 100 })
      for (const child of page.data ?? []) if (child.parentID === id) children.push(child)
      cursor = page.cursor?.next
    } while (cursor && !disposed)
    if (!children.length) return []
    // A parent turn that completed after a child failed already saw that
    // child's error report; older failures were handled or deliberately dropped.
    const parentContext = await ctx.session.context({ sessionID: id })
    const settled = Math.max(0, ...(parentContext.data ?? parentContext)
      .filter((message) => message.type === "idle" && message.outcome === "succeeded")
      .map((message) => message.time?.created ?? 0))
    const result = []
    for (const child of children) {
      const message = await latest(child.id).catch(() => undefined)
      // A submitted continuation means the child is running again on our prompt.
      if (submitted.has(child.id)) { result.push({ id: child.id, title: child.title, agent: child.agent, auto: true }); continue }
      if (message?.type !== "assistant" || !message.error) continue
      if ((message.time?.completed ?? message.time?.created ?? 0) < settled) continue
      const auto = isQuotaError(message.error) && pending.has(child.id)
      result.push({ id: child.id, title: child.title, agent: message.agent ?? child.agent, auto })
    }
    return result
  }
  const guidance = (children) => children.length ? [
    "Subagents from this session stopped before finishing (usage limit or error). Do not start new subagents for this work and do not redo it yourself; resume the existing child sessions so their context is kept:",
    ...children.map((child) => `- sessionID "${child.id}"${child.agent ? ` (agent: ${child.agent})` : ""}${child.title ? ` "${child.title}"` : ""}: ${child.auto
      ? "is being resumed automatically after the usage-limit reset. Wait for its <subagent> report; do not call it again unless you need to change its instructions."
      : "is unfinished. Resume it by calling the subagent tool with this sessionID and a prompt asking it to continue where it stopped."}`),
  ].join("\n") : ""
  const subagentGuidance = async (id) => {
    const cached = guidanceCache.get(id)
    if (cached && cached.until > clock.now()) return cached.text
    const text = guidance(await unfinishedChildren(id))
    guidanceCache.set(id, { text, until: clock.now() + 30_000 })
    if (!text) interrupted.delete(id)
    return text
  }
  // Let a quota-blocked child go first so its report reaches the parent.
  const childrenDue = (id) => Math.max(-Infinity, ...[...pending]
    .filter(([child, state]) => parents.get(child) === id && !state.inflight && !state.recovery && state.due !== undefined)
    .map(([, state]) => state.due))
  const waitForQuota = (id, state, block, fallbackDelay) => {
    state.window = block.window
    const remaining = block.resetAt + buffer - clock.now()
    const delay = remaining > 0 ? remaining : fallbackDelay
    state.retryAt = clock.now() + delay
    arm(id, state, Math.min(pollInterval, Math.max(1000, delay)))
  }
  const attempt = async (id, state) => {
    if (!live(id, state)) return
    if (clock.now() < state.due) return arm(id, state, state.due - clock.now())
    if (!await enabled(id)) { if (live(id, state)) cancel(id); return }
    if (!live(id, state)) return
    await ctx.session.wait({ sessionID: id })
    if (!live(id, state)) return
    const message = await latest(id)
    if (!live(id, state)) return
    if (!message || message.type !== "assistant" || !providers.has(message.model?.providerID) || !isQuotaError(message.error)) {
      cancel(id)
      return
    }
    if (!await enabled(id)) { if (live(id, state)) cancel(id); return }
    if (!live(id, state)) return
    // Do not spend a request while a window (weekly first) is still exhausted.
    const block = await usageBlock(message.model?.providerID)
    if (!live(id, state)) return
    if (block?.blocked) {
      return waitForQuota(id, state, block, interval)
    }
    // An unavailable or inconclusive early poll is not evidence of a reset.
    if (!block?.known && state.retryAt > clock.now()) {
      return arm(id, state, Math.min(pollInterval, state.retryAt - clock.now()))
    }
    const childDue = childrenDue(id)
    if (childDue >= clock.now() - 1000) return arm(id, state, Math.max(1000, childDue - clock.now() + 5000))
    let text = settings.prompt ?? "Continue the unfinished task from where the usage limit interrupted it."
    if (subagents) {
      guidanceCache.delete(id)
      const extra = await subagentGuidance(id).catch(() => "")
      if (!live(id, state)) return
      if (extra) text = `${text}\n\n${extra}`
    }
    // Hooks cannot veto admission; 2.1.3's plugin context has no inbox cancel API.
    state.inflight = true
    submitted.add(id)
    try {
      await ctx.session.prompt({
        // Stable across retries/restarts of this failure; V2 prompt admission
        // deduplicates caller-supplied message IDs.
        id: `msg_quota_${id}_${state.failureID}`,
        sessionID: id,
        text,
        metadata: { [MARKER]: { automatic: true } },
        delivery: "queue",
      })
      if (live(id, state)) cancel(id)
    } catch (error) {
      state.inflight = false
      if (live(id, state)) throw error
    }
  }
  const schedule = async (id, error, providerID, occurredAt = clock.now()) => {
    if (!id || disposed) return
    const token = generation(id)
    if ([error?.name, error?.type, error?._tag].includes("MessageAbortedError")) {
      await control(id, "off")
      return
    }
    if (subagents) {
      const parent = await parentOf(id)
      if (parent) { interrupted.add(parent); guidanceCache.delete(parent) }
    }
    if (!providers.has(providerID) || !isQuotaError(error)) return
    const message = await latest(id)
    if (!message) return
    const active = await enabled(id)
    if (disposed || token !== generation(id)) return
    if (!active) {
      if ((notices.get(id) ?? 0) > clock.now()) return
      notices.set(id, clock.now() + 60_000)
      await log("Quota detected; auto-continue is OFF. Enable with /auto-continue-on", { sessionID: id })
      return
    }
    const previous = pending.get(id)
    if (previous?.inflight && previous.failureID !== message.id) {
      clock.clearTimeout(previous.timer)
      pending.delete(id)
    }
    if (pending.has(id)) return
    if (await ctx.storage.get(`suppressed/${id}`) === message.id) return
    // Discover default-enabled sessions after restart without persisting an ON override.
    await ctx.storage.set(`tracked/${id}`, true)
    if (disposed || token !== generation(id) || pending.has(id)) return
    if (!Number.isFinite(occurredAt)) occurredAt = clock.now()
    const delay = Math.max(1000, retryDelay(error, settings, occurredAt) - Math.max(0, clock.now() - occurredAt))
    const state = { generation: token, failureID: message.id, providerID }
    pending.set(id, state)
    const block = await usageBlock(providerID)
    if (!live(id, state)) return
    if (block?.blocked) waitForQuota(id, state, block, delay)
    else arm(id, state, delay)
    await log(`Quota reached${state.window ? ` (${state.window} window)` : ""}; next check at ${new Date(state.due).toLocaleString()}`, { sessionID: id })
  }
  const control = async (id, action) => {
    if (!["on", "off", "status"].includes(action)) throw new Error("Unknown auto-continue action")
    if (disposed) return "OFF — plugin unloaded"
    if (action !== "status") {
      cancel(id)
      if (action === "off") for (const [child] of [...pending]) if (parents.get(child) === id) cancel(child)
    }
    const token = generation(id)
    await serialize(id, async () => {
      const result = await ctx.session.get({ sessionID: id })
      if (!sameLocation((result.data ?? result).location)) throw new Error("Session belongs to another location")
      if (action !== "status") {
        await ctx.storage.set(`session/${id}`, action === "on")
        if (action === "on") await ctx.storage.remove(`suppressed/${id}`)
      }
    })
    if (action === "on" && token === generation(id) && !disposed) await restore(id)
    const state = pending.get(id)
    const status = !await enabled(id) ? `OFF${submitted.has(id) ? " — a submitted continuation may still run" : ""}`
      : state?.inflight ? "ON — continuation submission in progress"
        : state ? `ON — ${state.window ? `${state.window} limit reached; ` : ""}next check at ${new Date(state.due).toLocaleString()}`
         : "ON — waiting for a usage-limit error"
    await log(`Auto-continue ${status}`, { sessionID: id })
    return status
  }
  const onEvent = async (event) => {
    if (disposed) return
    if (!["session.execution.failed", "session.execution.succeeded", "session.execution.interrupted", "session.deleted", "session.moved"].includes(event.type)) return
    const p = event.properties ?? event.data ?? {}
    const id = p.sessionID ?? p.info?.id
    if (!id) return
    if (event.type === "session.deleted") { await forget(id); return }
    if (event.type === "session.moved") {
      cancel(id)
      await restore(id)
      return
    }
    if (event.location && !sameLocation(event.location)) return
    const result = await ctx.session.get({ sessionID: id })
    if (!sameLocation((result.data ?? result).location)) { cancel(id); return }
    if (event.type === "session.execution.failed") {
      submitted.delete(id)
      const message = await latest(id)
      await schedule(id, p.error, message?.model?.providerID ?? (result.data ?? result).model?.providerID, event.created)
    }
    if (event.type === "session.execution.succeeded") { cancel(id); submitted.delete(id) }
    if (event.type === "session.execution.interrupted" && p.reason === "user") {
      await control(id, "off")
    }
  }
  const forget = async (id) => {
    cancel(id)
    submitted.delete(id)
    notices.delete(id)
    interrupted.delete(id)
    guidanceCache.delete(id)
    await serialize(id, async () => {
      for (const prefix of ["session/", "tracked/", "suppressed/"]) await ctx.storage.remove(prefix + id)
    })
  }
  const recover = async (id, state) => {
    if (!live(id, state)) return
    const active = await enabled(id)
    const message = active ? await latest(id) : undefined
    if (!live(id, state)) return
    pending.delete(id)
    if (message?.type === "assistant") {
      try {
        await schedule(id, message.error, message.model?.providerID, message.time.completed ?? message.time.created)
      } catch (error) {
        if (!disposed && generation(id) === state.generation && !pending.has(id)) pending.set(id, state)
        throw error
      }
    }
  }
  const restore = async (id) => {
    if (disposed || pending.has(id)) return
    const state = { generation: generation(id), recovery: true }
    pending.set(id, state)
    try { await recover(id, state) } catch (error) {
      if (missing(error)) { await forget(id); return }
      // schedule() may have failed after the recovery read removed its placeholder.
      if (!disposed && generation(id) === state.generation && !pending.has(id)) pending.set(id, state)
      if (live(id, state)) arm(id, state, interval)
      await log("Recovery check failed; retry scheduled", { sessionID: id, error: String(error) })
    }
  }
  const reconcile = async () => {
    if (disposed || scanning) return
    scanning = true
    try {
      const ids = new Set()
      for (const prefix of ["session/", "tracked/"]) {
        let after
        do {
          const page = await ctx.storage.scan({ prefix, limit: 100, after })
          for (const { key, value } of page.entries) if (value === true) ids.add(key.slice(prefix.length))
          after = page.next
        } while (after && !disposed)
      }
      // Also discover failures missed before the first default-enabled tracking write.
      if (settings.defaultSessionEnabled === true) {
        let cursor
        do {
          const page = await ctx.session.list(cursor ? { cursor, limit: 100 } : { directory: ctx.location.directory, limit: 100 })
          for (const session of page.data) if (sameLocation(session.location)) ids.add(session.id)
          cursor = page.cursor?.next
        } while (cursor && !disposed)
      }
      for (const id of ids) { if (disposed) break; await restore(id) }
    } catch (error) { await log("Recovery scan failed; retry scheduled", { error: String(error) }) }
    finally {
      scanning = false
      if (!disposed) {
        clock.clearTimeout(reconcileTimer)
        reconcileTimer = clock.setTimeout(() => void reconcile(), interval)
        reconcileTimer?.unref?.()
      }
    }
  }
  const subscribe = () => {
    if (disposed) return
    const controller = eventController = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          try { await onEvent(event) } catch (error) {
            await log("Could not process quota event", { error: String(error) })
            if (event.data?.sessionID) await restore(event.data.sessionID)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) await log("Event subscription stopped", { error: String(error) })
      } finally {
        if (!disposed && !controller.signal.aborted) {
          reconnectTimer = clock.setTimeout(() => { subscribe(); void reconcile() }, 1000)
          reconnectTimer?.unref?.()
        }
      }
    })()
  }
  const setup = async () => {
    await ctx.session.hook("prompt", (event) => {
      if (event.metadata?.[MARKER]?.automatic) return
      const failureID = pending.get(event.sessionID)?.failureID
      cancel(event.sessionID)
      return serialize(event.sessionID, async () => {
        const message = failureID ? undefined : await latest(event.sessionID)
        const suppress = failureID ?? (message?.type === "assistant" && isQuotaError(message.error) ? message.id : undefined)
        if (suppress) await ctx.storage.set(`suppressed/${event.sessionID}`, suppress)
      }).catch((error) => log("Could not persist input cancellation", { error: String(error) }))
    })
    if (subagents) {
      // Keep reminding a parent about interrupted children (also after manual
      // "continue" prompts) until they finish or are resumed.
      await ctx.session.hook("context", async (event) => {
        if (!interrupted.has(event.sessionID) || !Array.isArray(event.system)) return
        try {
          if (!await enabled(event.sessionID)) return
          const text = await subagentGuidance(event.sessionID)
          if (text) event.system.push({ type: "text", text })
        } catch (error) { await log("Could not build subagent guidance", { error: String(error) }) }
      })
    }
    // Subscribe before snapshots. There is no readiness handshake, so periodic
    // reconciliation also closes the initial attach gap and reconnect gaps.
    subscribe()
    await reconcile()
  }
  const dispose = async () => {
    if (disposed) return
    disposed = true
    eventController?.abort()
    clock.clearTimeout(reconcileTimer)
    clock.clearTimeout(reconnectTimer)
    for (const id of pending.keys()) cancel(id)
    submitted.clear()
    notices.clear()
  }
  return { setup, dispose, control, schedule, onEvent }
}
