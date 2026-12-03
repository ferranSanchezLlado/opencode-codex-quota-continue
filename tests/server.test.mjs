import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import server from "../src/server.mjs"
import tui from "../src/tui.mjs"
import defaults from "../src/defaults.mjs"

test("server and CLI entrypoints expose OpenCode V2 plugin shapes", () => {
  assert.equal(server.id, "codex-quota-continue")
  assert.equal(typeof server.setup, "function")
  assert.equal(tui.id, "codex-quota-continue-controls")
  assert.equal(typeof tui.setup, "function")
  assert.equal("server" in server, false)
  assert.equal("tui" in tui, false)
})

test("example settings match the runtime defaults", async () => {
  const example = JSON.parse(await readFile(new URL("../settings.example.json", import.meta.url), "utf8"))
  assert.deepEqual(example, defaults)
})
