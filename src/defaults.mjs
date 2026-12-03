export default {
  enabled: true,
  defaultSessionEnabled: false,
  providers: ["openai"],
  fallbackIntervalMs: 600000,
  resetBufferMs: 15000,
  usageCheck: true,
  usagePollIntervalMs: 60000,
  resumeSubagents: true,
  prompt: "Continue the unfinished task from where the usage limit interrupted it. Check the existing work and task list first, avoid repeating completed actions, and stop when the requested task is complete. If subagents were interrupted, resume them by calling the subagent tool with their existing sessionID instead of starting new subagents or redoing their work yourself.",
}
