// One dedicated blank emulator per process. Use the Debug page, never real content.
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { AdbTransport, AndroidDevice } from "@reinkit/host"
import { checkEmulators, checkRuntime, quantiles, startFixture } from "./soak-device.mjs"

const [, , serial, duration, ...flags] = process.argv
const seconds = Number(duration)
assert(flags.length === 0 || (flags.length === 1 && flags[0] === "--matched"))
assert(Number.isInteger(seconds) && seconds >= 30 && seconds <= 7200)
const matched = flags.length === 1
const checkForwards = checkEmulators([serial])
const adb = process.env.ANDROID_HOME
  ? join(process.env.ANDROID_HOME, "platform-tools", "adb")
  : "adb"
const run = promisify(execFile)
const shell = async (cmd) =>
  (await run(adb, ["-s", serial, "shell", cmd], { timeout: 8000 })).stdout
const foreground =
  "dumpsys activity activities | grep mResumedActivity | grep -c dev.reinkit.companion/.ui.UiFixtureActivity"
const log = (data) => console.log(JSON.stringify({ time: Date.now(), ...data }))

// Read the Android counters asynchronously so dumpsys cannot block SDK delivery.
async function resources() {
  const out = await shell(
    [
      foreground,
      "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo",
      "s=$(pidof surfaceflinger); p=$(pidof reinkit.shell); a=$(pidof dev.reinkit.companion)",
      'for i in $s $p $a; do echo pid=$i; dumpsys meminfo $i | grep -E "^ +Native Heap +|^ +TOTAL +"; done',
      'grep -E "VmRSS|Threads" /proc/$p/status; ls /proc/$p/fd | wc -l',
      'run-as dev.reinkit.companion sh -c "grep -E \\"VmRSS|Threads\\" /proc/$a/status; ls /proc/$a/fd | wc -l"',
    ].join("\n"),
  )
  assert(out.startsWith("1\n"), "fixture lost foreground")
  const [total, available] = [...out.matchAll(/^Mem\w+:\s+(\d+)/gm)].map((m) => Number(m[1]))
  const processes = [
    ...out.matchAll(/^pid=(\d+)\s+Native Heap\s+(\d+)\s+(\d+)[^\n]*\n\s*TOTAL\s+(\d+)/gm),
  ].map((m) => m.slice(1).map(Number))
  const counts = [...out.matchAll(/^VmRSS:\s+(\d+) kB\s+Threads:\s+(\d+)\s+(\d+)/gm)].map((m) =>
    m.slice(1).map(Number),
  )
  assert(total && available && processes.length === 3 && counts.length === 2, "missing memory data")
  return {
    total,
    available,
    sf: processes[0],
    runtime: [...processes[1], ...counts[0]],
    app: [...processes[2], ...counts[1]],
  }
}

