import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { AdbTransport, AndroidDevice, AndroidUi, RemoteError } from "@reinkit/host"
import { installFixture } from "./ios-fixture.mjs"
import { requireSimulator } from "./ios-simulator.mjs"
import { verifyMcp } from "./monitor-mcp.mjs"

const wall = process.argv[2] === "--wall"
const mixed = process.argv[2] === "--mixed"
const targets = wall || mixed ? process.argv[3].trim().split(/\s+/) : process.argv.slice(2, 4)
assert(
  targets.length >= (mixed ? 1 : 2) && targets.length === new Set(targets).size,
  "Provide distinct dedicated Android emulator IDs",
)
const [first, second] = targets
const flags = process.argv.slice(mixed ? 5 : 4)
const supported = wall
  ? ["--mcp", "--layout-only"]
  : ["--audio", "--hevc", "--input", "--ax", "--mcp"]
assert(flags.every((flag) => (mixed ? flag === "--ios-input" : supported.includes(flag))))
const ios = mixed ? await requireSimulator(process.argv[4]?.toUpperCase()) : undefined
const layoutOnly = flags.includes("--layout-only")
const seconds = wall && !layoutOnly ? Number(process.env.WALL_SECONDS ?? 0) : 0
assert(Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 7200)
if (layoutOnly) assert(flags.length === 1, "Layout measurement never sends device input")
const adb = (...args) =>
  execFileSync(
    process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, "platform-tools", "adb") : "adb",
    args,
    { encoding: "utf8", timeout: 5000 },
  ).trim()
let uid
for (const serial of targets) {
  assert.match(serial, /^emulator-\d+$/)
  assert.match(
    adb("-s", serial, "emu", "avd", "name").split(/\r?\n/)[0],
    /^(ReinKit|Reach)_[\d_]+_ARM64$/,
  )
  assert.equal(adb("-s", serial, "shell", "id", "-u"), "2000")
  assert.equal(adb("-s", serial, "shell", "getenforce"), "Enforcing")
  const session = await new AndroidDevice(new AdbTransport(serial)).openSession({
    permissions: ["display.stream"],
    required: [],
  })
  try {
    const companion = (await session.describe()).capabilities["android.companion"]
    assert.equal(companion.state, "ready")
    assert.equal(companion.constraints.shellUid, 2000)
    assert(companion.constraints.appUid >= 10000)
    if (!wall && !mixed && serial === first) {
      uid = companion.constraints.appUid
      // Establish an independent expectation. An unexpected failure to switch must fail the test.
      try {
        const track = await session.openMedia({
          capability: "display.stream",
          surfaceId: "main",
          options: { quality: "ultra", codec: "avc1" },
        })
        await track.close()
      } catch (error) {
        if (!(error instanceof RemoteError && error.detail.data?.code === "CAPABILITY_UNAVAILABLE"))
          throw error
        flags.push("--expect-ultra-rejection")
        console.log("SDK rejected ultra (CAPABILITY_UNAVAILABLE), expecting a visible rollback")
      }
    }
    console.log(serial, "shell UID 2000, Companion UID", companion.constraints.appUid)
  } finally {
    await session.close()
  }
}
const forwards = () =>
  adb("forward", "--list")
    .split(/\r?\n/)
    .filter((row) => targets.includes(row.split(" ")[0]))
    .sort()
// No automatic permission clicks. Generate a short reference signal only for the
// explicitly selected, already authorized Companion on a dedicated emulator.
async function playTone() {
  const session = await new AndroidDevice(new AdbTransport(first)).openSession({
    permissions: ["control", "audio.playback", "audio.output"],
    required: [],
  })
  try {
    const state = (await session.invoke("audio.status"))["audio.playback"]
    assert.equal(state.constraints?.sourceId, `uid:${uid}`)
    await session.acquireControl()
    const pcm = Buffer.alloc(96000)
    for (let i = 0; i < 48000; i++)
      pcm.writeInt16LE(Math.round(2400 * Math.sin((2 * Math.PI * i) / 48)), i * 2)
    const result = await session.invoke("audio.play", {
      pcm: pcm.toString("base64"),
      channels: 1,
      sampleRate: 48000,
    })
    assert(result.accepted)
  } finally {
    await session.close()
  }
}

