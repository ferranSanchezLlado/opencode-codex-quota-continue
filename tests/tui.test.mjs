import test from "node:test"
import assert from "node:assert/strict"
import { registerControls } from "../src/tui.mjs"

test("V2 CLI controls invoke RPCs for the session location and display returned status", async () => {
  let layer
  const calls = []
  const dialogs = []
  const location = { directory: "/test", workspaceID: "workspace_test" }
  const ctx = {
    keymap: { layer: (factory) => { layer = factory() } },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses_test" }) },
      dialog: { clear: () => {}, select: async () => "on", alert: async (value) => dialogs.push(value) },
      toast: { show: (value) => assert.fail(value.message) },
    },
    data: { session: { get: () => ({ location }) } },
    client: { rpc: () => ({ control: async (input, options) => {
      calls.push({ ...input, options }); return { text: `Actual status: ${input.action}` }
    } }) },
  }
  await registerControls(ctx)
  assert.equal(layer.mode, "global")
  for (const action of ["on", "off", "status"]) {
    await layer.commands.find((command) => command.slash?.name === `auto-continue-${action}`).run()
  }
  await layer.commands.find((command) => command.slash?.name === "auto-continue").run()
  assert.deepEqual(calls.map((call) => call.action), [
    "on", "off", "status", "on",
  ])
  assert.ok(calls.every((call) => call.sessionID === "ses_test" && call.options.location === location))
  assert.deepEqual(dialogs.map((dialog) => dialog.message), calls.map((call) => `Actual status: ${call.action}`))
})

test("usage command displays RPC data without requiring a session", async () => {
  let layer, dialog
  const location = { directory: "/test" }
  await registerControls({
    location,
    keymap: { layer: (factory) => { layer = factory() } },
    client: { rpc: () => ({ usage: async (input, options) => {
      assert.deepEqual(input, {})
      assert.equal(options.location, location)
      return { text: "56% remaining" }
    } }) },
    ui: { dialog: { clear() {}, alert: async (value) => { dialog = value } }, toast: { show: (value) => assert.fail(value.message) } },
  })
  await layer.commands.find((command) => command.slash?.name === "codex-usage").run()
  assert.equal(dialog.message, "56% remaining")
})
