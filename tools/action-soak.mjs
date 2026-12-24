import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { setTimeout as sleep } from "node:timers/promises"
import { AdbTransport, AndroidDevice, AndroidInput } from "@reinkit/host"

import {
  checkEmulators,
  checkRuntime,
  quantiles,
  counters as readCounters,
  startFixture,
} from "./soak-device.mjs"

const [, , serial, count = "320"] = process.argv
const feedback = process.argv[4] === "--feedback"
if (feedback) execFileSync("ffmpeg", ["-version"], { stdio: "ignore" })
assert(process.argv.length <= 5 && (process.argv[4] === undefined || feedback))
const rounds = Number(count)
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 10000)
const checkForwards = checkEmulators([serial])
const permissions = ["control", "display.stream"]
const session = await new AndroidDevice(new AdbTransport(serial)).openSession({
  permissions,
  required: permissions,
})
let submitted = 0
let frames = 0
const delays = [],
  releases = [],
  gaps = []
let track
let reader
let decoder
let decoded
let finishing = false
let white
let changedAt
const visual = []
const up = []
async function waitColor(expected) {
  const deadline = performance.now() + 2000
  while (white !== expected && performance.now() < deadline) await sleep(2)
  assert.equal(white, expected, "fixture color timeout")
}
try {
  await checkRuntime(session)
  startFixture(serial, feedback ? "feedback" : "wall", Math.max(60, Math.ceil(rounds / 2)))
  track = await session.openMedia({
    capability: "display.stream",
    surfaceId: "main",
    options: { quality: "low", codec: "avc1" },
  })
  if (feedback) {
    // Observe only one grayscale pixel in the fixture's empty lower panel.
    decoder = spawn(
      "ffmpeg",
      [
        "-v",
        "error",
        "-threads",
        "1",
        "-probesize",
        "32",
        "-analyzeduration",
        "0",
        "-flags",
        "low_delay",
        "-f",
        "h264",
        "-i",
        "pipe:0",
        "-vf",
        "crop=16:16:iw/2:ih*0.8,scale=1:1,format=gray",
        "-fps_mode",
        "passthrough",
        "-threads",
        "1",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    )
    decoded = once(decoder, "close")
    decoder.stdout.on("data", (pixels) => {
      for (const value of pixels) {
        if (value > 40 && value < 215) continue
        const next = value >= 215
        if (white !== next) changedAt = performance.now()
        white = next
      }
    })
  }
  let prev
  reader = (async () => {
    for await (const frame of track.frames) {
      const t = performance.now()
      if (prev !== undefined) gaps.push(t - prev)
      prev = t
      frames++
      if (decoder && !decoder.stdin.writableEnded) {
        if (finishing) {
          decoder.stdin.end(frame.data)
          continue
        }
        // End this access unit without waiting for the following frame.
        decoder.stdin.write(frame.data)
        if (!decoder.stdin.write(Buffer.from([0, 0, 0, 1, 9, 240])))
          await once(decoder.stdin, "drain")
      }
    }
  })()
  await sleep(1000)
  assert(frames > 0)
  if (feedback) await waitColor(true)
  const start = performance.now()
  const initial = frames
  for (let i = 0; i < rounds; i++) {
    let sent
    await session.acquireControl()
    try {
      const view = await session.observe({ surfaceId: "main", include: [] })
      for (let j = 0; j < 16; j++) {
        const actionId = session.nextActionId()
        const action = AndroidInput.gesture([
          {
            phase: j === 0 ? "down" : j === 15 ? "up" : "move",
            x: Math.floor(view.width / 2),
            y: Math.floor(view.height * (0.85 - j * 0.01)),
          },
        ])
        const t = performance.now()
        if (j === 15) sent = t
        const first = await session.act({ actionId, action, observationId: view.observationId })
        const result =
          first.status === "accepted" ? await session.wait({ actionId, timeoutMs: 1200 }) : first
        assert.equal(result.status, "dispatched")
        delays.push(performance.now() - t)
        if (j === 15) up.push(delays.at(-1))
        submitted++
      }
    } finally {
      const t = performance.now()
      await session.releaseControl()
      releases.push(performance.now() - t)
    }
    if (feedback) {
      await waitColor(i % 2 !== 0)
      assert(changedAt >= sent, "color changed before release")
      visual.push(changedAt - sent)
    }
    if ((i + 1) % 64 === 0)
      console.log(serial, submitted, "release ms", quantiles(releases.slice(-64)))
  }
  console.log(
    "SDK received fps",
    (((frames - initial) * 1000) / (performance.now() - start)).toFixed(2),
  )
  finishing = true
  await sleep(300)
  if (decoder) {
    const deadline = performance.now() + 2500
    while (!decoder.stdin.writableEnded && performance.now() < deadline) await sleep(10)
    assert(decoder.stdin.writableEnded, "missing final video frame")
  }
  const counters = readCounters(serial)
  console.log(serial, {
    down: counters.down,
    up: counters.up,
    move: counters.move,
    cancel: counters.cancel,
  })
  assert.equal(counters.down, rounds)
  assert.equal(counters.up, rounds)
  assert.equal(counters.cancel, 0)
  assert(counters.move >= rounds)
} catch (error) {
  console.log("failed after", submitted, error.detail?.data?.code ?? error.code ?? error.name)
  process.exitCode = 1
} finally {
  console.log({
    submitted,
    frames,
    actionMs: quantiles(delays),
    upMs: quantiles(up),
    ...(feedback ? { visualMs: quantiles(visual), changes: visual.length } : {}),
    releaseMs: quantiles(releases),
    frameGapMs: quantiles(gaps),
  })
  try {
    await track?.close()
    await reader
  } finally {
    if (decoder && !decoder.stdin.writableEnded) decoder.stdin.end()
    await session.close()
    checkForwards()
    if (decoded) assert.equal((await decoded)[0], 0)
  }
}
