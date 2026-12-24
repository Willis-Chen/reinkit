import assert from "node:assert/strict"
import { once } from "node:events"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { DeviceMcp } from "@reinkit/agent"
import { IOSDevice, RuntimeClient } from "@reinkit/host"
import { encodeFrame, paths } from "@reinkit/protocol"
import WebSocket from "ws"
import { runnerVideo } from "../src/runner.mjs"
import { serve } from "../src/runtime.mjs"
import { DisplayReader } from "../src/simulator.mjs"

const udid = "00000000-0000-0000-0000-000000000001"
const serial = `ios:${udid}`
const fixture = async (name) =>
  JSON.parse(await readFile(new URL(`../../protocol/fixtures/${name}.json`, import.meta.url)))
const { calls } = await fixture("control")
const media = await fixture("media")
const observe = { permissions: ["ui.observe"], required: ["ui.observe"] }
const stream = { permissions: ["display.stream"], required: ["display.stream"] }
const display = { capability: "display.stream", surfaceId: "main" }
const rect = { x: 0, y: 0, width: 390, height: 844 }

async function setup(t, supported = true) {
  const ended = []
  const source = {
    codecs: supported ? ["avc1"] : [],
    observe: async () => ({
      bundleId: "dev.reinkit.example",
      root: {
        type: 2,
        rect,
        children: [
          { type: 9, label: "OK", rect: { x: 10, y: 20, width: 32, height: 18 }, enabled: true },
          {
            type: 50,
            rect,
            id: "hidden",
            value: "hidden",
            children: [{ type: 48, label: "hidden", rect }],
          },
        ],
      },
    }),
    async openVideo(options, receive, end) {
      assert.deepEqual(options, { codec: "avc1", fps: 30, bitrate: 4000000 })
      source.receive = receive
      source.end = end
      return {
        ...media.track.format,
        async close() {
          ended.push(options.codec)
        },
      }
    },
  }
  const server = await serve(source, serial)
  const folder = await mkdtemp(join(tmpdir(), "reinkit-"))
  const file = join(folder, `${udid}.json`)
  await writeFile(
    file,
    JSON.stringify({
      pid: process.pid,
      model: "Simulator",
      token: server.token,
      port: server.port,
    }),
    { mode: 0o600 },
  )
  const device = new IOSDevice(udid, folder)
  t.after(async () => {
    await server.close()
    await rm(folder, { recursive: true, force: true })
  })
  return { device, folder, file, server, source, ended }
}

test("only explicit, private runtime descriptors are discoverable", async (t) => {
  const { folder, file } = await setup(t)
  assert.throws(() => new IOSDevice("booted"))
  assert.deepEqual(await IOSDevice.listDevices(folder), [
    { platform: "ios", serial, state: "device", model: "Simulator" },
  ])
  await chmod(file, 0o644)
  assert.deepEqual(await IOSDevice.listDevices(folder), [])
})

test("shared hello negotiation, binding and capability failures", async (t) => {
  const { server, device } = await setup(t, false)
  const options = { port: server.port, token: server.token }
  const hello = { ...calls.hello[0], targetId: serial }
  await assert.rejects(RuntimeClient.connect({ ...options, token: "invalid" }, hello))
  await assert.rejects(
    RuntimeClient.connect(options, { ...hello, versions: ["9"] }),
    /INCOMPATIBLE_VERSION/,
  )
  await assert.rejects(RuntimeClient.connect(options, calls.hello[0]), /SESSION_MISMATCH/)
  await assert.rejects(device.openSession(stream), /CAPABILITY_UNAVAILABLE/)
  await assert.rejects(
    device.openSession({ ...observe, required: ["control"] }),
    /CAPABILITY_UNAVAILABLE/,
  )
  const session = await device.openSession({
    ...observe,
    permissions: ["ui.observe", "display.stream", "control"],
  })
  const caps = (await session.describe()).capabilities
  assert.equal(caps["display.stream"].state, "unavailable")
  assert.equal(caps.control.state, "unsupported")
  await assert.rejects(session.acquireControl(), /UNSUPPORTED/)
  await assert.rejects(session.openMedia(display), /PERMISSION_DENIED/)
  await session.close()
})

