import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { RuntimeClient } from "@reinkit/host"

const [, , serial, mode = "status", codec = "pcm_s16le"] = process.argv
assert(/^emulator-\d+$/.test(serial ?? ""))
assert(["status", "deny", "playback", "microphone"].includes(mode))
assert(["mp4a.40.2", "opus", "pcm_s16le"].includes(codec))
const adb = (...args) =>
  execFileSync(
    process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, "platform-tools", "adb") : "adb",
    ["-s", serial, ...args],
    { encoding: "utf8", timeout: 10000 },
  ).trim()
const shell = (...args) => adb("shell", ...args)
assert.match(adb("emu", "avd", "name").split(/\r?\n/)[0], /^(?:ReinKit|Reach)_[\d_]+_ARM64$/)
assert.equal(shell("id", "-u"), "2000")
assert.equal(shell("getenforce"), "Enforcing")
const sdk = Number(shell("getprop", "ro.build.version.sdk"))
const app = "dev.reinkit.companion"
const uid = shell("pm", "list", "packages", "-U", app).match(/uid:(\d+)/)?.[1]
assert(uid && Number(uid) >= 10000)
const source =
  mode === "microphone" || (sdk < 29 && mode === "deny")
    ? { capability: "audio.microphone" }
    : { capability: "audio.playback", sourceId: `uid:${uid}` }
const [pid, name, token] = adb("exec-out", "cat", "/data/local/tmp/reinkit/state").split(/\r?\n/)
assert.equal(shell("pidof", "reinkit.shell"), pid)
const port = Number(adb("forward", "tcp:0", `localabstract:${name}`))
let client, renew
try {
  const connection = await RuntimeClient.connect(
    { port, token, timeoutMs: 5000 },
    {
      targetId: serial,
      versions: ["0.1"],
      mediaFormats: ["audio/raw", "audio/mp4a-latm", "audio/opus"],
    },
  )
  client = connection.client
  const { runtimeId } = connection.negotiated
  const { sessionId } = await client.request("session.open", {
    runtimeId,
    permissions: ["audio.microphone", "audio.playback", "audio.output", "control"],
    required: [],
  })
  const binding = { runtimeId, sessionId }
  renew = setInterval(
    () => client.request("session.renew", binding).catch(() => clearInterval(renew)),
    4000,
  )
  const { controlEpoch } = await client.request("control.acquire", binding)
  const invoke = (operation, params = {}) =>
    client.request("android.invoke", { ...binding, controlEpoch, operation, params })
  const status = async () => (await invoke("audio.status"))[source.capability]
  const initial = await status()
  console.log("API", sdk, source.capability, initial.state, initial.reason)
  assert.equal(
    initial.state,
    sdk < 29 && source.capability === "audio.playback" ? "unsupported" : "needsConsent",
  )
  assert(Array.isArray((await invoke("audio.routes")).devices))
  await assert.rejects(client.openMedia({ ...binding, ...source, options: { codec } }))
  if (mode !== "status") {
    const result = await invoke("audio.consent", source)
    assert(result.accepted)
    console.log("Complete the consent flow on the dedicated emulator", mode)
    const deadline = Date.now() + 60000
    while (true) {
      const state = await status()
      if (mode === "deny" && state.reason === "denied") break
      if (mode !== "deny" && state.state === "ready") break
      if (state.reason !== "pending" || Date.now() > deadline)
        throw new Error(`Consent failed: ${state.reason}`)
      await sleep(200)
    }
    if (mode !== "deny") {
      if (mode === "playback")
        await assert.rejects(
          client.openMedia({
            ...binding,
            ...source,
            sourceId: `uid:${Number(uid) + 1}`,
            options: { codec },
          }),
        )
      const stream = await client.openMedia({ ...binding, ...source, options: { codec } })
      assert.equal(stream.format.codec, codec)
      try {
        const pcm = Buffer.alloc(96000)
        for (let i = 0; i < 48000; i++)
          pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * i) / 48)), 2 * i)
        if (mode === "playback")
          await invoke("audio.play", {
            sampleRate: 48000,
            channels: 1,
            pcm: pcm.toString("base64"),
          })
        const observer = await client.openMedia({ ...binding, ...source, options: { codec } })
        let frames = 0,
          last = 0n,
          peak = 0,
          tone = 0,
          phase
        let secondary = 0
        const check = async () => {
          try {
            for await (const frame of observer.frames) {
              assert(frame.data.length > 0)
              if (++secondary >= 5) break
            }
          } finally {
            await observer.close()
          }
        }
        const count = check()
        const deadline = setTimeout(() => stream.close().catch(() => {}), 8000)
        try {
          for await (const frame of stream.frames) {
            assert(frame.ptsUs > last && frame.data.length > 0)
            last = frame.ptsUs
            if (codec === "pcm_s16le") {
              const bytes = Buffer.from(frame.data)
              assert.equal(bytes.length, 1920)
              let re = 0,
                im = 0
              for (let i = 0; i < bytes.length / 2; i++) {
                const sample = bytes.readInt16LE(2 * i)
                peak = Math.max(peak, Math.abs(sample))
                re += sample * Math.cos((i * 2 * Math.PI) / 48)
                im += sample * Math.sin((i * 2 * Math.PI) / 48)
              }
              tone = Math.max(tone, Math.hypot(re, im) / 480)
            }
            if (++frames === 40) phase = (await status()).constraints?.phase
            if (frames >= 55) break
          }
        } finally {
          clearTimeout(deadline)
          await observer.close()
          await count
        }
        console.log({
          codec,
          frames,
          secondary,
          ...(codec === "pcm_s16le" ? { peak, tone: Math.round(tone) } : {}),
          phase,
        })
        assert.equal(secondary, 5)
        assert(["capturing", "silent"].includes(phase))
        assert.equal(frames, 55)
        if (mode === "playback" && codec === "pcm_s16le")
          assert(tone > 100, "1 kHz reference tone absent")
      } finally {
        await stream.close()
      }
      await sleep(500)
      assert.equal((await status()).state, "needsConsent")
    }
  }
  await client.request("session.close", binding)
  console.log("Audio verification passed")
} finally {
  clearInterval(renew)
  client?.close()
  adb("forward", "--remove", `tcp:${port}`)
}
