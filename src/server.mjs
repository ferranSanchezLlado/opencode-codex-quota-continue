import { readFile } from "node:fs/promises"
import { createQuotaContinue } from "./core.mjs"
import defaults from "./defaults.mjs"
import { Quota } from "./rpc.mjs"
import { fetchUsage, readUsage, usageBlock } from "./usage.mjs"

export default {
  id: "codex-quota-continue",
  setup: async (ctx) => {
    let settings = {}
    try {
      settings = JSON.parse(await readFile(new URL("./settings.json", import.meta.url), "utf8"))
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
    const usage = async () => {
      const result = await fetchUsage(ctx)
      if (result.error) throw new Error(result.error)
      return usageBlock(result.data)
    }
    const plugin = createQuotaContinue({ ctx, settings: { ...defaults, ...settings }, usage })
    try {
      await plugin.setup()
      await ctx.rpc.register(Quota, {
        usage: async () => ({ text: await readUsage(ctx) }),
        control: async ({ sessionID, action }) => ({ text: await plugin.control(sessionID, action) }),
      })
    } catch (error) {
      await plugin.dispose()
      throw error
    }
    return () => plugin.dispose()
  },
}