// In the input scenario only, use the debug Companion fixture for an independent
// count of Android framework events. No device input is injected by the runner.
function counters(serial) {
  const data = adb(
    "-s",
    serial,
    "shell",
    "run-as",
    "dev.reinkit.companion",
    "cat",
    "files/reinkit-counters.txt",
  )
  return Object.fromEntries(
    data.split(" ").map((field) => {
      const [key, value] = field.split("=")
      return [key, Number(value)]
    }),
  )
}

async function prepareInput(serial) {
  // The launcher can simply foreground an existing Activity. Recreate the debug
  // fixture task to reset both the counters and the bounded motion animation.
  const started = adb(
    "-s",
    serial,
    "shell",
    "am",
    "start",
    "-W",
    "-f",
    "0x10008000",
    "-n",
    "dev.reinkit.companion/.ui.UiFixtureActivity",
    ...(wall ? ["--es", "motion", "wall"] : []),
    ...(seconds ? ["--ei", "motionSeconds", String(seconds + 300)] : []),
  )
  assert.match(started, /Status:\s*ok/)
  const session = await new AndroidDevice(new AdbTransport(serial)).openSession({
    permissions: ["ui.observe"],
    required: [],
  })
  try {
    const ui = new AndroidUi(session.client, session.binding)
    const selector = {
      description: "ReinKit button",
      package: "dev.reinkit.companion",
      visible: true,
      clickable: true,
    }
    let [button] = await ui.wait(selector, { backend: "shell", timeoutMs: 4000 })
    // During Android's Activity entrance animation even a clickable node may
    // still move across the screen. Only take tap coordinates after it settles.
    if (!wall && serial === first) {
      // The outgoing Activity can briefly have a stable but hidden subtree.
      const deadline = performance.now() + 4000
      do {
        const nodes = await ui.stable({
          backend: "shell",
          quietMs: 350,
          timeoutMs: Math.max(1, Math.floor(deadline - performance.now())),
        })
        button = nodes.find(
          (n) =>
            n.description === selector.description &&
            n.package === selector.package &&
            n.visible &&
            n.clickable,
        )
      } while (!button && performance.now() < deadline)
    }
    assert(button?.visible && button.clickable)
    const { width, height } = await session.observe({ surfaceId: "main", include: [] })
    const [left, top, right, bottom] = button.bounds
    if (!wall && serial === first)
      flags.push(String((left + right) / (2 * width)), String((top + bottom) / (2 * height)))
    await sleep(200)
    return counters(serial)
  } finally {
    await session.close()
  }
}

