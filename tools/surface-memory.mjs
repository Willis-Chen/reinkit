import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { AdbTransport, AndroidDevice } from "@reinkit/host"
import { checkEmulators, checkRuntime, startFixture, surfaceMemory } from "./soak-device.mjs"

// Separate the cost of composing the Android test page from mirroring it.
// Rotate phase order across targets to control for time since launch.
const [, , duration, ...serials] = process.argv
const seconds = Number(duration)
assert(Number.isSafeInteger(seconds) && seconds >= 10 && seconds <= 1800)
const checkForwards = checkEmulators(serials)

async function measure(serial, index) {
  const session = await new AndroidDevice(new AdbTransport(serial)).openSession({
    permissions: ["display.stream", "diagnostics"],
    required: ["display.stream", "diagnostics"],
    frameObservations: false,
  })
  try {
    await checkRuntime(session)
    const { pid } = surfaceMemory(serial)
    const missing = []
    const sample = () => {
      const { pid: current, pssKiB, dirtyKiB } = surfaceMemory(serial)
      assert.equal(current, pid, "SurfaceFlinger restarted")
      return [pssKiB, dirtyKiB]
    }
    const idle = async () => {
      const health = await session.invoke("runtime.health")
      assert.equal(health.activeSessions, 1, "use an idle test target")
      assert.equal(health.tracks.length, 0)
      assert.equal(
        (await session.describe()).capabilities["display.stream"].constraints.encoders.length,
        0,
      )
    }
    for (let i = 0; i < 4; i++) {
      await idle()
      const phase = (i + index) % 4
      const motion = phase >= 2
      const stream = phase % 2 === 1
      startFixture(serial, motion ? "wall" : "feedback", seconds + 60)
      const track = stream
        ? await session.openMedia({
            capability: "display.stream",
            surfaceId: "main",
            options: { quality: "low", codec: "avc1" },
          })
        : undefined
      let frames = 0
      let error
      const reader = (async () => {
        if (track) for await (const _ of track.frames) frames++
      })().catch((cause) => {
        error = cause
      })
      try {
        await sleep(3000)
        const before = sample()
        const start = performance.now()
        const initial = frames
        await sleep(seconds * 1000)
        const elapsedMs = Math.round(performance.now() - start)
        const received = frames - initial
        const after = sample()
        if (error) throw error
        console.log(
          JSON.stringify({ serial, motion, stream, elapsedMs, initial, received, before, after }),
        )
        // Keep all four measurements even if a quiet screen produced no
        // additional frames. Do not count an unobserved stream as passing.
        if (stream && received === 0) missing.push(motion ? "dynamic" : "static")
      } finally {
        await track?.close()
        await reader
      }
      if (error) throw error
      await sleep(500)
    }
    startFixture(serial, "feedback", 1)
    await sleep(15000)
    await idle()
    console.log(JSON.stringify({ serial, drained: sample() }))
    assert.equal(missing.length, 0, `${serial} no frames during ${missing.join(", ")} measurement`)
  } finally {
    await session.close()
  }
}

try {
  const results = await Promise.allSettled(serials.map(measure))
  const failures = results.filter((r) => r.status === "rejected").map((r) => r.reason)
  if (failures.length) throw new AggregateError(failures, "Surface memory measurement failed")
} finally {
  checkForwards()
}
