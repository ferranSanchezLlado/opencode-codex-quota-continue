const WEEK = 604_800
const FIVE_HOURS = 18_000

const windowLabel = (seconds, key) => seconds === FIVE_HOURS ? "5-hour" : seconds === WEEK ? "weekly"
  : seconds ? `${seconds / 3600}-hour` : key.replace("_window", "")

const resetTime = (window, now) => typeof window.reset_at === "number" ? window.reset_at * 1000
  : typeof window.reset_after_seconds === "number" ? now + window.reset_after_seconds * 1000 : undefined

const creditsAvailable = (credits) => credits?.unlimited === true
  || (credits?.has_credits === true && !(Number(credits.balance) <= 0))

// Decide which Codex window blocks requests. Windows are checked longest first:
// an exhausted weekly window blocks even when the five-hour window is unused,
// and waiting for the five-hour reset would only produce another quota error.
export function usageBlock(data, now = Date.now()) {
  const limits = data?.rate_limit
  if (!limits || typeof limits !== "object") return { known: false }
  const windows = ["primary_window", "secondary_window"]
    .map((key) => ({ key, window: limits[key] }))
    .filter(({ window }) => window && typeof window === "object")
    .map(({ key, window }) => ({
      label: windowLabel(window.limit_window_seconds, key),
      seconds: window.limit_window_seconds ?? (key === "secondary_window" ? WEEK : FIVE_HOURS),
      used: typeof window.used_percent === "number" ? window.used_percent : undefined,
      reset: resetTime(window, now),
    }))
    .sort((a, b) => b.seconds - a.seconds)
  if (creditsAvailable(data.credits)) return { known: true, blocked: false, credits: true, windows }
  for (const window of windows) {
    if (window.used !== undefined && window.used >= 100) {
      return { known: true, blocked: true, window: window.label, resetAt: window.reset, windows }
    }
  }
  if (limits.limit_reached === true || limits.allowed === false) {
    // Reported as blocked without an exhausted window: wait for every known reset.
    const resets = windows.map((window) => window.reset).filter((reset) => reset > now)
    return { known: true, blocked: true, window: "unknown", resetAt: resets.length ? Math.max(...resets) : undefined, windows }
  }
  const known = limits.allowed === true || limits.limit_reached === false
    || (windows.length > 0 && windows.every((window) => Number.isFinite(window.used)))
  return known ? { known, blocked: false, windows } : { known, windows }
}

export function formatUsage(data, now = Date.now()) {
  const lines = [`Codex plan: ${data.plan_type ?? "unknown"}`, `Updated: ${new Date(now).toLocaleString()}`]
  const groups = [["Codex", data.rate_limit], ["Code review", data.code_review_rate_limit]]
  for (const extra of data.additional_rate_limits ?? []) groups.push([extra.limit_name ?? extra.metered_feature ?? "Additional", extra.rate_limit])
  let windows = 0
  for (const [name, limits] of groups) {
    if (!limits) continue
    for (const key of ["primary_window", "secondary_window"]) {
      const window = limits[key]
      if (!window) continue
      windows++
      const label = windowLabel(window.limit_window_seconds, key)
      const used = typeof window.used_percent === "number" ? window.used_percent : undefined
      const reset = resetTime(window, now)
      lines.push(`\n${name} (${label}): ${used === undefined ? "usage unavailable" : `${used}% used · ${Math.max(0, 100 - used)}% remaining`}`)
      if (reset !== undefined) {
        const minutes = Math.max(0, Math.ceil((reset - now) / 60000))
        lines.push(`Resets: ${new Date(reset).toLocaleString()} (in ${Math.floor(minutes / 60)}h ${minutes % 60}m)`)
      } else lines.push("Reset time unavailable")
    }
    if (limits.limit_reached || limits.allowed === false) lines.push(`${name}: limit reached`)
  }
  if (!windows) lines.push("No usage windows returned by Codex.")
  if (data.credits) lines.push(`\nCredits: ${data.credits.unlimited ? "unlimited" : data.credits.balance ?? "unavailable"}`)
  const block = usageBlock(data, now)
  if (block.blocked) {
    lines.push(`\nBlocked by the ${block.window} window${block.resetAt ? ` until ${new Date(block.resetAt).toLocaleString()}` : ""}.`)
  }
  return lines.join("\n")
}

// Returns { data } on success or { error } with a user-safe message.
export async function fetchUsage(ctx, request = fetch) {
  let credential
  try {
    const connection = await ctx.integration.connection.active("openai")
    credential = connection && await ctx.integration.connection.resolve(connection)
  } catch {
    return { error: "Could not resolve OpenAI credentials. Check your connection or reconnect OpenAI using /connect." }
  }
  if (credential?.type !== "oauth" || !credential.access) return { error: "Codex usage requires an OpenAI ChatGPT OAuth connection. Sign in using /connect." }
  const headers = { Authorization: `Bearer ${credential.access}`, Accept: "application/json" }
  let accountID = credential.metadata?.accountId ?? credential.metadata?.accountID
  if (!accountID) {
    try {
      const claims = JSON.parse(Buffer.from(credential.access.split(".")[1], "base64url").toString())
      accountID = claims["https://api.openai.com/auth"]?.chatgpt_account_id
    } catch { /* Tokens need not be JWTs. */ }
  }
  if (accountID) headers["ChatGPT-Account-Id"] = accountID
  try {
    const response = await request("https://chatgpt.com/backend-api/wham/usage", {
      headers, signal: AbortSignal.timeout(15000), redirect: "error",
    })
    if (!response.ok) return { error: `Codex usage unavailable (HTTP ${response.status}).${response.status === 401 ? " Reconnect OpenAI using /connect." : " Try again later."}` }
    return { data: await response.json() }
  } catch {
    return { error: "Could not retrieve Codex usage. Check your connection and try again." }
  }
}

export async function readUsage(ctx, request = fetch) {
  const result = await fetchUsage(ctx, request)
  return result.error ?? formatUsage(result.data)
}