// Measure changes to the blue marker's centre on a small crop in memory.
// Encoding another identical picture does not count as a visual update.
function motion(height) {
  let prev, failure
  const decoder = spawn(
    "ffmpeg",
    [
      "-v",
      "error",
      "-xerror",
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
      `crop=iw:ih/2:0:${Math.floor((height * 7) / 24)},scale=72:64,format=rgb24`,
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
  const done = once(decoder, "close").catch((e) => {
    failure = e
    return [null]
  })
  const size = 72 * 64 * 3
  const stats = { decoded: 0, missing: 0, updates: 0 }
  let pending = Buffer.alloc(0)
  decoder.stdin.on("error", (e) => {
    failure = e
  })
  decoder.stdout.on("data", (bytes) => {
    pending = Buffer.concat([pending, bytes])
    while (pending.length >= size) {
      let sum = 0,
        n = 0
      for (let i = 0; i < size; i += 3) {
        const b = pending[i + 2]
        if (b > 135 && b - pending[i] > 75 && b - pending[i + 1] > 75) {
          sum += (i / 3) % 72
          n++
        }
      }
      stats.decoded++
      if (n < 40) stats.missing++
      else {
        const x = sum / n
        if (prev !== undefined && Math.abs(x - prev) > 0.5) stats.updates++
        prev = x
      }
      pending = pending.subarray(size)
    }
  })
  return {
    stats,
    async write(data, final) {
      if (failure) throw failure
      if (final) {
        decoder.stdin.end(data)
        return
      }
      decoder.stdin.write(data)
      if (!decoder.stdin.write(Buffer.from([0, 0, 0, 1, 9, 240])))
        await once(decoder.stdin, "drain")
    },
    async close() {
      if (!decoder.stdin.writableEnded) decoder.stdin.end()
      const [code] = await done
      if (failure) throw failure
      assert.equal(code, 0)
      assert(stats.decoded > 0)
      assert.equal(pending.length, 0)
    },
  }
}

const options = {
  permissions: ["display.stream", "diagnostics"],
  required: ["display.stream", "diagnostics"],
  frameObservations: false,
}
const device = new AndroidDevice(new AdbTransport(serial))
async function health(session, active) {
  const { activeSessions, tracks } = await session.invoke("runtime.health")
  const { constraints } = (await session.describe()).capabilities["display.stream"]
  assert.equal(activeSessions, 1)
  assert.equal(tracks.length, active)
  assert.equal(constraints.encoders.length, active)
  const enc = constraints.encoders[0]
  return {
    activeSessions,
    tracks: tracks.length,
    encoders: constraints.encoders.length,
    source: constraints.encoder,
    encoded: enc?.frames,
    bitrate: enc?.averageBitrate,
  }
}

async function measure(session) {
  await checkRuntime(session)
  const { source } = await health(session, 0)
  startFixture(serial, "wall", seconds + 150)
  await sleep(2500)
  const base = await resources()
  log({ stage: "before", ...base })
  const track = await session.openMedia({
    capability: "display.stream",
    surfaceId: "main",
    options: { quality: "low", codec: "avc1", ...(matched ? { maxSize: 512 } : {}) },
  })
  let reader,
    decoder,
    fault,
    closing = false
  try {
    const { width, height, codec } = track.format
    log({ stage: "format", width, height, codec, source })
    // The API 29 software encoder caps the long edge at 640 and aligns to 16.
    const expected = source === "software-avc" ? [368, 640] : [432, 768]
    assert.deepEqual([width, height], matched ? [288, 512] : expected)
    assert.equal(codec, "avc1")
    const gaps = []
    let last,
      sequence,
      skips = 0,
      frames = 0,
      discontinuities = 0
    decoder = motion(height)
    reader = (async () => {
      for await (const frame of track.frames) {
        const now = performance.now()
        if (last) gaps.push(now - last)
        last = now
        frames++
        if (sequence !== undefined && frame.frameSeq !== sequence + 1) skips++
        sequence = frame.frameSeq
        if (frame.discontinuity) discontinuities++
        await decoder.write(frame.data, closing)
        if (closing) return
      }
      assert(closing, "stream closed early")
    })().catch((e) => {
      fault = e
    })
    await sleep(3000)
    if (fault) throw fault
    assert(frames > 0 && decoder.stats.updates > 0, "missing fixture motion in warmup")
    let prevFrames = frames,
      prevUpdates = decoder.stats.updates
    const initial = frames
    const baseline = { ...decoder.stats }
    let firstGap = gaps.length
    const start = performance.now()
    let previous = start
    for (let i = 0; ; i += 30) {
      const target = Math.min(seconds, i)
      const deadline = start + 1000 * target
      while (performance.now() < deadline) await sleep(deadline - performance.now())
      if (fault) throw fault
      const now = performance.now()
      const elapsed = (now - start) / 1000
      const interval = gaps.slice(firstGap)
      firstGap = gaps.length
      const sample = {
        stage: "live",
        elapsed,
        frames: frames - initial,
        updates: decoder.stats.updates - baseline.updates,
        missing: decoder.stats.missing - baseline.missing,
        decoded: decoder.stats.decoded - baseline.decoded,
        fps: target ? ((frames - prevFrames) * 1000) / (now - previous) : undefined,
        changes: target
          ? ((decoder.stats.updates - prevUpdates) * 1000) / (now - previous)
          : undefined,
        gap: interval.length ? quantiles(interval) : undefined,
        stalls: interval.filter((x) => x > 250).length,
        skips,
        discontinuities,
      }
      previous = now
      prevFrames = frames
      prevUpdates = decoder.stats.updates
      const info = await resources()
      log({ ...sample, ...info, ...(await health(session, 1)) })
      for (const key of ["sf", "runtime", "app"])
        assert.equal(info[key][0], base[key][0], `${key} restarted`)
      assert(
        info.available > 128 * 1024 && info.sf[1] - base.sf[1] < 16 * 1024,
        "guest memory guard",
      )
      if (target) assert(sample.changes > 0 && sample.fps > 0, "no visible animation")
      if (target === seconds) {
        const all = gaps.slice(initial - 1, firstGap)
        log({
          stage: "summary",
          elapsed,
          frames: sample.frames,
          updates: sample.updates,
          gap: quantiles(all),
          stalls: all.filter((x) => x > 250).length,
        })
        // End on a real picture beyond the timed window, never on a bare AUD.
        closing = true
        await Promise.race([reader, sleep(2000, undefined, { ref: false })])
        break
      }
    }
  } finally {
    closing = true
    try {
      await track.close()
    } finally {
      await reader
      if (decoder) await decoder.close()
    }
  }
  if (fault) throw fault
}
try {
  const session = await device.openSession(options)
  try {
    await measure(session)
    const closed = performance.now()
    for (const s of [1, 30, 60]) {
      await sleep(Math.max(0, closed + s * 1000 - performance.now()))
      log({ stage: `stop${s}`, ...(await resources()), ...(await health(session, 0)) })
    }
  } finally {
    await session.close()
  }
  checkForwards()
  const next = await device.openSession(options)
  try {
    log({ stage: "recheck", ...(await health(next, 0)) })
  } finally {
    await next.close()
  }
} finally {
  checkForwards()
}
log({ stage: "closed" })
