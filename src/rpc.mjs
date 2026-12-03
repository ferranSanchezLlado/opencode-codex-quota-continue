// Plain JSON-schema RPC definition; no runtime package is needed by Node tests.
const output = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }
export const Quota = {
  id: "codex-quota-continue",
  events: {},
  methods: {
    usage: { input: { type: "object", additionalProperties: false }, output },
    control: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, action: { enum: ["on", "off", "status"] } },
        required: ["sessionID", "action"],
        additionalProperties: false,
      },
      output,
    },
  },
}
