import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { Writable } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { decodeVideoFrame, RuntimeClient, recordVideo } from "@reinkit/host"

// Explicit integration gate. No files, screenshots, tokens, or frame data in logs.
// Use a visible test surface with contrast. An all black output must fail this gate.
const [, , serial, surfaceId = "main"] = process.argv
assert(/^[A-Za-z0-9_.:-]+$/.test(serial ?? ""), "Expected SERIAL [surfaceId]")
const exe = process.env.ANDROID_HOME
  ? join(process.env.ANDROID_HOME, "platform-tools", "adb")
  : "adb"
const adb = (...args) =>
  execFileSync(exe, ["-s", serial, ...args], { encoding: "utf8", timeout: 5000 }).trim()
assert.equal(adb("shell", "id", "-u"), "2000")
const [pid, socket, token] = adb("exec-out", "cat", "/data/local/tmp/reinkit/state").split(/\r?\n/)
assert.equal(pid, adb("shell", "pidof", "reinkit.shell"))
const port = Number(adb("forward", "tcp:0", `localabstract:${socket}`))
assert(Number.isInteger(port) && port > 0)
try {
  const { client, negotiated } = await RuntimeClient.connect(
    { port, token },
    { targetId: serial, versions: ["0.1"], mediaFormats: ["video/avc", "video/hevc"] },
  )
  try {
    const { runtimeId } = negotiated
    const session = await client.request("session.open", {
      runtimeId,
      permissions: ["display.stream"],
      required: ["display.stream"],
    })
    const binding = { runtimeId, sessionId: session.sessionId }
    const codecs = session.capabilities["display.stream"].constraints.codecs
    assert(codecs.includes("avc1"))
    for (const codec of codecs) {
      await client.request("session.renew", binding)
      const params = {
        ...binding,
        capability: "display.stream",
        surfaceId,
        options: { codec, maxSize: 640, fps: 20, quality: "medium" },
      }
      const track = await client.openMedia(params)
      const timeout = setTimeout(() => client.close(), 12000)
      try {
        const it = track.frames[Symbol.asyncIterator]()
        const first = (await it.next()).value
        assert(first?.keyframe, "First frame missing or undecodable")
        const control = { ...binding, streamId: track.streamId }
        await client.request("media.configure", { ...control, options: { bitrate: 2000000 } })
        const second = await client.openMedia({
          ...params,
          options: { ...params.options, bitrate: 2000000 },
        })
        try {
          assert.notEqual(second.streamId, track.streamId)
          await client.request("media.requestKeyframe", control)
          const joined = (await second.frames[Symbol.asyncIterator]().next()).value
          assert(joined?.keyframe)
        } finally {
          await second.close()
        }
        const frames = [first]
        do {
          const next = (await it.next()).value
          assert(next?.ptsUs > frames.at(-1).ptsUs)
          frames.push(next)
        } while (frames.length < 3 || !frames.slice(1).some((f) => f.keyframe))
        const pic = await decodeVideoFrame(track.format, frames)
        assert.equal(pic.frameSeq, frames.at(-1).frameSeq)
        assert.equal(pic.data.readUInt32BE(16), track.format.width)
        assert.equal(pic.data.readUInt32BE(20), track.format.height)
        const gray = execFileSync(
          "ffmpeg",
          [
            "-loglevel",
            "error",
            "-f",
            "image2pipe",
            "-i",
            "pipe:0",
            "-pix_fmt",
            "gray",
            "-f",
            "rawvideo",
            "pipe:1",
          ],
          { input: pic.data },
        )
        assert(
          new Set(gray).size >= 4,
          "Blank display, retest with a visible, non-protected test screen",
        )
        const chunks = []
        await recordVideo(
          track.format,
          frames,
          new Writable({
            write(chunk, _encoding, cb) {
              chunks.push(chunk)
              cb()
            },
          }),
        )
        const pts = execFileSync(
          "ffprobe",
          ["-loglevel", "error", "-show_entries", "packet=pts_time", "-of", "csv=p=0", "-"],
          { input: Buffer.concat(chunks), encoding: "utf8" },
        )
          .trim()
          .split("\n")
          .map(Number)
        assert.equal(pts.length, frames.length)
        for (const [i, f] of frames.entries())
          assert(Math.abs(pts[i] - Number(f.ptsUs - first.ptsUs) / 1e6) < 0.001)
        console.log(
          serial,
          surfaceId,
          codec,
          track.format.width,
          track.format.height,
          "frames",
          frames.length,
          "decode, recording timestamps, keyframe, bitrate and fan-out OK",
        )
      } finally {
        clearTimeout(timeout)
        await track.close()
      }
      await sleep(250)
    }
    await client.request("session.close", binding)
  } finally {
    client.close()
  }
} finally {
  adb("forward", "--remove", `tcp:${port}`)
}
