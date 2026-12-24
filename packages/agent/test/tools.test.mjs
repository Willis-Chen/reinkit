import assert from "node:assert/strict"
import test from "node:test"
import { bindTools } from "@reinkit/agent"

test("agent methods preserve the receiver and omit host authority", async () => {
  const session = {
    id: "s1",
    async describe() {
      return { sessionId: this.id }
    },
    observe() {},
    act() {},
    wait() {},
    cancel() {},
    acquireControl() {},
    close() {},
  }
  const tools = bindTools(session)
  assert.deepEqual(Object.keys(tools).sort(), ["act", "cancel", "describe", "observe", "wait"])
  const { describe } = tools
  assert.equal((await describe()).sessionId, "s1")
})
