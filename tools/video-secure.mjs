import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { decodeVideoFrame } from "@reinkit/host"
import { deviceTest } from "./device-test.mjs"

// Only the debug fixture. Check one live track across both transitions, without saving images.
await deviceTest(
  process.argv[2],
  ["display.stream"],
  async ({ client, binding, shell, request }) => {
    const api = Number(shell("getprop ro.build.version.sdk"))
    const old = api <= 30 && shell("getprop ro.build.version.codename") !== "S"
    const show = (secure) => {
      const activity = "dev.reinkit.companion/.ui.UiFixtureActivity"
      const started = shell(`am start -W -f 0x10008000 -n ${activity} --ez secure ${secure}`)
      assert.match(started, /Status: ok/)
    }
    show(false)
    const timeout = setTimeout(() => client.close(), 18000)
    try {
      const track = await client.openMedia({
        ...binding,
        capability: "display.stream",
        surfaceId: "main",
        options: { codec: "avc1", maxSize: 480, fps: 10 },
      })
      try {
        let latest
        const drain = (async () => {
          for await (const frame of track.frames) {
            if (frame.keyframe) latest = frame
          }
        })()
        drain.catch(() => client.close())
        for (const [index, target] of [255, old ? 136 : 0, 255].entries()) {
          if (index) show(index === 1)
          let level
          await sleep(500)
          for (let attempt = 0; attempt < 5; attempt++) {
            const before = latest
            await request("media.requestKeyframe", { streamId: track.streamId })
            for (let i = 0; i < 30 && latest === before; i++) await sleep(40)
            assert(latest && latest !== before, "No fresh keyframe after window change")
            const picture = await decodeVideoFrame(track.format, [latest])
            const sample = execFileSync(
              "ffmpeg",
              [
                "-v",
                "error",
                "-i",
                "pipe:0",
                "-vf",
                "crop=iw/4:ih/8:iw*3/8:ih*0.7,scale=1:1",
                "-pix_fmt",
                "gray",
                "-f",
                "rawvideo",
                "pipe:1",
              ],
              { input: picture.data },
            )
            assert.equal(sample.length, 1)
            level = sample[0]
            if (Math.abs(level - target) < 30) break
          }
          console.log("API", api, "fixture step", index, "luma", level, "expected", target)
          assert(Math.abs(level - target) < 30, "Unexpected fixture frame")
        }
      } finally {
        await track.close()
      }
    } finally {
      clearTimeout(timeout)
      shell("input keyevent KEYCODE_HOME")
    }
  },
)
