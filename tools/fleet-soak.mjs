import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
import { DeviceMcp } from "@reinkit/agent"
import { AdbTransport, AndroidDevice, AndroidInput, bindAgentTargets } from "@reinkit/host"
import { checkEmulators, checkRuntime, counters, quantiles, startFixture } from "./soak-device.mjs"

const [, , mode, count, ...serials] = process.argv
const rounds = Number(count)
const disconnect = mode === "disconnect"
const isolateWriter = mode === "isolation" || disconnect
assert(isolateWriter || ["mixed", "mcp", "cycles"].includes(mode))
if (isolateWriter) assert(serials.length >= 2 && rounds <= 1800)
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 10000)
const checkForwards = checkEmulators(serials)
const permissions = ["control", "display.stream", "ui.observe", "diagnostics"]
const open = (serial) =>
  new AndroidDevice(new AdbTransport(serial)).openSession({
    permissions,
    required: permissions,
    frameObservations: false,
  })
const stream = (session, quality) =>
  session.openMedia({
    capability: "display.stream",
    surfaceId: "main",
    options: { quality },
  })

// Finish every device's cleanup even if a peer fails.
async function all(promises) {
  const results = await Promise.allSettled(promises)
  for (const r of results) if (r.status === "rejected") throw r.reason
}

async function cycle(serial) {
  const session = await open(serial)
  try {
    let previous
    for (const quality of ["low", "medium"]) {
      const track = await stream(session, quality)
      try {
        assert.notEqual(track.streamId, previous)
        previous = track.streamId
        const first = await Promise.race([
          track.frames[Symbol.asyncIterator]().next(),
          sleep(3500, null, { ref: false }),
        ])
        assert(first?.value?.keyframe, "missing first frame")
        assert.equal((await session.invoke("media.health")).tracks.length, 1)
      } finally {
        await track.close()
      }
      await sleep(200)
      assert.equal((await session.invoke("media.health")).tracks.length, 0)
    }
    await session.acquireControl()
    const view = await session.observe({ surfaceId: "main", include: [] })
    const peer = await open(serial)
    try {
      await assert.rejects(peer.acquireControl(), (e) => e.detail?.data?.code === "CONTROL_BUSY")
      await session.releaseControl()
      await peer.acquireControl()
      await peer.releaseControl()
    } finally {
      await peer.close()
    }
    await session.acquireControl()
    const result = await session.act({
      actionId: session.nextActionId(),
      observationId: view.observationId,
      action: AndroidInput.release(),
    })
    assert.equal(result.code, "STALE_OBSERVATION")
    await session.releaseControl()
  } finally {
    await session.close()
  }
}

async function idle(label) {
  await all(
    serials.map(async (serial) => {
      const session = await open(serial)
      try {
        await checkRuntime(session)
        const h = await session.invoke("runtime.health")
        const { constraints } = (await session.describe()).capabilities["display.stream"]
        assert.equal(h.activeSessions, 1, "expected only this diagnostic session")
        assert.equal(h.queued, 0)
        assert.equal(h.tracks.length, 0)
        assert.equal(constraints.encoders.length, 0)
      } finally {
        await session.close()
      }
    }),
  )
  checkForwards()
  console.log("idle", label, serials.length)
}

async function sdkTap(row) {
  const { session } = row
  await session.acquireControl()
  try {
    const { width, height, observationId } = await session.observe({
      surfaceId: "main",
      include: [],
    })
    const point = { x: Math.floor(width / 2), y: Math.floor(height * 0.8) }
    const action = AndroidInput.gesture([
      { phase: "down", ...point },
      { phase: "up", ...point, delayMs: 15 },
    ])
    const actionId = session.nextActionId()
    const start = performance.now()
    const first = await session.act({ observationId, actionId, action })
    const result =
      first.status === "accepted" ? await session.wait({ actionId, timeoutMs: 1500 }) : first
    assert.equal(result.status, "dispatched")
    row.sdk.push(performance.now() - start)
  } finally {
    await session.releaseControl()
  }
}

async function consume(row, slow) {
  let last = performance.now()
  for await (const frame of row.track.frames) {
    const now = performance.now()
    if (!row.frames) assert(frame.keyframe)
    if (now - last > 250) row.stalls++
    last = now
    row.frames++
    if (slow && row.frames === 3) await sleep(3000)
  }
}

