// Runs only against an explicit, dedicated simulator. Never log UI text, images or input.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { installFixture } from "./ios-fixture.mjs"
import { requireSimulator } from "./ios-simulator.mjs"
import { client } from "./mcp-client.mjs"

const contract = JSON.parse(
  readFileSync(new URL("../protocol/fixtures/mcp.json", import.meta.url), "utf8"),
)

const targetId = process.argv[2]
assert(targetId, "Select a ReinKit emulator serial or ios:<UDID>")
const ios = targetId.startsWith("ios:")
const adb = (...args) =>
  execFileSync("adb", ["-s", targetId, ...args], { encoding: "utf8", timeout: 10000 }).trim()
const counters = () =>
  Object.fromEntries(
    [
      ...adb(
        "shell",
        "run-as",
        "dev.reinkit.companion",
        "cat",
        "files/reinkit-counters.txt",
      ).matchAll(/(\w+)=(\d+)/g),
    ].map(([, key, value]) => [key, Number(value)]),
  )
if (ios) {
  const udid = targetId.slice(4)
  await requireSimulator(udid)
  await installFixture(udid)
} else {
  assert.match(targetId, /^emulator-\d+$/)
  assert.match(adb("emu", "avd", "name").split(/\r?\n/)[0], /^ReinKit_[\d_]+_ARM64$/)
  assert.equal(adb("shell", "id", "-u"), "2000")
  const ps = adb("shell", "ps", "-n", "-o", "UID,PID,NAME")
  assert.match(ps, /^\s*2000\s+\d+\s+reinkit\.shell$/m)
  assert.match(ps, /^\s*[1-9]\d{4,}\s+\d+\s+dev\.reinkit\.companion$/m)
  assert.match(
    adb(
      "shell",
      "am",
      "start",
      "-W",
      "-f",
      "0x10008000",
      "-n",
      "dev.reinkit.companion/.ui.UiFixtureActivity",
    ),
    /Status:\s*ok/,
  )
}
await sleep(800)
const { rpc, send, tool, close } = client("--control", "--image", targetId)
try {
  await rpc("initialize", { protocolVersion: "2025-11-25" })
  send("notifications/initialized", {})
  const { tools } = await rpc("tools/list", {})
  assert.deepEqual(
    tools.map((t) => t.name),
    contract.control,
  )
  const { devices } = await tool("device", { op: "list" })
  assert.equal(devices.length, 1)
  assert.equal(devices[0].session, "closed")
  assert.equal(devices[0].targetId, targetId)
  await tool("device", { op: "connect", targetId: "not-shared" }, "TARGET_NOT_SHARED")
  const d = await tool("device", { op: "connect", targetId })
  for (const action of contract.actions[d.platform]) assert(d.actions.includes(action), action)
  assert(!d.text)
  const full = await tool("observe", { targetId })
  const { filter } = contract.observe
  const filtered = await tool("observe", { targetId, filter })
  assert.equal(filtered.nodes.length, 1)
  const start = performance.now()
  const shot = await rpc("tools/call", {
    name: "observe",
    arguments: { targetId, ...contract.observe },
  })
  if (shot.isError) throw new Error(`capture ${shot.content[0].text}`)
  const elapsedMs = Math.round(performance.now() - start)
  const view = shot.structuredContent
  const png = Buffer.from(shot.content.find((c) => c.type === "image").data, "base64")
  assert.equal(png.readUInt32BE(0), 0x89504e47)
  assert.equal(png.readUInt32BE(16), view.image.width)
  assert.equal(png.readUInt32BE(20), view.image.height)
  assert(!JSON.stringify(view).includes("iVBOR"))
  assert.equal(view.image.alignment, "bracketed")
  assert.equal(view.image.source, "display.snapshot")
  assert(!("streamId" in view.image))
  // Android screenshots start in screen pixels. MCP caps each requested footprint
  // independently, so a narrow crop can contain more pixels than the scaled full view.
  const checkSize = (image, width, height) => {
    const scale = Math.min(1, 1440 / Math.max(width, height))
    assert.equal(image.width, Math.max(1, Math.floor(width * scale)))
    assert.equal(image.height, Math.max(1, Math.floor(height * scale)))
  }
  if (!ios) checkSize(view.image, view.width, view.height)
  assert.equal(view.nodes.length, 1)
  const [l, t, r, b] = view.nodes[0].bounds
  const action = {
    type: "tap",
    target: {
      x: Math.floor(((l + r) * view.image.width) / (2 * view.width)),
      y: Math.floor(((t + b) * view.image.height) / (2 * view.height)),
    },
  }
  const input = {
    targetId,
    space: "image",
    observationId: view.observationId,
    actionId: "rk.seq.1",
    action,
  }
  await tool("act", { ...input, observationId: filtered.observationId }, "STALE_OBSERVATION")
  const before = ios ? 0 : counters().click
  const receipt = await tool("act", input)
  assert.equal(receipt.status, "dispatched", receipt.code)
  assert.equal((await tool("wait", { targetId, actionId: input.actionId })).status, "dispatched")
  await tool("act", input, "ACTION_ALREADY_SUBMITTED")
  const next = await tool("wait", {
    targetId,
    until: ios ? { name: "Tap 1" } : filter,
    timeoutMs: 4000,
  })
  assert(next.matched)
  await tool("device", { op: "reconnect", targetId })
  const fresh = await tool("observe", { targetId, filter })
  await tool(
    "act",
    { ...input, space: "screen", observationId: fresh.observationId },
    "ACTION_ALREADY_SUBMITTED",
  )
  await tool("wait", { targetId, actionId: input.actionId }, "ACTION_UNKNOWN")
  if (!ios) assert.equal(counters().click - before, 1)
  const single = await rpc("tools/call", {
    name: "observe",
    arguments: { targetId, include: ["image"] },
  })
  assert(
    single.content.some((c) => c.type === "image") && !single.structuredContent.nodes,
    "Image-only recapture",
  )
  const gesture = async (sequence, action, expected) => {
    const v = await tool("observe", { targetId, filter })
    assert.equal(v.nodes.length, 1, "Fixture must remain visible")
    const result = await tool("act", {
      targetId,
      observationId: v.observationId,
      actionId: `rk.seq.${sequence}`,
      action,
    })
    assert.equal(result.status, "dispatched", result.code)
    if (ios) {
      const state = await tool("wait", { targetId, until: { name: expected }, timeoutMs: 3000 })
      assert(state.matched, expected)
    } else await sleep(180)
  }
  const startCounts = ios ? undefined : counters()
  const center = (y) => ({ x: Math.floor(view.width / 2), y: Math.floor(view.height * y) })
  await gesture(2, { type: "longPress", target: center(ios ? 0.4 : 0.7), durationMs: 800 }, "Held")
  await gesture(
    3,
    { type: "drag", start: center(0.65), end: center(0.85), durationMs: 300 },
    "Down",
  )
  if (!ios) {
    const end = counters()
    assert.equal(end.down - startCounts.down, 2)
    assert.equal(end.up - startCounts.up, 2)
    assert(end.move > startCounts.move)
    assert.equal(end.cancel, startCounts.cancel)
    assert.equal(end.click - before, 1)
  }
  const region = { x: l, y: t, width: r - l, height: b - t }
  const cropped = await rpc("tools/call", {
    name: "observe",
    arguments: { targetId, region, include: ["image"] },
  })
  assert(!cropped.isError, cropped.isError ? cropped.content[0].text : "crop")
  const { image, observationId } = cropped.structuredContent
  assert.equal(image.alignment, "bracketed")
  assert(image.region.x >= l - 0.001 && image.region.y >= t - 0.001)
  if (ios) assert(image.width < view.image.width && image.height < view.image.height)
  else checkSize(image, region.width, region.height)
  const data = Buffer.from(cropped.content.find((c) => c.type === "image").data, "base64")
  assert.equal(data.readUInt32BE(16), image.width)
  assert.equal(data.readUInt32BE(20), image.height)
  const inside = {
    type: "tap",
    target: { x: Math.floor(image.width / 2), y: Math.floor(image.height / 2) },
  }
  const click = await tool("act", { ...input, actionId: "rk.seq.4", observationId, action: inside })
  assert.equal(click.status, "dispatched", click.code)
  if (ios)
    assert((await tool("wait", { targetId, until: { name: "Tap 2" }, timeoutMs: 4000 })).matched)
  else {
    await sleep(350)
    assert.equal(counters().click - before, 2)
  }
  await tool("device", { op: "disconnect", targetId })
  assert.equal((await tool("device", { op: "status", targetId })).session, "closed")
  console.log(
    JSON.stringify({
      platform: d.platform,
      tools: tools.length,
      clicks: 2,
      crop: [image.width, image.height],
      cropBytes: data.length,
      gestures: ["longPress", "drag"],
      captureMs: elapsedMs,
      screen: [view.width, view.height],
      image: [view.image.width, view.image.height],
      pngBytes: png.length,
      fullBytes: Buffer.byteLength(JSON.stringify(full)),
      filteredBytes: Buffer.byteLength(JSON.stringify(filtered)),
      fullNodes: full.nodes.length,
      filteredNodes: filtered.nodes.length,
    }),
  )
} finally {
  await close()
}
