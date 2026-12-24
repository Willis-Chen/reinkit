import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { AdbTransport, AndroidDeviceSettings, decodeVideoFrame, RuntimeClient } from "@reinkit/host"

const serial = process.argv[2]
assert(/^emulator-\d+$/.test(serial ?? ""))
const adb = (...args) =>
  execFileSync(
    process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, "platform-tools", "adb") : "adb",
    ["-s", serial, ...args],
    { encoding: "utf8", timeout: 10000 },
  ).trim()
assert.match(adb("emu", "avd", "name").split(/\r?\n/)[0], /^(?:ReinKit|Reach)_[\d_]+_ARM64$/)
assert.equal(adb("shell", "getenforce"), "Enforcing")
const overlay = "overlay_display_devices"
const setting = (namespace, name) => adb("shell", "settings", "get", namespace, name)
const originals = ["user_rotation", "accelerometer_rotation"].map((key) => [
  key,
  setting("system", key),
])
assert(originals.every(([, value]) => /^(null|[0-3])$/.test(value)))
assert.equal(setting("global", overlay), "null", "Test requires an unused overlay display slot")
const events = []
const tunnel = await new AdbTransport(serial).connectRuntime()
let client,
  renew,
  rotated = false,
  created = false
async function waitFor(get, description) {
  for (let i = 0; i < 60; i++) {
    const result = await get()
    if (result) return result
    await delay(100)
  }
  console.error(
    events.map((e) => [e.type, e.data.surfaceId, e.data.geometryVersion, e.data.reason]),
  )
  throw new Error(`Timeout waiting for ${description}`)
}

try {
  const connection = await RuntimeClient.connect(
    { ...tunnel, onEvent: (e) => events.push(e) },
    { targetId: serial, versions: ["0.1"], mediaFormats: ["video/avc"] },
  )
  client = connection.client
  const { runtimeId } = connection.negotiated
  const permissions = ["display.stream", "device.manage", "device.read", "control"]
  const session = await client.request("session.open", {
    runtimeId,
    permissions,
    required: permissions,
  })
  const binding = { runtimeId, sessionId: session.sessionId }
  renew = setInterval(
    () => client.request("session.renew", binding).catch(() => clearInterval(renew)),
    4000,
  )
  await client.request("events.subscribe", {
    ...binding,
    types: ["surface.changed", "media.ended"],
  })
  const { controlEpoch } = await client.request("control.acquire", binding)
  const settings = new AndroidDeviceSettings(client, binding, controlEpoch)
  const secondaryApps = (await settings.info()).features.includes(
    "android.software.activities_on_secondary_displays",
  )
  const drains = []
  const open = async (surfaceId, expectContent = true) => {
    const track = await client.openMedia({
      ...binding,
      capability: "display.stream",
      surfaceId,
      options: { maxSize: 640, codec: "avc1" },
    })
    const stop = setTimeout(() => client.close(), 10000)
    try {
      assert.equal(track.format.surfaceId, surfaceId)
      const iterator = track.frames[Symbol.asyncIterator]()
      const frame = (await iterator.next()).value
      // Keep draining while the other track opens. Leaving the 64-frame queue
      // unattended would exercise slow-consumer teardown instead of display isolation.
      const drain = (async () => {
        while (!(await iterator.next()).done) {
          /* discard */
        }
      })()
      drains.push(drain.catch((error) => error))
      assert(frame?.keyframe)
      const pic = await decodeVideoFrame(track.format, [frame])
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
      if (expectContent) assert(new Set(gray).size >= 4, "Blank frame")
      return track
    } finally {
      clearTimeout(stop)
    }
  }
  adb("shell", "am", "start", "-W", "-a", "android.settings.SETTINGS")
  await delay(500)
  const main = await open("main")
  const rotatedTo = main.format.width < main.format.height ? 1 : 0
  rotated = true
  await settings.setRotation(rotatedTo)
  const changed = await waitFor(
    () =>
      events.find(
        (e) =>
          e.type === "surface.changed" &&
          e.data.surfaceId === "main" &&
          e.data.geometryVersion > main.format.geometryVersion,
      ),
    "main geometry",
  )
  await waitFor(
    () =>
      events.some(
        (e) =>
          e.type === "media.ended" &&
          e.data.streamId === main.streamId &&
          e.data.reason === "GEOMETRY_CHANGED",
      ),
    "old stream closure",
  )
  await main.close()
  const newer = await open("main")
  assert.notEqual(newer.streamId, main.streamId)
  assert(newer.format.geometryVersion >= changed.data.geometryVersion)
  assert.equal(newer.format.width, main.format.height)
  assert.equal(newer.format.height, main.format.width)
  console.log(
    serial,
    "rotated",
    main.format.width,
    main.format.height,
    "to",
    newer.format.width,
    newer.format.height,
    "events and fresh subscription OK",
  )

  created = true
  adb("shell", "settings", "put", "global", overlay, "640x480/180")
  const extra = await waitFor(
    () =>
      events.find(
        (e) =>
          e.type === "surface.changed" &&
          /^display:\d+$/.test(e.data.surfaceId) &&
          !session.surfaces.some((s) => s.surfaceId === e.data.surfaceId),
      ),
    "overlay display",
  )
  const id = extra.data.surfaceId
  assert(
    (await settings.displays()).displays.some(
      (d) => d.id === id && d.width === 640 && d.height === 480,
    ),
  )
  if (secondaryApps)
    adb(
      "shell",
      "am",
      "start",
      "--display",
      id.split(":")[1],
      "-f",
      "0x18000000",
      "-a",
      "android.settings.DISPLAY_SETTINGS",
    )
  await delay(1200)
  const secondary = await open(id, secondaryApps)
  if (!secondaryApps) console.log(serial, "secondary activities unavailable, empty overlay only")
  assert.deepEqual([secondary.format.width, secondary.format.height].sort(), [480, 640])
  assert.equal(secondary.format.geometryVersion, extra.data.geometryVersion)
  adb("shell", "settings", "delete", "global", overlay)
  await waitFor(
    () => events.some((e) => e.type === "media.ended" && e.data.streamId === secondary.streamId),
    "removed display closure",
  )
  await secondary.close()
  await assert.rejects(
    client.openMedia({ ...binding, capability: "display.stream", surfaceId: id }),
  )
  assert(!events.some((e) => e.type === "media.ended" && e.data.streamId === newer.streamId))
  await newer.close()
  for (const drain of drains) assert.equal(await drain, undefined)
  console.log(serial, "main +", id, "simultaneous decode, hot removal and stale ID rejection OK")
  await client.request("session.close", binding)
} finally {
  clearInterval(renew)
  client?.close()
  await tunnel.close()
  if (created && setting("global", overlay) === "640x480/180")
    adb("shell", "settings", "delete", "global", overlay)
  adb("shell", "input", "keyevent", "KEYCODE_HOME")
  if (rotated) {
    const [angle, automatic] = originals.map(([, value]) => value)
    if (Number(adb("shell", "getprop", "ro.build.version.sdk")) >= 30) {
      if (automatic === "1") adb("shell", "wm", "user-rotation", "free")
      else adb("shell", "wm", "user-rotation", "lock", angle === "null" ? "0" : angle)
      await delay(300)
    }
    for (const [key, value] of originals) {
      if (value === "null") adb("shell", "settings", "delete", "system", key)
      else adb("shell", "settings", "put", "system", key, value)
    }
    await delay(300)
    for (const [key, value] of originals) assert.equal(setting("system", key), value)
  }
  assert.equal(setting("global", overlay), "null")
}
