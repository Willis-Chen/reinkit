import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { decodeVideoFrame } from "@reinkit/host"
import { deviceTest } from "./device-test.mjs"

// Verify a control decision using the identity of an actual frame while the stream stays open.
const serial = process.argv[2]
await deviceTest(
  serial,
  ["control", "display.stream"],
  async ({ client, request, events, binding, act, acquire, shell, open }) => {
    const pkg = "dev.reinkit.companion"
    shell(`am start -W -f 0x10008000 -n ${pkg}/.ui.UiFixtureActivity`)
    await sleep(500)
    const count = () =>
      Number(shell(`run-as ${pkg} cat files/reinkit-counters.txt`).match(/\bdown=(\d+)/)?.[1])
    const before = count()
    assert(Number.isInteger(before))
    await acquire()
    const reader = await open(["display.stream"])
    await request("events.subscribe", { types: ["observation.available", "action.changed"] })
    const video = await client.openMedia({
      ...binding,
      capability: "display.stream",
      surfaceId: "main",
      options: { codec: "avc1", maxSize: 640, fps: 12 },
    })
    const timer = setTimeout(() => client.close(), 12000)
    try {
      const iterator = video.frames[Symbol.asyncIterator]()
      const first = (await iterator.next()).value
      assert(first?.keyframe)
      const picture = await decodeVideoFrame(video.format, [first])
      const observation = () =>
        events.find(
          (e) =>
            e.type === "observation.available" &&
            e.data.frame.streamId === video.streamId &&
            e.data.frame.frameSeq === picture.frameSeq,
        )?.data
      for (let i = 0; i < 50 && !observation(); i++) await sleep(20)
      const view = observation()
      assert(view && view.geometryVersion === video.format.geometryVersion)
      const tap = {
        type: "tap",
        target: { x: Math.floor(view.width / 2), y: Math.floor(view.height / 2) },
      }
      const result = await act(tap, view.observationId, "frame-tap")
      assert.equal(result.status, "dispatched", result.code)
      assert(
        events.some(
          (e) => e.type === "action.changed" && e.data.actionId === "frame-tap" && e.data.injected,
        ),
      )
      for (let i = 0; i < 30 && count() !== before + 1; i++) await sleep(40)
      assert.equal(count(), before + 1)
      const last = events.filter((e) => e.type === "observation.available").at(-1).data
        .frame.frameSeq
      await request("media.requestKeyframe", { streamId: video.streamId })
      let next
      do {
        next = (await iterator.next()).value
        assert(next)
      } while (!next.keyframe || next.frameSeq <= last)
      const after = await decodeVideoFrame(video.format, [next])
      assert(!after.data.equals(picture.data), "visible counter should change")
      assert.equal((await act(tap, view.observationId, "frame-tap")).status, "dispatched")
      assert.equal(count(), before + 1)
      assert.equal((await reader.request("session.describe")).runtimeId, binding.runtimeId)
      console.log(
        serial,
        "decoded frame -> bound tap -> single observed DOWN -> changed keyframe",
        first.frameSeq,
        next.frameSeq,
      )
    } finally {
      clearTimeout(timer)
      await video.close()
      await reader.request("session.close")
      shell("input keyevent KEYCODE_HOME")
    }
  },
)
