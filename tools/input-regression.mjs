import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { deviceTest } from "./device-test.mjs"

await deviceTest(
  process.argv[2],
  ["ui.observe", "input.text", "control", "clipboard"],
  async ({ shell, desc, request, invoke, observe, acquire, act, events, open }) => {
    const pkg = "dev.reinkit.companion"
    shell(`am start -W -n ${pkg}/.ui.UiFixtureActivity`)
    await sleep(450)
    const state = () =>
      Object.fromEntries(
        shell(`run-as ${pkg} cat files/reinkit-counters.txt`)
          .split(" ")
          .map((pair) => {
            const [k, v] = pair.split("=")
            return [k, Number(v)]
          }),
      )
    const epoch = await acquire()
    const other = await open(["control"])
    await assert.rejects(other.acquire(), (e) => e.detail?.data.code === "CONTROL_BUSY")
    await assert.rejects(
      other.invoke("clipboard.get"),
      (e) => e.detail?.data.code === "PERMISSION_DENIED",
    )
    await request("events.subscribe", { types: ["action.changed", "ui.changed"] })
    const obs = await observe(["nodes"])
    console.log(
      "Observed",
      obs.width,
      obs.height,
      obs.nodes.length,
      "nodes",
      desc.capabilities["ui.observe"].state,
    )
    const mid = { x: Math.floor(obs.width / 2), y: Math.floor(obs.height / 2) }
    const op = (type, params) => ({ type, version: "1", params })
    const send = async (type, params) => {
      const result = await act(op(type, params))
      assert.equal(result.status, "dispatched", JSON.stringify(result))
    }
    const first = state()
    const bad = await act(
      op("input.gesture", { steps: ["down", "up", "move"].map((phase) => ({ ...mid, phase })) }),
    )
    assert.equal(bad.status, "rejected")
    assert.equal(state().down, first.down)
    const tap = { type: "tap", target: mid }
    assert.equal((await act(tap, obs.observationId, "tap")).status, "dispatched")
    assert.equal((await act(tap, obs.observationId, "tap")).status, "dispatched")
    await assert.rejects(
      act(op("input.home", {}), obs.observationId, "tap"),
      (e) => e.detail?.data.code === "ACTION_ID_CONFLICT",
    )
    await sleep(180)
    assert.equal(state().down, first.down + 1)
    await send("input.gesture", {
      steps: [
        { ...mid, id: 0, phase: "down" },
        { ...mid, x: 40, id: 1, phase: "down" },
        { ...mid, x: 90, id: 1, phase: "move", delayMs: 30 },
        { ...mid, x: 90, id: 1, phase: "up" },
        { ...mid, id: 0, phase: "up" },
      ],
    })
    await send("input.gesture", { steps: [{ ...mid, id: 2, phase: "down" }] })
    await send("input.gesture", { steps: [{ ...mid, id: 2, phase: "move", x: mid.x + 10 }] })
    await send("input.gesture", { steps: [{ ...mid, id: 2, phase: "up", x: mid.x + 10 }] })
    await send("input.key", { codes: [113, 29] })
    await send("input.scroll", { ...mid, dx: 1, dy: -1 })
    await sleep(150)
    console.log("Injected", state())
    assert(state().pointers >= 2 && state().wheel > first.wheel && state().keys > first.keys)
    const controlEpoch = epoch
    const actionId = "cancel"
    await request("act", {
      controlEpoch,
      observationId: (await observe()).observationId,
      actionId,
      action: op("input.longPress", { ...mid, durationMs: 2500 }),
    })
    const pending = request("wait", { actionId, timeoutMs: 3000 })
    await sleep(180)
    await request("cancel", { actionId })
    const cancelled = await pending
    assert.equal(cancelled.status, "cancelled")
    assert.equal(cancelled.injected, true)
    await sleep(150)
    assert(state().cancel > first.cancel)
    assert(events.some((e) => e.type === "action.changed" && e.data.status === "cancelled"))
    await invoke("clipboard.set", { text: "ReinKit 中文" })
    assert((await invoke("clipboard.get")).text === "ReinKit 中文", "Clipboard did not round trip")
    await invoke("clipboard.set", { text: "" })
    await request("control.release", { controlEpoch })
    assert.equal((await act(tap)).code, "CONTROL_LOST")
    await other.acquire()
    await other.request("session.close")
    const closing = await open(["ui.observe"])
    const slow = closing
      .invoke("ui.wait", { selector: { description: "reinkit-never-exists" }, timeoutMs: 500 })
      .catch(() => null)
    await sleep(50)
    await closing.request("session.close")
    await slow
    await sleep(550)
    assert.equal((await request("session.describe")).runtimeId, desc.runtimeId)
    console.log(
      "Control isolation, deduplication, gesture, chord, scroll, cancellation, clipboard and handoff verified",
    )
  },
)
