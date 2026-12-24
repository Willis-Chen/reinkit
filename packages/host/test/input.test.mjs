import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { AndroidInput as input, navigationKey } from "@reinkit/host"
import { decodeRequest, encodeRequest } from "@reinkit/protocol"

test("Android input builders round trip through the common action envelope", () => {
  const a = { x: 100, y: 60 },
    b = { x: 160, y: 90 }
  const path = [
    { ...a, phase: "down" },
    { ...b, id: 1, phase: "down", delayMs: 10 },
  ]
  const gesture = input.gesture(path)
  path.pop()
  assert.equal(gesture.params.steps.length, 2)
  const actions = [
    gesture,
    input.release(),
    input.hold(a),
    input.tap(a, 3),
    input.scroll(b, -1, 2),
    input.key(29, "down"),
    input.chord(113, 29),
    input.drag(a, b, 400),
    input.paste(),
    input.paste("中文"),
    input.keys("abc"),
    input.edit({ edit: "selection", start: 0, end: 1 }),
    input.editorAction("go", "a.b"),
    input.system("home"),
  ]
  for (const action of actions) {
    const message = {
      jsonrpc: "2.0",
      method: "act",
      id: "r",
      params: {
        runtimeId: "a",
        sessionId: "b",
        controlEpoch: 1,
        observationId: "o",
        actionId: "x",
        action,
      },
    }
    assert.deepEqual(decodeRequest(encodeRequest(message)), message)
  }
})

test("system navigation uses the same action extensions on each supporting provider", async () => {
  const actions = JSON.parse(
    await readFile(new URL("../../../protocol/fixtures/navigation.json", import.meta.url)),
  )
  for (const [key, action] of Object.entries(actions)) {
    assert.deepEqual(navigationKey(key), action)
    if (key === "power") assert.deepEqual(input.power(), input.key(26))
    else assert.deepEqual(input.system(key), action)
  }
})