test(
  "UI hierarchy and secure subtree redaction; observe while streaming the shared media sample",
  { timeout: 5000 },
  async (t) => {
    const { device, ended, source } = await setup(t)
    const reader = await device.openSession(observe)
    const viewer = await device.openSession(stream)
    await assert.rejects(viewer.observe({ surfaceId: "main" }), /PERMISSION_DENIED/)
    await assert.rejects(reader.observe({ surfaceId: "other" }), /UNKNOWN_SURFACE/)
    await assert.rejects(
      viewer.openMedia({ ...display, options: { codec: "hvc1" } }),
      /FORMAT_UNAVAILABLE/,
    )
    const track = await viewer.openMedia(display)
    assert.deepEqual(track.format, { ...media.track.format, geometryVersion: 1 })
    await assert.rejects(viewer.openMedia(display), /MEDIA_BUSY/)
    const view = await reader.observe({ surfaceId: "main" })
    assert.equal(view.width, 390)
    assert.equal(view.nodes.length, 4)
    assert.equal(view.nodes[0].package, "dev.reinkit.example")
    assert.equal(view.nodes[1].parent, view.nodes[0].ref)
    assert.equal(view.nodes[1].role, "Button")
    assert.equal(view.nodes[1].name, "OK")
    assert.deepEqual(view.nodes[1].bounds, [10, 20, 42, 38])
    assert.equal(view.nodes[3].depth, 2)
    assert.equal(JSON.stringify(view).includes("hidden"), false)
    await reader.close()
    const [kind, , ts, key, , data, expected] = media.frames[0]
    const unit = { ptsUs: BigInt(ts), keyframe: key, data: Buffer.from(data, "hex") }
    source.receive(unit)
    source.receive({ ...unit, keyframe: false, discontinuity: true })
    source.receive(unit)
    const frames = track.frames[Symbol.asyncIterator]()
    const first = await frames.next()
    assert.equal(Buffer.from(encodeFrame(kind, first.value)).toString("hex"), expected)
    const recovered = (await frames.next()).value
    assert.equal(recovered.discontinuity, true)
    assert.equal(recovered.frameSeq, 3)
    source.end("geometry_changed")
    assert.equal((await frames.next()).done, true)
    assert.equal((await viewer.describe()).surfaces[0].geometryVersion, 2)
    await track.close()
    await viewer.close()
    assert.deepEqual(ended, ["avc1"])
  },
)

test(
  "live coordinate input skips the tree and is bound to the owning stream through dispatch",
  { timeout: 5000 },
  async (t) => {
    const { device, source } = await setup(t)
    const sample = await fixture("stream-touch")
    const commands = []
    let beforeSend
    let touches = 0
    source.observe = () => assert.fail("no UI snapshot for coordinate input")
    source.touchSurface = async () => {
      touches++
      return { ...rect, scene: "touch:app" }
    }
    source.perform = async (command, scene, check) => {
      assert.equal(scene, "touch:app")
      await beforeSend?.()
      check()
      commands.push(command)
      return { dispatched: true }
    }
    const reader = await device.openSession(observe)
    await assert.rejects(reader.observe(sample.observe), /PERMISSION_DENIED/)
    await reader.close()
    const permissions = ["ui.observe", "display.stream", "control", "input.text"]
    const session = await device.openSession({ permissions, required: permissions })
    const caps = (await session.describe()).capabilities
    assert.equal(caps["input.touch"].constraints.streamObservation, true)
    const track = await session.openMedia(display)
    const request = { ...sample.observe, streamId: track.streamId }
    await assert.rejects(session.observe(request), /STALE_OBSERVATION/)
    source.receive({ ptsUs: 1n, keyframe: true, data: Buffer.from([1, 2]) })
    const frame = (await track.frames[Symbol.asyncIterator]().next()).value
    const peer = await device.openSession({ permissions, required: [] })
    await assert.rejects(peer.observe(request), /STALE_OBSERVATION/)
    await peer.close()
    await assert.rejects(session.observe(sample.observe), /STALE_OBSERVATION/)
    await assert.rejects(session.observe({ ...request, include: ["nodes"] }), /INVALID_ACTION/)
    assert.equal(touches, 0)
    const view = await session.observe(request)
    assert.equal(view.nodes, undefined)
    assert.deepEqual(view.frame, { streamId: track.streamId, frameSeq: frame.frameSeq })
    await session.acquireControl()
    const send = (view, action) =>
      session.actAndWait(
        {
          observationId: view.observationId,
          actionId: crypto.randomUUID(),
          action,
        },
        1000,
      )
    for (const action of sample.invalid)
      assert.equal((await send(view, action)).code, "INVALID_ACTION")
    assert.equal((await send(view, sample.tap)).status, "dispatched")
    assert.equal((await send(view, sample.tap)).code, "STALE_OBSERVATION")
    const pending = await session.observe(request)
    beforeSend = () => track.close()
    assert.equal((await send(pending, sample.tap)).code, "STALE_OBSERVATION")
    await assert.rejects(session.observe(request), /STALE_OBSERVATION/)
    assert.equal(touches, 2)
    assert.deepEqual(commands, [{ type: "tap", x: 100, y: 200 }])
    await session.close()
  },
)

