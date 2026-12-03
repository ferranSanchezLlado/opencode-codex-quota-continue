import assert from "node:assert/strict"
import test from "node:test"
import { readUsage } from "../src/usage.mjs"

for (const failure of ["active", "resolve"]) {
  test(`credential ${failure} failure returns guidance without exposing secrets or fetching`, async () => {
    const connection = {
      active: async () => ({ type: "credential", id: "test" }),
      resolve: async () => ({ type: "oauth", access: "secret" }),
    }
    connection[failure] = async () => { throw new Error("refresh failed: secret") }
    const text = await readUsage({ integration: { connection } }, () => assert.fail("must not fetch"))
    assert.match(text, /Could not resolve OpenAI credentials/)
    assert.match(text, /\/connect/)
    assert.doesNotMatch(text, /secret/)
  })
}

test("usage uses the resolved OAuth credential and account metadata", async () => {
  const connection = {
    active: async () => ({ type: "credential", id: "test" }),
    resolve: async () => ({ type: "oauth", access: "refreshed-token", metadata: { accountID: "account" } }),
  }
  const text = await readUsage({ integration: { connection } }, async (url, options) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage")
    assert.equal(options.headers.Authorization, "Bearer refreshed-token")
    assert.equal(options.headers["ChatGPT-Account-Id"], "account")
    assert.equal(options.redirect, "error")
    return new Response(JSON.stringify({ plan_type: "team", rate_limit: { primary_window: {
      used_percent: 25, limit_window_seconds: 18000, reset_after_seconds: 60,
    } } }))
  })
  assert.match(text, /Codex plan: team/)
  assert.match(text, /25% used · 75% remaining/)
  assert.match(text, /Resets:/)
})