if (mixed && flags.includes("--ios-input")) {
  await installFixture(process.argv[4].toUpperCase())
}
const before = forwards()
const mcp = flags.includes("--mcp")
if (!wall && (mcp || flags.includes("--ax"))) assert(flags.includes("--input"))
const baseline = flags.includes("--input") ? await prepareInput(first) : undefined
const peer = flags.includes("--input") ? await prepareInput(second) : undefined
const wallCounts = new Map()
if (wall && !layoutOnly) {
  for (const serial of targets) wallCounts.set(serial, await prepareInput(serial))
}
const home = mcp ? mkdtempSync("/tmp/reinkit-") : undefined
const args = mixed ? ["--mixed", ...targets, ios] : wall ? ["--wall", ...targets] : targets
let contacts
let exitCode
let measuredSeconds = 0
let sampledContacts = 0
const app = spawn(
  "apps/monitor/macos/build/Smoke.app/Contents/MacOS/Monitor",
  [...args, ...flags],
  {
    stdio: [mcp ? "pipe" : "ignore", "pipe", "inherit"],
    timeout: 300000 + seconds * 1000,
    env: { ...process.env, ...(home ? { HOME: home } : {}), REINKIT_WALL_SECONDS: String(seconds) },
  },
)
const completed = once(app, "close")
try {
  for await (const line of createInterface({ input: app.stdout })) {
    console.log(line)
    if (line.startsWith("Wall sample ")) {
      const sample = JSON.parse(line.slice("Wall sample ".length))
      assert.equal(sample.fps.length, targets.length)
      assert(Number.isSafeInteger(sample.footprintBytes) && sample.footprintBytes > 0)
      assert.equal(sample.count, sampledContacts + 10)
      assert(sample.seconds > measuredSeconds)
      measuredSeconds = sample.seconds
      sampledContacts = sample.count
    }
    if (line.startsWith("Wall contacts ")) {
      contacts = Number(line.split(" ").at(-1))
      assert(Number.isSafeInteger(contacts) && contacts >= 10 && contacts % 10 === 0)
    }
    if (home && line === "MCP ready") {
      await verifyMcp(home, targets)
      app.stdin.end("verified\n")
    }
    if (line === "Waiting for external AX") {
      execFileSync("xcrun", ["swift", "tools/monitor-ax.swift", String(app.pid), first, second], {
        stdio: "inherit",
        timeout: 15000,
      })
    }
    if (flags.includes("--audio") && line.startsWith("PCM played ")) await playTone()
  }
  exitCode = (await completed)[0]
} finally {
  if (app.exitCode === null && !app.signalCode) {
    app.kill()
    await completed
  }
  if (home) rmSync(home, { recursive: true, force: true })
}
// Check teardown even when a timing threshold failed.
assert(JSON.stringify(forwards()) === JSON.stringify(before), "ADB forwards changed")
console.log("PASS no leaked forwards")
if (baseline) {
  const now = counters(first)
  assert.equal(now.click - baseline.click, mcp ? 3 : 2, "mapped button tap and AXPress")
  assert.equal(now.down - baseline.down, 3, "unexpected contact count")
  assert.equal(now.up - baseline.up, 3, "missed release")
  assert(now.move - baseline.move >= 2, "missing continuous gesture")
  assert.equal(now.wheel - baseline.wheel, 1, "missing wheel")
  const other = counters(second)
  assert.equal(other.click - peer.click, mcp ? 1 : 0)
  assert.equal(other.down - peer.down, 1)
  assert.equal(other.up - peer.up, 1)
  assert.equal(other.wheel - peer.wheel, 0)
  console.log(
    `PASS Android counters: first click=${now.click - baseline.click} peer click=${other.click - peer.click} down=3 up=3 wheel=1 move=${now.move - baseline.move}`,
  )
}
for (const [serial, previous] of wallCounts) {
  const current = counters(serial)
  if (contacts === undefined && exitCode !== 0) {
    console.log(serial, "incomplete wall", {
      down: current.down - previous.down,
      up: current.up - previous.up,
      cancel: current.cancel - previous.cancel,
    })
    continue
  }
  assert.equal(current.down - previous.down, contacts, serial)
  assert.equal(current.up - previous.up, contacts, serial)
  assert(current.move - previous.move >= contacts, serial)
  assert.equal(current.cancel - previous.cancel, 0, serial)
  if (exitCode === 0) assert.equal(current.click - previous.click, mcp ? 1 : 0, serial)
  console.log(serial, "PASS", contacts, "contacts, moves", current.move - previous.move)
}
assert.equal(exitCode, 0, "macOS playback verification failed")
if (seconds > 0) {
  assert(measuredSeconds >= seconds, "wall stopped early")
  assert.equal(contacts, sampledContacts)
} else if (wall && !layoutOnly) assert.equal(contacts, 10)