test("early close releases the encoder and stale sessions cannot read", async (t) => {
  const { device, ended } = await setup(t)
  const session = await device.openSession(stream)
  await session.openMedia(display)
  await session.close()
  await assert.rejects(session.observe({ surfaceId: "main" }), /Disconnected/)
  assert.deepEqual(ended, ["avc1"])
})

test("foreground changes during capture reject the tree without leaking platform errors", async (t) => {
  const { source, folder } = await setup(t)
  const reader = await new IOSDevice(serial, folder).openSession(observe)
  source.observe = async () => {
    throw new Error("UI_CHANGED")
  }
  try {
    await assert.rejects(reader.observe({ surfaceId: "main" }), /UI_CHANGED/)
    source.observe = () => {
      throw new Error("sensitive")
    }
    await assert.rejects(reader.observe({ surfaceId: "main" }), /REQUEST_FAILED/)
  } finally {
    await reader.close()
  }
})

test(
  "single-use media tickets and disconnect release without a client close request",
  { timeout: 5000 },
  async (t) => {
    const { server, source, ended } = await setup(t)
    const { client, negotiated } = await RuntimeClient.connect(server, {
      ...calls.hello[0],
      targetId: serial,
    })
    const { sessionId, runtimeId } = await client.request("session.open", {
      ...stream,
      runtimeId: negotiated.runtimeId,
    })
    const grant = await client.request("media.open", { ...display, sessionId, runtimeId })
    const connect = (token) =>
      new WebSocket(`ws://127.0.0.1:${server.port}${paths.media}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    await assert.rejects(once(connect(server.token), "open"), /401/)
    const socket = connect(grant.token)
    const [header] = await once(socket, "message")
    assert.equal(JSON.parse(header.toString()).streamId, grant.streamId)
    await assert.rejects(once(connect(grant.token), "open"), /401/)
    const closed = once(socket, "close")
    client.close()
    await closed
    assert.deepEqual(ended, ["avc1"])
    source.end("ended")
    assert.equal(ended.length, 1)
  },
)

test("binary display input handles split dimensions, keyframe and coalesced inter frames", () => {
  const frames = []
  const sizes = []
  const reader = new DisplayReader(
    (size) => sizes.push(size),
    (frame) => frames.push(frame),
  )
  const bytes = Buffer.from(
    "000004b600000a3e80000005000000000000001000000001650000000500000000000000200000000141",
    "hex",
  )
  reader.push(bytes.subarray(0, 5))
  reader.push(bytes.subarray(5, 22))
  assert.deepEqual(sizes, [{ width: 1206, height: 2622 }])
  assert.equal(frames.length, 0)
  reader.push(bytes.subarray(22))
  assert.deepEqual(
    frames.map((f) => [f.keyframe, f.ptsUs, f.data.toString("hex")]),
    [
      [true, 16n, "0000000165"],
      [false, 32n, "0000000141"],
    ],
  )
  assert.throws(
    () => reader.push(Buffer.from("7fffffff0000000000000000", "hex")),
    /Invalid video packet/,
  )
})

test(
  "the Runner probe keyframe reaches the subscribed Host before any subsequent frame",
  { timeout: 3000 },
  async (t) => {
    const { device, source } = await setup(t)
    const requests = []
    const request = async ({ type }) => {
      requests.push(type)
      if (type === "video.stop") return {}
      const frame = Buffer.alloc(25)
      frame.writeUInt32BE(780)
      frame.writeUInt32BE(1688, 4)
      frame.writeUInt32BE(type === "video.start" ? 0x80000005 : 5, 8)
      frame.writeBigUInt64BE(BigInt(requests.length), 12)
      frame.set([0, 0, 0, 1, 0x65], 20)
      return frame
    }
    source.openVideo = (...args) => runnerVideo(request, ...args)
    const session = await device.openSession(stream)
    try {
      const track = await session.openMedia(display)
      const { value } = await track.frames[Symbol.asyncIterator]().next()
      assert.equal(value.ptsUs, 1n)
      assert.equal(value.keyframe, true)
      await track.close()
      assert.equal(requests.at(-1), "video.stop")
    } finally {
      await session.close()
    }
  },
)

test("failed encoder launches release the reservation for a retry", async (t) => {
  const { device, source } = await setup(t)
  const session = await device.openSession(stream)
  const start = source.openVideo
  source.openVideo = () => {
    throw new Error("FORMAT_UNAVAILABLE")
  }
  await assert.rejects(session.openMedia(display), /FORMAT_UNAVAILABLE/)
  source.openVideo = start
  const track = await session.openMedia(display)
  await track.close()
  await session.close()
})

const write = { permissions: ["ui.observe", "control"], required: ["control"] }
const tap = (view, actionId = "tap") => ({
  observationId: view.observationId,
  actionId,
  action: { type: "tap", target: { ref: view.nodes[1].ref } },
})

test("single writer, observation ownership, receipt deduplication and writer handoff", async (t) => {
  const { source, device } = await setup(t)
  const issued = []
  source.perform = async (command, _scene, send) => {
    send()
    issued.push(command)
    return { dispatched: true }
  }
  const viewer = await device.openSession(observe)
  await assert.rejects(viewer.acquireControl(), /PERMISSION_DENIED/)
  const a = await device.openSession(write)
  const b = await device.openSession(write)
  const caps = (await a.describe()).capabilities
  assert.equal(caps["input.touch"].state, "ready")
  assert.deepEqual(caps["input.key"].actions, ["input.home", "input.recents"])
  assert(caps["input.touch"].actions.includes("input.drag"))
  assert(caps["input.touch"].actions.includes("input.longPress"))
  const old = await b.observe({ surfaceId: "main" })
  const { controlEpoch } = await a.acquireControl()
  await assert.rejects(b.acquireControl(), /CONTROL_BUSY/)
  const view = await a.observe({ surfaceId: "main" })
  assert.equal((await a.act(tap(old, "foreign"))).code, "STALE_OBSERVATION")
  const [first, second] = await Promise.all([a.act(tap(view)), a.act(tap(view))])
  assert.equal(first.status, "accepted")
  assert(["accepted", "dispatched"].includes(second.status))
  assert.equal((await a.wait({ actionId: "tap", timeoutMs: 2000 })).status, "dispatched")
  assert.equal((await a.act(tap(view))).status, "dispatched")
  await assert.rejects(
    a.act({ ...tap(view), action: { type: "tap", target: { x: 1, y: 1 } } }),
    /ACTION_ID_CONFLICT/,
  )
  assert.deepEqual(issued, [{ type: "tap", x: 26, y: 29 }])
  assert.equal((await a.act(tap(view, "again"))).code, "STALE_OBSERVATION")
  await a.releaseControl()
  assert((await b.acquireControl()).controlEpoch > controlEpoch)
  assert.equal((await b.act(tap(old))).code, "STALE_OBSERVATION")
  const now = await b.observe({ surfaceId: "main" })
  assert.equal(
    (await b.act({ ...tap(now, "off"), action: { type: "tap", target: { x: 390, y: 0 } } })).status,
    "rejected",
  )
  assert.equal(
    (
      await b.act({
        ...tap(now, "hidden"),
        action: { type: "tap", target: { ref: now.nodes[2].ref } },
      })
    ).status,
    "rejected",
  )
  assert.equal(
    (await b.act({ ...tap(now, "typing"), action: { type: "typeText", text: "example" } })).status,
    "rejected",
  )
  await b.close()
  await a.acquireControl()
  await a.close()
  await viewer.close()
  assert.equal(issued.length, 1)
})

test("only the latest scene may be written and a cancelled or revoked queued action cannot dispatch", async (t) => {
  const { source, device } = await setup(t)
  let gate, ready
  let count = 0
  source.perform = async (_command, _scene, send) => {
    ready.resolve()
    await gate.promise
    send()
    count++
    throw new Error("lost response")
  }
  const session = await device.openSession(write)
  for (const actionId of ["cancel", "release", "lost"]) {
    gate = Promise.withResolvers()
    ready = Promise.withResolvers()
    await session.acquireControl()
    const old = await session.observe({ surfaceId: "main" })
    const current = await session.observe({ surfaceId: "main" })
    assert.equal((await session.act(tap(old, `${actionId}-stale`))).code, "STALE_OBSERVATION")
    const action = tap(current, actionId)
    assert.equal((await session.act(action)).status, "accepted")
    await ready.promise
    const done = session.wait({ actionId, timeoutMs: 2000 })
    if (actionId === "cancel")
      assert.equal((await session.cancel({ actionId })).status, "cancelled")
    if (actionId === "release") await session.releaseControl()
    gate.resolve()
    const r = await done
    if (actionId === "release") assert.equal(r.code, "CONTROL_LOST")
    if (actionId === "lost") {
      assert.equal(r.status, "unknown")
      assert.equal((await session.act(action)).status, "unknown")
    }
  }
  assert.equal(count, 1)
  await session.close()
})

test("disconnect during a gesture never lets a second writer overtake the in-flight input", async (t) => {
  const { source, device } = await setup(t)
  const ready = Promise.withResolvers(),
    gate = Promise.withResolvers()
  source.perform = async (_command, _scene, send) => {
    send()
    ready.resolve()
    await gate.promise
    return { dispatched: true }
  }
  const a = await device.openSession(write),
    b = await device.openSession(write)
  await a.acquireControl()
  await a.act(tap(await a.observe({ surfaceId: "main" })))
  await ready.promise
  assert.equal((await a.cancel({ actionId: "tap" })).status, "accepted")
  await a.close()
  await assert.rejects(b.acquireControl(), /CONTROL_BUSY/)
  gate.resolve()
  await b.acquireControl()
  await b.close()
})

test("iOS exposes a native app switcher, rejects unsupported keys and malformed actions", async (t) => {
  const keys = await fixture("navigation")
  const { source, device } = await setup(t)
  const issued = []
  source.perform = async (command, _scene, send) => {
    send()
    issued.push(command)
    return { dispatched: true }
  }
  const session = await device.openSession(write)
  t.after(() => session.close())
  assert.deepEqual((await session.describe()).capabilities["input.key"].actions, [
    "input.home",
    "input.recents",
  ])
  await session.acquireControl()
  const act = async (action) => {
    const view = await session.observe({ surfaceId: "main" })
    const actionId = crypto.randomUUID()
    const r = await session.act({ actionId, observationId: view.observationId, action })
    return r.status === "accepted" ? session.wait({ actionId, timeoutMs: 2000 }) : r
  }
  assert.equal((await act(keys.back)).code, "INVALID_ACTION")
  assert.equal((await act(keys.power)).code, "INVALID_ACTION")
  assert.equal((await act({ ...keys.recents, params: { extra: true } })).code, "INVALID_ACTION")
  assert.equal((await act({ ...keys.recents, version: "2" })).code, "INVALID_ACTION")
  assert.equal((await act(keys.recents)).status, "dispatched")
  assert.deepEqual(issued, [{ type: "input.recents" }])
})

test("the simulator power observation is independent of locked app content and cannot target a tap", async (t) => {
  const { source, device } = await setup(t)
  const keys = await fixture("navigation")
  const issued = []
  source.powerButton = async () => ({ scene: "screen", width: 390, height: 844 })
  source.observe = async () => {
    throw new Error("FOREGROUND_UNAVAILABLE")
  }
  source.perform = async (command, scene, send) => {
    send()
    issued.push([command.type, scene])
    return { dispatched: true }
  }
  const session = await device.openSession(write)
  try {
    assert((await session.describe()).capabilities["input.key"].actions.includes("input.power"))
    await session.acquireControl()
    const observe = () => session.observe({ surfaceId: "main", include: [] })
    const act = async (view, action) => {
      const actionId = crypto.randomUUID()
      const r = await session.act({ actionId, observationId: view.observationId, action })
      return r.status === "accepted" ? session.wait({ actionId, timeoutMs: 2000 }) : r
    }
    const old = await observe()
    assert.equal(old.nodes, undefined)
    assert.equal((await act(old, { type: "tap", target: { x: 3, y: 4 } })).code, "INVALID_ACTION")
    const fresh = await observe()
    assert.equal((await act(old, keys.power)).code, "STALE_OBSERVATION")
    assert.equal((await act(fresh, keys.power)).status, "dispatched")
    assert.equal((await act(fresh, keys.power)).code, "STALE_OBSERVATION")
    assert.deepEqual(issued, [["input.power", "screen"]])
  } finally {
    await session.close()
  }
})

test("iOS snapshot works without codecs and is bound to the requesting session", async (t) => {
  const { device, source } = await setup(t, false)
  const data = Buffer.from([1, 2, 3])
  source.screenshot = async () => data
  const options = {
    permissions: ["ui.observe", "display.snapshot"],
    required: ["display.snapshot"],
  }
  const a = await device.openSession(options)
  const b = await device.openSession(options)
  const plain = await device.openSession(observe)
  try {
    const request = { surfaceId: "main", include: ["image"] }
    await assert.rejects(plain.observe(request), /PERMISSION_DENIED/)
    await assert.rejects(a.observe({ ...request, maxImageBytes: 1 }), /IMAGE_TOO_LARGE/)
    const view = await a.observe(request)
    assert(!view.nodes)
    assert.equal(view.image.mimeType, "image/png")
    await assert.rejects(b.readBlob(view.image.blobId), /BLOB_UNAVAILABLE/)
    assert.deepEqual(await a.readBlob(view.image.blobId), data)
    await assert.rejects(a.readBlob(view.image.blobId), /BLOB_UNAVAILABLE/)
    await assert.rejects(a.openMedia(display), /PERMISSION_DENIED/)
  } finally {
    await Promise.all([a.close(), b.close(), plain.close()])
  }
})

test("MCP native screenshot succeeds with the iOS encoder already in use", async (t) => {
  const { device, source, ended } = await setup(t)
  const { PNG } = await import("pngjs")
  source.screenshot = async () => PNG.sync.write(new PNG({ width: 390, height: 844 }))
  const viewer = await device.openSession(stream)
  const track = await viewer.openMedia(display)
  const open = () =>
    device.openSession({ ...observe, permissions: ["ui.observe", "display.snapshot"] })
  const peer = new DeviceMcp(new Map([[serial, open]]), false, { readOnly: true, image: true })
  const call = async (args) =>
    (
      await peer.receive({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "observe", arguments: { targetId: serial, ...args } },
      })
    ).result
  try {
    await peer.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    })
    await peer.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
    const shot = await call({ include: ["image"] })
    assert.equal(shot.structuredContent.image.source, "display.snapshot")
    assert.equal(shot.content.filter((x) => x.type === "image").length, 1)
    await assert.rejects(
      viewer.observe({ surfaceId: "main", include: ["image"] }),
      /PERMISSION_DENIED/,
    )
    assert((await call({})).structuredContent.nodes.length)
    assert.deepEqual(ended, [])
  } finally {
    await peer.close()
    await track.close()
    await viewer.close()
  }
  assert.deepEqual(ended, ["avc1"])
})

test("simulator app RPC enforces permission, control epoch and revocation before send", async (t) => {
  const { device, source } = await setup(t)
  source.perform = () => assert.fail()
  const request = (s, p) => s.client.request("ios.app", { ...s.binding, ...p })
  const grant = { permissions: [...write.permissions, "app.manage"], required: ["app.manage"] }
  await assert.rejects(device.openSession(grant), /CAPABILITY_UNAVAILABLE/)
  const app = (await fixture("mcp")).iosApp
  const queued = Promise.withResolvers(),
    release = Promise.withResolvers()
  const issued = []
  source.application = async (op, appId, check) => {
    if (op === "current") return { appId: app.appId }
    if (op === "status") return { state: "foreground" }
    queued.resolve()
    await release.promise
    check()
    issued.push([op, appId])
    return { dispatched: true }
  }
  const a = await device.openSession(grant)
  const b = await device.openSession(write)
  const viewer = await device.openSession({ permissions: ["app.manage"], required: [] })
  t.after(() => Promise.all([a.close(), b.close(), viewer.close()]))
  await assert.rejects(request(b, { op: "current" }), /PERMISSION_DENIED/)
  assert.deepEqual(await request(viewer, { op: "current" }), { appId: app.appId })
  await assert.rejects(request(viewer, { ...app, controlEpoch: 1 }), /PERMISSION_DENIED/)
  const { controlEpoch } = await a.acquireControl()
  await assert.rejects(request(a, { ...app, controlEpoch: controlEpoch + 1 }), /CONTROL_LOST/)
  await assert.rejects(request(a, { ...app, op: "install", controlEpoch }), /Invalid params/)
  await assert.rejects(request(a, { ...app, appId: "--untrusted", controlEpoch }), /Invalid params/)
  const old = await b.observe({ surfaceId: "main" })
  const pending = request(a, { ...app, controlEpoch })
  await queued.promise
  await a.releaseControl()
  await assert.rejects(b.acquireControl(), /CONTROL_BUSY/)
  release.resolve()
  await assert.rejects(pending, /CONTROL_LOST/)
  assert.deepEqual(issued, [])
  await request(a, { ...app, ...(await a.acquireControl()) })
  assert.deepEqual(issued, [[app.op, app.appId]])
  await a.releaseControl()
  await b.acquireControl()
  assert.equal((await b.act(tap(old))).code, "STALE_OBSERVATION")
})

test("editor actions require text grant, current nonsecure focus and empty v1 params", async (t) => {
  const { source, device } = await setup(t)
  const { backspace, enter, pressBackspace, pressEnter } = await fixture("keyboard")
  const issued = []
  const editor = { type: 49, rect, enabled: true, focused: true }
  source.observe = async () => ({
    bundleId: "dev.reinkit.example",
    root: { type: 2, rect, children: [editor] },
  })
  source.perform = async (command, _scene, send) => {
    send()
    issued.push(command.type)
    return { dispatched: true }
  }
  async function submit(session, action) {
    const view = await session.observe({ surfaceId: "main", include: ["nodes"] })
    const actionId = crypto.randomUUID()
    const receipt = await session.act({ observationId: view.observationId, actionId, action })
    return receipt.status === "accepted" ? session.wait({ actionId, timeoutMs: 2000 }) : receipt
  }
  const denied = await device.openSession(write)
  await denied.acquireControl()
  assert.equal((await submit(denied, pressBackspace)).code, "INVALID_ACTION")
  assert.equal((await submit(denied, backspace)).code, "INVALID_ACTION")
  await denied.close()
  const session = await device.openSession({
    ...write,
    permissions: [...write.permissions, "input.text"],
  })
  t.after(() => session.close())
  await session.acquireControl()
  assert.equal((await submit(session, backspace)).status, "dispatched")
  assert.equal((await submit(session, enter)).status, "dispatched")
  assert.equal(
    (await submit(session, { ...backspace, params: { count: 2 } })).code,
    "INVALID_ACTION",
  )
  assert.equal((await submit(session, { ...backspace, version: "2" })).code, "INVALID_ACTION")
  editor.focused = false
  assert.equal((await submit(session, backspace)).code, "INVALID_ACTION")
  editor.focused = true
  editor.type = 50
  assert.equal((await submit(session, backspace)).code, "INVALID_ACTION")
  assert.equal((await submit(session, pressEnter)).code, "INVALID_ACTION")
  editor.type = 49
  assert.equal((await submit(session, pressBackspace)).status, "dispatched")
  assert.equal((await submit(session, pressEnter)).status, "dispatched")
  assert.equal((await submit(session, { ...pressEnter, version: "2" })).code, "INVALID_ACTION")
  assert.equal(
    (await submit(session, { ...pressEnter, params: { key: "Tab" } })).code,
    "INVALID_ACTION",
  )
  assert.deepEqual(issued, [
    "input.deleteBackward",
    "input.submit",
    "input.deleteBackward",
    "input.submit",
  ])
})
