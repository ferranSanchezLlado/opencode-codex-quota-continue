// V2 terminal controls invoke server-side commands without a model turn.
import { Quota } from "./rpc.mjs"

export async function registerControls(ctx) {
  const rpc = ctx.client.rpc(Quota)
  const control = async (action) => {
    ctx.ui.dialog.clear()
    const route = ctx.ui.router.current()
    const sessionID = route.type === "session" ? route.sessionID : undefined
    if (!sessionID) {
      ctx.ui.toast.show({ title: "Auto-continue", message: "Open a session first.", variant: "info" })
      return
    }
    try {
      const location = ctx.data.session.get(sessionID)?.location ?? ctx.location ?? ctx.data.location.default()
      const result = await rpc.control({ sessionID, action }, { location })
      if (result.error) throw new Error("Control request failed")
      await ctx.ui.dialog.alert({
        title: "Auto-continue",
        message: (result.data ?? result).text,
      })
    } catch (error) {
      ctx.ui.toast.show({ title: "Auto-continue", message: error.message, variant: "error" })
    }
  }

  const actions = ["on", "off", "status"]
  ctx.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [
      {
        id: "quota.usage",
        title: "Codex usage and reset times",
        group: "Session",
        palette: true,
        slash: { name: "codex-usage" },
        run: async () => {
          ctx.ui.dialog.clear()
          try {
            const result = await rpc.usage({}, { location: ctx.location ?? ctx.data.location.default() })
            if (result.error) throw new Error("Usage request failed")
            await ctx.ui.dialog.alert({ title: "Codex usage", message: (result.data ?? result).text })
          } catch (error) {
            ctx.ui.toast.show({ title: "Codex usage", message: error.message, variant: "error" })
          }
        },
      },
      {
        id: "quota.auto-continue",
        title: "Auto-continue controls",
        group: "Session",
        palette: true,
        slash: { name: "auto-continue" },
        run: async () => {
          const action = await ctx.ui.dialog.select({
            title: "Auto-continue — current session",
            options: actions.map((value) => ({
              title: value === "on" ? "Enable automatic quota continuation"
                : value === "off" ? "Disable and cancel scheduled retry"
                  : "Show status and next retry",
              value,
            })),
          })
          if (action) await control(action)
        },
      },
      ...actions.map((action) => ({
        id: `quota.auto-continue.${action}`,
        title: `Auto-continue ${action}`,
        group: "Session",
        palette: true,
        slash: { name: `auto-continue-${action}` },
        run: () => control(action),
      })),
    ],
  }))
}

export default { id: "codex-quota-continue-controls", setup: registerControls }
