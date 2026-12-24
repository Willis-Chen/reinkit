import assert from "node:assert/strict"
import test from "node:test"
import { Accessibility } from "../dist/accessibility.js"
import { IOSGestureController } from "../dist/input.js"

function fixture() {
  const calls = []
  const session = {
    observe: async () => ({
      surfaceId: "main",
      geometryVersion: 7,
      width: 402,
      height: 874,
      observationId: "view",
    }),
    acquireControl: async () => calls.push("acquire"),
    releaseControl: async () => calls.push("release"),
    act: async ({ action, observationId }) => {
      assert.equal(observationId, "view")
      calls.push(action)
      return { status: "accepted" }
    },
    wait: async () => ({ status: "dispatched" }),
  }
  const touch = new IOSGestureController(session, "stream", {
    width: 1206,
    height: 2622,
    geometryVersion: 7,
  })
  const send = (phase, time, overrides = {}) =>
    touch.handle({
      type: "pointer",
      phase,
      time: origin + time,
      x: 0.5,
      y: 0.5,
      stream: "stream",
      ...overrides,
    })
  const origin = performance.now()
  return { send, touch, calls, session }
}

test("iOS touch maps video to points, commits on release, and drops cancelled/stale contacts", async () => {
  const { send, touch, calls } = fixture()
  await send("down", 0)
  await send("up", 10, { stream: "old" })
  assert(touch.active)
  await send("cancel", 12)
  await send("up", 25)
  assert.deepEqual(calls, [])
  await send("down", 100)
  assert.deepEqual(calls, [])
  await send("up", 260)
  assert.deepEqual(calls, ["acquire", { type: "tap", target: { x: 201, y: 437 } }, "release"])
  await send("down", 300)
  await assert.rejects(send("up", 6000), /expired/)
  assert(!touch.active)
  assert.equal(calls.length, 3)
})

test("iOS drops delayed presses before taking a snapshot of a new page", async () => {
  const { send, session, calls } = fixture()
  session.observe = () => assert.fail("unexpected read")
  await assert.rejects(send("down", -1100), /expired/)
  await send("up", 0)
  await assert.rejects(send("wheel", -1100, { dy: -1 }), /expired/)
  assert.deepEqual(calls, [])
})

test("iOS swipe, hold, drag, wheel and Home use full gestures", async () => {
  const { send, touch, calls } = fixture()
  await send("down", 0)
  await send("up", 650)
  await send("down", 750)
  await send("move", 1300, { y: 0.6 })
  await send("up", 1550, { y: 1 })
  await send("down", 2000)
  await send("up", 2250, { y: 0.25 })
  await send("wheel", 3100, { dy: -3 })
  await touch.navigate("home")
  assert.deepEqual(
    calls.filter((c) => c.type).map((c) => c.type),
    ["input.longPress", "input.drag", "swipe", "swipe", "input.home"],
  )
  assert.equal(calls[1].params.durationMs, 650)
  assert.equal(calls[4].params.end.y, 873)
  assert.equal(calls[4].params.holdMs, 550)
  assert(calls[10].end.y < calls[10].start.y)
})

test("iOS rejects mismatched geometry and releases an uncertain write without a retry", async () => {
  const { send, session, calls } = fixture()
  session.wait = async () => ({ status: "unknown" })
  await send("down", 0)
  await assert.rejects(send("up", 20), /Unconfirmed/)
  assert.equal(calls.length, 3)
  assert.equal(calls.at(-1), "release")
  session.observe = async () => ({ surfaceId: "main", geometryVersion: 7, width: 874, height: 402 })
  await assert.rejects(send("down", 200), /Geometry/)
  assert.equal(calls.length, 3)
})

test("iOS tree offers only safe controls and never retargets an old or repeated press", async () => {
  const { calls, session } = fixture()
  const events = []
  const touch = new Accessibility(session, "s", 7, async (event) => events.push(event), {
    width: 1206,
    height: 2622,
  })
  const view = await session.observe()
  let index = 0
  session.observe = async () => {
    const n = {
      role: "Button",
      depth: 1,
      bounds: [0, 0, 200, 220],
      name: "Button",
      enabled: true,
      visible: true,
      sensitive: false,
    }
    const ref = String(++index)
    return {
      ...view,
      observationId: "view",
      nodes: [
        { ...n, ref },
        { ...n, ref: "disabled", enabled: false },
        { ...n, ref: "offscreen", visible: false },
        { ...n, ref: "secret", sensitive: true, name: "private" },
        { ...n, ref: "static", role: "StaticText" },
        { ...n, ref: "switch", role: "Switch", value: "1" },
      ],
    }
  }
  await touch.refresh()
  const first = events[0]
  assert.equal(first.type, "tree")
  assert.deepEqual(
    first.nodes.map((n) => [n.ref, n.enabled && n.clickable]),
    [
      ["1", true],
      ["disabled", false],
      ["static", false],
      ["switch", true],
    ],
  )
  assert.equal(first.nodes.at(-1).checked, true)
  assert(!JSON.stringify(first).includes("private"))
  assert.deepEqual(calls, [])
  await touch.refresh("query")
  for (const ref of ["1", "disabled", "offscreen", "secret", "static"])
    await assert.rejects(touch.press("view", ref), /Stale/)
  await assert.rejects(touch.press("other", "2"), /Stale/)
  assert.deepEqual(calls, [])
  await touch.press("view", "2")
  await assert.rejects(touch.press("view", "2"), /Stale/)
  assert.deepEqual(calls, ["acquire", { type: "activate", target: { ref: "2" } }, "release"])
  await touch.refresh("query")
  assert.equal(events.at(-1).treeRequest, "query")
  touch.invalidate()
  await assert.rejects(touch.press("view", "3"), /Stale/)
  await touch.refresh("query")
  session.observe = async () => {
    throw new Error("failed")
  }
  await touch.refresh("query")
  assert.match(events.at(-1).message, /读取失败/)
  await assert.rejects(touch.press("view", "5"), /Stale/)
  assert.equal(calls.length, 3)
})

test("iOS Back starts at the logical edge and recents uses one native action", async () => {
  const { touch, calls } = fixture()
  await touch.navigate("back")
  await touch.navigate("recents")
  assert.deepEqual(calls[1].start, { x: 0, y: 437 })
  assert.deepEqual(calls[4], { type: "input.recents", version: "1", params: {} })
  assert.equal(calls.filter((a) => a === "release").length, 2)
})
