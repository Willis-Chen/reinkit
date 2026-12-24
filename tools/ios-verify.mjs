import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { IOSDevice, IOSInput } from "@reinkit/host"
import { fixtureId, installFixture } from "./ios-fixture.mjs"
import { requireSimulator, simctl } from "./ios-simulator.mjs"
import { verifyMcp } from "./monitor-mcp.mjs"

const udid = process.argv[2]?.toUpperCase()
const device = new IOSDevice(await requireSimulator(udid))
const permissions = ["ui.observe", "display.stream"]
const session = await device.openSession({ permissions, required: permissions })
try {
  const read = async (app) => {
    simctl("launch", udid, app)
    let view
    for (let attempt = 0; attempt < 20; attempt++) {
      await sleep(500)
      try {
        view = await session.observe({ surfaceId: "main" })
      } catch (error) {
        if (error.message === "UI_CHANGED") continue
        throw error
      }
      if (view.nodes?.[0]?.package === app) break
    }
    assert(view?.nodes?.[0]?.package === app, "expected foreground app; check system overlays")
    const refs = new Set()
    for (const node of view.nodes) {
      assert(!refs.has(node.ref))
      if (node.depth > 0) assert(refs.has(node.parent))
      assert.equal(node.bounds.length, 4)
      refs.add(node.ref)
    }
    assert(view.nodes.length > 1)
    assert.equal(view.nodes[0].role, "Application")
    console.log("UI", app, view.width, view.height, "points", view.nodes.length, "nodes")
    return view.nodes[0].package
  }
  const video = await session.openMedia({ capability: "display.stream", surfaceId: "main" })
  try {
    let count = 0
    let last = -1n
    let switched = false
    const changes = async () => {
      const before = await read("com.apple.DocumentsApp")
      const after = await read("com.apple.Preferences")
      assert(before && after && before !== after, "frontmost application should change")
      switched = true
    }
    const consume = async () => {
      for await (const frame of video.frames) {
        assert(frame.ptsUs > last)
        if (!count) assert(frame.keyframe)
        last = frame.ptsUs
        count++
        if (switched && count >= 6) return
      }
      assert.fail("stream ended before both observations")
    }
    let timer
    try {
      await Promise.race([
        Promise.all([consume(), changes()]),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("iOS stream timeout")), 60000)
        }),
      ])
      console.log(
        "PASS switching foreground apps and streaming",
        video.format.codec,
        video.format.width,
        video.format.height,
        count,
        "frames",
      )
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await video.close()
  }
} finally {
  await session.close()
}

await installFixture(udid)

const rights = ["ui.observe", "control", "input.text"]
const controller = await device.openSession({ permissions: rights, required: rights })
try {
  await controller.acquireControl()
  const read = async (app = fixtureId, reader = controller) => {
    for (let i = 0; i < 30; i++) {
      try {
        const view = await reader.observe({ surfaceId: "main" })
        if (view.nodes[0].package === app) return view
      } catch (error) {
        if (error.message !== "UI_CHANGED") throw error
      }
      await sleep(250)
    }
    assert.fail("unexpected foreground app")
  }
  async function perform(view, action) {
    const input = { actionId: crypto.randomUUID(), observationId: view.observationId, action }
    const start = performance.now()
    const receipt = await controller.act(input)
    const result =
      receipt.status === "accepted"
        ? await controller.wait({ actionId: input.actionId, timeoutMs: 9000 })
        : receipt
    assert.equal(result.status, "dispatched", result.code)
    assert.equal((await controller.act(input)).status, "dispatched", "duplicate receipt")
    console.log(
      "PASS iOS dispatch and deduplication",
      action.type,
      Math.round(performance.now() - start),
      "ms",
    )
    await sleep(350)
  }
  const node = (view, id) => view.nodes.find((n) => n.id === id)
  const status = async (expected) => {
    const view = await read()
    assert(node(view, "result")?.name === expected, "incorrect fixture state")
    return view
  }
  let view = await status("Ready")
  await perform(view, { type: "activate", target: { ref: node(view, "tap").ref } })
  view = await status("Tap 1")
  const center = { x: Math.floor(view.width / 2), y: Math.floor(view.height * 0.65) }
  await perform(
    view,
    IOSInput.drag(center, { ...center, y: Math.floor(view.height * 0.85) }, 300, 520),
  )
  view = await status("Down")
  await perform(view, { type: "tap", target: { ref: node(view, "entry").ref } })
  view = await read()
  assert(node(view, "entry").focused)
  await perform(view, { type: "typeText", text: "reinkit" })
  view = await status("Edited")
  await perform(view, IOSInput.home())
  const home = await read("com.apple.springboard")
  simctl("launch", "--terminate-running-process", udid, fixtureId)
  // Confirm the foreground switch through an independent viewer. The writer's
  // last observation must remain the old one so the Runner itself catches it.
  const viewer = await device.openSession({ permissions: ["ui.observe"], required: ["ui.observe"] })
  try {
    const now = await read(fixtureId, viewer)
    assert.equal(node(now, "result")?.name, "Ready")
    const actionId = crypto.randomUUID()
    const pending = await controller.act({
      actionId,
      observationId: home.observationId,
      action: IOSInput.home(),
    })
    assert.equal(pending.status, "accepted")
    const rejected = await controller.wait({ actionId, timeoutMs: 5000 })
    assert.equal(rejected.status, "rejected")
    assert.equal(rejected.code, "STALE_OBSERVATION")
  } finally {
    await viewer.close()
  }
  await status("Ready")
  console.log("PASS iOS activation, drag, keyboard, Home and stale foreground rejection")
} finally {
  await controller.close()
}

// Isolate the MCP socket from the user's running Monitor. Make only this
// dedicated simulator discoverable, without copying or reading its credentials.
const home = mkdtempSync("/tmp/reinkit-ios-")
const folder = join(".reinkit", "ios")
const descriptor = join(folder, `${udid}.json`)
try {
  mkdirSync(join(home, folder), { recursive: true, mode: 0o700 })
  symlinkSync(join(homedir(), descriptor), join(home, descriptor))
  const serial = `ios:${udid}`
  const app = spawn(
    "apps/monitor/macos/build/Smoke.app/Contents/MacOS/Monitor",
    [serial, "--ios"],
    {
      env: { ...process.env, HOME: home },
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 120000,
    },
  )
  const done = once(app, "close")
  let mcp = false
  try {
    for await (const line of createInterface({ input: app.stdout })) {
      console.log(line)
      if (line === "MCP ready") {
        await verifyMcp(home, [serial])
        mcp = true
        app.stdin.end("verified\n")
      }
    }
    assert.equal((await done)[0], 0, "iOS Monitor verification failed")
    assert(mcp, "MCP verification missing")
  } finally {
    if (app.exitCode === null && !app.signalCode) {
      app.kill()
      await done
    }
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
