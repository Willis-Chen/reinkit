import type { AgentTools } from "@reinkit/host"

// Project a session onto its tool surface without handing out its management methods.
export function bindTools(session: AgentTools): AgentTools {
  return Object.freeze({
    describe: session.describe.bind(session),
    observe: session.observe.bind(session),
    act: session.act.bind(session),
    wait: session.wait.bind(session),
    cancel: session.cancel.bind(session),
  })
}
export { type DeviceBindings, DeviceMcp } from "./mcp.js"