async function mixed() {
  const targets = await bindAgentTargets(serials)
  let writer
  if (disconnect) {
    // Keep the actual Host connection to the first test target. Drop only its
    // MCP control socket, leaving all SDK video sessions and peers untouched.
    const connect = targets.get(serials[0])
    targets.set(serials[0], async () => {
      writer = await connect()
      return writer
    })
  }
  const mcp = new DeviceMcp(targets)
  let id = 0
  const rpc = async (method, params) =>
    (await mcp.receive({ jsonrpc: "2.0", method, id: ++id, params })).result
  const tool = (name, args) => rpc("tools/call", { name, arguments: args })
  const activate = async (row, round) => {
    const { targetId } = row
    const { structuredContent: view } = await tool("observe", { targetId })
    assert.equal(view?.targetId, targetId)
    const button = view.nodes.find((n) => n.name === "ReinKit button" && n.clickable)
    assert(button)
    const input = {
      targetId,
      observationId: view.observationId,
      actionId: `rk.seq.${row.mcp.length + 1}`,
      action: { type: "activate", target: { ref: button.ref } },
    }
    const start = performance.now()
    const result = await tool("act", input)
    assert.equal(result.structuredContent?.status, "dispatched")
    assert.equal(result.structuredContent.targetId, targetId)
    row.mcp.push(performance.now() - start)
    if (row.mcp.length === 1 || round === rounds) {
      const replay = await tool("act", { ...input, actionId: "rk.seq.1" })
      assert(replay.isError)
      assert.equal(replay.content[0].text, "ACTION_ALREADY_SUBMITTED")
    }
  }
  // Hold the first target's writer for a real three-second swipe. Each peer
  // must finish both kinds of writes and receive video before that swipe ends.
  async function isolate([slow, ...peers], round) {
    const { targetId } = slow
    const { structuredContent: view } = await tool("observe", { targetId })
    assert.equal(view?.targetId, targetId)
    const key = { targetId, actionId: `rk.seq.${round}` }
    const point = (y) => ({ x: Math.floor(view.width / 2), y: Math.floor(view.height * y) })
    const start = performance.now()
    const swipeInput = {
      ...key,
      observationId: view.observationId,
      action: { type: "swipe", start: point(0.82), end: point(0.67), durationMs: 3000 },
    }
    const swipe = tool("act", swipeInput)
    let interrupted = false
    try {
      await sleep(150)
      const status = await tool("wait", { ...key, timeoutMs: 0 })
      assert.equal(status.structuredContent?.status, "accepted")
      await assert.rejects(
        slow.session.acquireControl(),
        (e) => e.detail?.data?.code === "CONTROL_BUSY",
      )
      const before = peers.map((row) => row.frames)
      if (disconnect) {
        interrupted = true
        writer.client.close()
      }
      const began = performance.now()
      await all(
        peers.map(async (row) => {
          await sdkTap(row)
          await activate(row, round)
        }),
      )
      const peerMs = Math.round(performance.now() - began)
      await sleep(250)
      const frames = peers.map((row, i) => row.frames - before[i])
      assert(
        frames.every((n) => n > 0),
        "peer video stalled",
      )
      if (disconnect) {
        assert(peerMs < 3000, "peers blocked behind interrupted swipe")
        const result = (await swipe).structuredContent
        assert.equal(result?.status, "unknown")
        assert.equal(result.code, "CHECK_RECEIPT")
        await writer.resume()
        assert.equal(writer.controlEpoch, undefined)
        const recovered = await tool("wait", { ...key, timeoutMs: 1500 })
        assert.equal(recovered.structuredContent?.status, "cancelled")
        assert.equal(recovered.structuredContent.injected, true)
        // The original write was partially injected. Check the ID guard with
        // an invalid view so even a regression cannot repeat the gesture.
        const duplicate = await tool("act", { ...swipeInput, observationId: "invalid" })
        assert(duplicate.isError)
        assert.equal(duplicate.content[0].text, "ACTION_ALREADY_SUBMITTED")
      } else {
        const pending = await tool("wait", { ...key, timeoutMs: 0 })
        assert.equal(
          pending.structuredContent?.status,
          "accepted",
          "peers blocked behind slow writer",
        )
      }
      console.log("peers during swipe", JSON.stringify({ round, peerMs, frames, interrupted }))
    } finally {
      const result = await swipe
      if (interrupted) slow.interrupted++
      else {
        assert.equal(result.structuredContent?.status, "dispatched")
        slow.swipes.push(performance.now() - start)
      }
    }
  }
  const rows = []
  try {
    await rpc("initialize", { protocolVersion: "2025-11-25" })
    await mcp.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
    for (const targetId of serials) {
      const session = await open(targetId)
      rows.push({
        targetId,
        session,
        sdk: [],
        mcp: [],
        swipes: [],
        interrupted: 0,
        frames: 0,
        stalls: 0,
      })
      await checkRuntime(session)
      const duration = isolateWriter ? rounds * 4 + 30 : Math.ceil(rounds / 2)
      startFixture(targetId, "wall", Math.max(600, duration))
    }
    await all(
      rows.map(async (row, i) => {
        row.track = await stream(row.session, "low")
        row.reader = consume(row, i === 0 && mode === "mixed").catch((e) => {
          row.error = e
        })
      }),
    )
    await sleep(2200)
    const start = performance.now()
    for (let round = 1; round <= rounds; round++) {
      for (const row of rows) if (row.error) throw row.error
      if (isolateWriter) {
        await isolate(rows, round)
        continue
      }
      await all(
        rows.map((r, i) =>
          mode === "mcp" || (round + i) % 2 === 0 ? activate(r, round) : sdkTap(r),
        ),
      )
      if (mode === "mixed") await sleep(100)
    }
    console.log("operation interval ms", Math.round(performance.now() - start))
    await sleep(500)
    for (const row of rows) {
      const { targetId, frames, stalls, sdk, mcp, swipes, interrupted } = row
      const { click, down, up, cancel } = counters(targetId)
      console.log(
        JSON.stringify({
          targetId,
          click,
          down,
          up,
          cancel,
          frames,
          stalls,
          ...(sdk.length && { sdk: quantiles(sdk) }),
          ...(mcp.length && { mcp: quantiles(mcp) }),
          ...(swipes.length && { swipes: quantiles(swipes) }),
        }),
      )
      assert.equal(click, mcp.length)
      assert.equal(down, sdk.length + swipes.length + interrupted)
      assert.equal(up, sdk.length + swipes.length)
      assert.equal(cancel, interrupted)
      assert(frames > 3)
    }
  } finally {
    await all([
      mcp.close(),
      ...rows.map(async (row) => {
        try {
          await row.track?.close()
          await row.reader
          if (row.error) throw row.error
        } finally {
          await row.session.close()
        }
      }),
    ])
  }
}

try {
  if (mode === "cycles") {
    await idle(0)
    for (let i = 1; i <= rounds; i++) {
      await all(serials.map(cycle))
      await sleep(550)
      if (i % 3 === 0) await idle(i)
    }
    await sleep(12000)
    await idle("drained")
  } else await mixed()
} finally {
  checkForwards()
}
