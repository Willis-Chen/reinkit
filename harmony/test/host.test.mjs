import assert from "node:assert/strict"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { createServer as createHttp2Server } from "node:http2"
import { createServer } from "node:net"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { DeviceMcp } from "@reinkit/agent"
import {
  agentCatalog,
  bindAgentTargets,
  HarmonyDevice,
  HarmonyProvider,
  HdcDiscovery,
  HdcTransport,
  importHarmonyDriver,
  prepareHarmonyDriver,
} from "@reinkit/host"
import { decodeRequest, encodeRequest } from "@reinkit/protocol"

const { calls } = JSON.parse(readFileSync("protocol/fixtures/control.json", "utf8"))

function frame(s) {
  const data = Buffer.from(s),
    size = Buffer.alloc(4)
  size.writeUInt32BE(data.length)
  return Buffer.concat([size, data])
}
function banner() {
  const buf = Buffer.alloc(44)
  buf.write("OHOS HDC")
  return frame(buf)
}
const layout = {
  attributes: { bounds: "[0,0][100,200]" },
  children: [
    {
      attributes: {
        type: "Button",
        text: "OK",
        enabled: "true",
        visible: "true",
        clickable: "true",
        bounds: "[0,0][40,60]",
      },
      children: [],
    },
    {
      attributes: {
        type: "TextInput",
        text: "hidden",
        enabled: "true",
        visible: "true",
        focused: "true",
        bounds: "[40,60][100,100]",
      },
      children: [],
    },
  ],
}

async function fake(t) {
  const fixture = {
    listing: "/dev/ttyUSB0 UART Ready unknown\nDEMO USB Connected demo\n",
    layout: structuredClone(layout),
    commands: [],
    writes: [],
    delay: 0,
    help: "dumpLayout uiInput click swipe text <text>",
    connectReply: "Connect OK",
    inputReply: "No Error\r\n",
    drop: false,
  }
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => socket.destroy())
    socket.on("close", () => sockets.delete(socket))
    const msg = banner()
    socket.write(msg.subarray(0, 3))
    setImmediate(() => socket.write(msg.subarray(3)))
    let data = Buffer.alloc(0)
    socket.on("data", async (chunk) => {
      data = Buffer.concat([data, chunk])
      if (data.length < 52 || data.length < 52 + data.readUInt32BE(48)) return
      assert.equal(data.readUInt32BE(), 44)
      assert.equal(data[51 + data.readUInt32BE(48)], 0)
      const key = data.toString("utf8", 16, 48).replaceAll("\0", "")
      const cmd = data.toString("utf8", 52, data.length - 1)
      fixture.commands.push({ key, cmd })
      let output = ""
      const cast = await fixture.cast?.(cmd, key)
      if (cast !== undefined) output = cast
      else if (cmd === "list targets -v") output = fixture.listing || "[Empty]"
      else if (cmd.startsWith("tconn ")) {
        fixture.listing = cmd.endsWith(" -remove") ? "" : `${cmd.slice(6)} TCP Connected demo`
        output = fixture.connectReply
      } else {
        assert.equal(key, "DEMO")
        if (cmd.includes("param get"))
          output = `DEMO\n26\nOpenHarmony-test\narm64-v8a\n__UITEST__\n${fixture.help}\n__DONE__`
        else if (cmd.includes("sha256sum /data/local/tmp/libscreen_casting.z.so"))
          output = "MISSING"
        else if (cmd.includes("dumpLayout")) {
          fixture.onLayout?.()
          assert.match(cmd, /trap 'rm -f \/data\/local\/tmp\/reinkit-/)
          await sleep(fixture.delay)
          output = JSON.stringify(fixture.layout)
        } else if (cmd.startsWith("shell uitest uiInput ") || cmd.startsWith("shell uinput -T ")) {
          fixture.writes.push(cmd)
          if (fixture.drop) {
            socket.destroy()
            return
          }
          output = fixture.inputReply + cmd.split("echo ").at(-1)
        } else assert.fail("Unexpected command")
      }
      const bytes = Buffer.from(output)
      socket.end(
        bytes.length > 8
          ? Buffer.concat([frame(bytes.subarray(0, 5)), frame(bytes.subarray(5))])
          : frame(bytes),
      )
    })
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    for (const s of sockets) s.destroy()
    server.close()
  })
  const source = `hdc://127.0.0.1:${server.address().port}`
  const target = `${source}/DEMO`
  const transport = new HdcTransport(target)
  return Object.assign(fixture, { source, target, transport, device: new HarmonyDevice(transport) })
}
const use = { permissions: ["control", "ui.observe"], required: ["ui.observe", "input.touch"] }
async function open(t, device, options = use) {
  const session = await device.openSession(options)
  t.after(() => session.close())
  return session
}
async function intent(s, actionId = "a7") {
  const { surfaceId } = calls.observe[0]
  const v = await s.observe({ surfaceId })
  assert.equal(v.nodes[1].name, "")
  assert.equal(v.nodes[1].sensitive, true)
  const { action } = calls.act[0]
  return {
    actionId,
    observationId: v.observationId,
    action: { ...action, target: { ref: v.nodes[0].ref } },
  }
}

test("source and connect-key are explicit and unambiguous", async (t) => {
  assert.equal(HdcTransport.localServer, "hdc://127.0.0.1:8710")
  for (const value of [
    "",
    "DEMO",
    "hdc://host:0/k",
    "hdc://host:65536/k",
    "hdc://host:8710",
    "hdcd://host:123/key",
    "hdc://user@h:1/k",
    "hdc://host:1/x%00y",
    "hdc://host:1/a/b",
    "hdc://host:1/../../x",
  ])
    assert.throws(() => new HdcTransport(value))
  assert.equal(new HdcTransport("hdc://[::1]:8710/a%3A1").serial, "a:1")
  const f = await fake(t)
  f.listing += "u USB Unauthorized -\nx USB Offline -\n"
  assert.equal((await HdcTransport.listDevices(f.source))[0].platform, "harmony")
  assert.deepEqual(
    (await HdcTransport.listDevices(f.source)).map((d) => d.state),
    ["device", "unauthorized", "offline"],
  )
  await assert.rejects(new HdcTransport(`${f.source}/x`).connect(), /OFFLINE/)
  await assert.rejects(new HdcTransport(`${f.source}/u`).connect(), /UNAUTHORIZED/)
  const provider = new HarmonyProvider(f.source)
  await assert.rejects(provider.ensureReady("hdc://a:1/DEMO"), /TARGET_MISMATCH/)
  const watch = provider.watch()
  assert.equal((await watch.next()).value.targetId, f.target)
  await watch.return()
  f.listing += f.listing
  await assert.rejects(provider.list(), /INVALID_LIST/)
})

test("Connect borrows existing targets and tears down only a newly owned last reference", async (t) => {
  const f = await fake(t)
  f.listing = ""
  const hdc = new HdcTransport("hdcd://192.0.2.12:9888", f.source)
  const [a, b] = await Promise.all([hdc.connect(), hdc.connect()])
  assert.equal(a.key, "192.0.2.12:9888")
  const ops = () => f.commands.filter((c) => c.cmd.startsWith("tconn")).map((c) => c.cmd)
  await a.close()
  await a.close()
  assert.deepEqual(ops(), ["tconn 192.0.2.12:9888"])
  await b.close()
  assert.deepEqual(ops(), ["tconn 192.0.2.12:9888", "tconn 192.0.2.12:9888 -remove"])
  f.listing = "192.0.2.12:9888 TCP Connected test"
  await (await hdc.connect()).close()
  assert.equal(ops().length, 2)
  f.listing = ""
  f.connectReply = "[Info]Target is connected, repeat operation."
  await (await hdc.connect()).close()
  assert.equal(ops().at(-1), "tconn 192.0.2.12:9888")
  f.listing = ""
  f.connectReply = "unexpected response"
  await assert.rejects(hdc.connect(), /HDC_CONNECT_FAILED/)
})

test("discovery isolates identically named devices and stops a cancelled watcher", async (t) => {
  const a = await fake(t)
  const b = await fake(t)
  const current = new Map()
  const ready = Promise.withResolvers()
  const discovery = new HdcDiscovery(({ source, devices }) => {
    current.set(
      source,
      devices.map((d) => d.targetId),
    )
    if (current.size === 2) ready.resolve()
  })
  t.after(() => discovery.close())
  discovery.setSources([a.source, b.source])
  await ready.promise
  assert.deepEqual(current.get(a.source), [a.target])
  assert.deepEqual(current.get(b.source), [b.target])
  discovery.setSources([b.source])
  assert.deepEqual(current.get(a.source), [])
  assert.deepEqual(current.get(b.source), [b.target])
  const abort = new AbortController()
  const watch = HdcTransport.watchDevices(b.source, abort.signal)
  await watch.next()
  const next = watch.next()
  abort.abort()
  assert.equal((await next).done, true)
})

test("shared fixtures traverse real control WS, events, duplicate ID, resume and active writer lock", async (t) => {
  const f = await fake(t)
  const a = await open(t, f.device),
    b = await open(t, f.device)
  const op = await intent(a)
  const e = await a.acquireControl()
  await assert.rejects(b.acquireControl(), /CONTROL_BUSY/)
  const event = a.events()
  const next = event.next()
  const initial = await a.act(op)
  assert.equal(initial.status, "accepted")
  const { actionId, timeoutMs } = calls.wait[0]
  const final = await a.wait({ actionId, timeoutMs })
  assert.equal(final.status, "dispatched")
  assert.equal((await next).value.data.status, "dispatched")
  await event.return()
  assert.deepEqual(await a.act(op), final)
  assert.equal((await a.act({ ...op, observationId: "changed" })).code, "ACTION_ID_CONFLICT")
  assert.match(f.writes[0], /click 20 30 /)
  await a.resume()
  assert.equal(a.controlEpoch, undefined)
  assert.deepEqual(await a.wait({ actionId, timeoutMs: 0 }), final)
  await b.acquireControl()
  await b.releaseControl()
  assert.ok((await a.acquireControl()).controlEpoch > e.controlEpoch)
  assert.equal(f.writes.length, 1)
})

test("refuse stale nodes, cancel before dispatch, unknown after a dropped write, no retries", async (t) => {
  const f = await fake(t),
    s = await open(t, f.device)
  await s.acquireControl()
  const stale = await intent(s)
  f.layout.children[0].attributes.text = "new"
  await s.act(stale)
  assert.equal((await s.wait({ actionId: "a7", timeoutMs: 1000 })).code, "STALE_OBSERVATION")
  const op = await intent(s, "cancel")
  f.delay = 90
  await s.act(op)
  assert.equal((await s.cancel({ actionId: "cancel" })).status, "cancelled")
  await s.releaseControl()
  f.delay = 0
  assert.equal(f.writes.length, 0)
  await s.acquireControl()
  f.drop = true
  const dropped = await intent(s, "lost")
  await s.act(dropped)
  assert.equal((await s.wait({ actionId: "lost", timeoutMs: 1000 })).status, "unknown")
  assert.equal((await s.act(dropped)).status, "unknown")
  assert.equal(f.writes.length, 1)
})

test("missing capabilities, read-only access, protocol fixture validation and agent binding", async (t) => {
  const f = await fake(t)
  for (const method of ["hello", "act", "session.open", "observe", "cancel", "wait"]) {
    const sample = { jsonrpc: "2.0", method, id: method, params: calls[method][0] }
    assert.deepEqual(decodeRequest(encodeRequest(sample)), sample)
  }
  const s = await open(t, f.device, { permissions: ["ui.observe"], required: ["ui.observe"] })
  await assert.rejects(s.acquireControl(), /CONTROL_DENIED/)
  await assert.rejects(
    f.device.openSession({ permissions: ["display.stream"], required: ["display.stream"] }),
    /HARMONY_VIDEO_NOT_PREPARED/,
  )
  const targets = await bindAgentTargets([f.target])
  assert.deepEqual([...targets.keys()], ["harmony-1"])
  const agent = await targets.get("harmony-1")()
  await agent.close()
  f.help = "dumpLayout"
  await assert.rejects(f.device.openSession(use), /CAPABILITY_UNAVAILABLE/)
  assert.equal(f.writes.length, 0)
})

test("incompatible HDC handshake is closed without sending a request", async (t) => {
  const server = createServer((socket) => {
    socket.on("data", () => assert.fail("unexpected write"))
    socket.end(frame("wrong version"))
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  await assert.rejects(
    HdcTransport.listDevices(`hdc://127.0.0.1:${server.address().port}`),
    /INCOMPATIBLE/,
  )
})
test("driver preparation refuses unknown inputs and shared remote deployment", async () => {
  await assert.rejects(importHarmonyDriver("package.json"), /DRIVER_UNTRUSTED/)
  await assert.rejects(
    prepareHarmonyDriver({ source: "hdc://192.0.2.1:8080", key: "DEMO" }, {}, { exclusive: true }),
    /DEDICATED_LOCAL/,
  )
})
test("video subscription receives framed data through a separate socket and releases on revocation", async (t) => {
  const f = await fake(t)
  let closes = 0
  const lease = new AbortController()
  const capture = async (_, __, signal) => ({
    width: 100,
    height: 200,
    frames: (async function* () {
      yield {
        data: Buffer.of(0, 0, 1, 101, 1),
        ptsUs: 10n,
        frameSeq: 1,
        keyframe: true,
        discontinuity: false,
      }
      if (!signal.aborted) await once(signal, "abort")
    })(),
    close: async () => {
      closes++
    },
    requestKeyframe() {},
  })
  const s = await open(t, new HarmonyDevice(f.transport, { capture, signal: lease.signal }), {
    permissions: ["display.stream"],
    required: ["display.stream"],
  })
  const track = await s.openMedia({ capability: "display.stream", surfaceId: "main" })
  const frame = await track.frames[Symbol.asyncIterator]().next()
  assert.equal(frame.value.ptsUs, 10n)
  const done = once(s.client.signal, "abort")
  lease.abort()
  await done
  assert.equal(closes, 1)
})
test("network source is lazily opened and never appears as an agent address", async () => {
  const targets = await bindAgentTargets(["hdcd://192.0.2.20:5555"])
  assert.deepEqual([...targets.keys()], ["harmony-1"])
})

test("revocation survives resume and wins while a stale input is being checked", async (t) => {
  const f = await fake(t)
  const lease = new AbortController()
  const a = await open(t, new HarmonyDevice(f.transport, { signal: lease.signal }))
  await a.resume()
  await a.acquireControl()
  const input = await intent(a)
  f.delay = 60
  await a.act(input)
  const done = once(a.client.signal, "abort")
  lease.abort()
  await done
  assert.equal(f.writes.length, 0)
  await assert.rejects(a.resume())
  const b = await open(t, f.device)
  await b.acquireControl()
})

test("a revoked device makes no new HDC requests and a late layout cannot outlive release", async (t) => {
  const f = await fake(t)
  const device = new HarmonyDevice(f.transport, { signal: AbortSignal.abort() })
  await assert.rejects(device.probe(), { name: "AbortError" })
  await assert.rejects(device.openSession(use), { name: "AbortError" })
  assert.equal(f.commands.length, 0)
  const session = await open(t, f.device)
  await session.acquireControl()
  const started = Promise.withResolvers()
  f.onLayout = started.resolve
  f.delay = 70
  const pending = assert.rejects(session.observe({ surfaceId: "main" }), /STALE_OBSERVATION/)
  await started.promise
  await session.releaseControl()
  await pending
  assert.equal(f.writes.length, 0)
})

test("text permission is distinct, user input cannot change the command, pixels and gestures are bounded", async (t) => {
  const f = await fake(t)
  const s = await open(t, f.device)
  await s.acquireControl()
  const perform = async (session, actionId, action) => {
    const { observationId } = await session.observe({ surfaceId: "main" })
    const start = await session.act({ actionId, observationId, action })
    if (start.status !== "accepted") return start.status
    return (await session.wait({ actionId, timeoutMs: 1500 })).status
  }
  assert.equal(await perform(s, "p1", { type: "typeText", text: "abc" }), "rejected")
  assert.equal(await perform(s, "p2", { type: "tap", target: { x: 100, y: 1 } }), "rejected")
  await s.releaseControl()
  const authorized = await open(t, f.device, {
    permissions: [...use.permissions, "input.text"],
    required: ["input.text"],
  })
  await authorized.acquireControl()
  assert.equal(await perform(authorized, "p3", { type: "typeText", text: "abc'\\n" }), "rejected")
  assert.equal(f.writes.length, 0)
  assert.equal(
    await perform(authorized, "p4", { type: "typeText", text: "Demo 123" }),
    "dispatched",
  )
  assert.equal(
    await perform(authorized, "p5", {
      type: "swipe",
      start: { x: 0, y: 0 },
      end: { x: 0, y: 100 },
      durationMs: 250,
    }),
    "dispatched",
  )
  assert.match(f.writes[1], /swipe 0 0 0 100 400/)
})

test("a missing session target and a broken banner fail without sending input", async (t) => {
  const f = await fake(t)
  f.listing = "OTHER USB Connected test"
  await assert.rejects(f.device.openSession(use), /OFFLINE/)
  assert.equal(f.commands.length, 1)
})
// Short synthetic protobuf messages keep every length within a single varint.
function castPacket(nals) {
  const bytes = Buffer.from(nals, "hex")
  const entry = Buffer.concat([
    Buffer.of(10, 4),
    Buffer.from("data"),
    Buffer.of(18, bytes.length + 2, 42, bytes.length),
    bytes,
  ])
  return Buffer.concat([Buffer.of(0, 0, 0, 0, entry.length + 2, 26, entry.length), entry])
}

test("Harmony presets and overrides reach the encoder and invalid options never launch it", async (t) => {
  const f = await fake(t)
  const starts = []
  f.cast = (cmd) => {
    if (cmd.includes("echo VERIFIED")) return "VERIFIED"
    if (cmd === "fport ls") return "[Empty]"
    if (cmd.includes("echo STARTED")) {
      starts.push(cmd.split("\n").find((line) => line.startsWith("/system/bin/uitest ")))
      return "BUSY"
    }
  }
  const session = await open(t, f.device, {
    permissions: ["display.stream"],
    required: ["display.stream"],
  })
  const start = (options) =>
    session.openMedia({ capability: "display.stream", surfaceId: "main", options })
  for (const options of [
    { quality: "bogus" },
    { quality: "toString" },
    { fps: "30" },
    { fps: 121 },
    { fps: 1.5 },
    { bitrate: 0 },
    { codec: "hvc1" },
    { scale: 1 },
  ])
    await assert.rejects(start(options), /FORMAT_UNAVAILABLE/)
  assert.equal(starts.length, 0)
  for (const [options, scale, fps, bits] of [
    [{ quality: "low" }, 3, 15, 1000000],
    [{}, 2, 30, 4000000],
    [{ quality: "medium" }, 2, 30, 4000000],
    [{ quality: "high" }, 1, 30, 8000000],
    [{ quality: "ultra" }, 1, 60, 16000000],
    [{ quality: "high", fps: 24, bitrate: 3500000 }, 1, 24, 3500000],
  ]) {
    await assert.rejects(start(options), /MEDIA_BUSY/)
    assert.ok(
      starts
        .pop()
        .includes(
          ` -scale ${scale} -frameRate ${fps} -bitRate ${bits} -p 5000 -iFrameInterval 1000 -repeatInterval ${Math.round(1000 / fps)} `,
        ),
    )
  }
})

test("installed video extension tolerates a busy TCP port and removes only the owned forward", async (t) => {
  const f = await fake(t)
  const calls = []
  const http = createHttp2Server()
  t.after(() => http.close())
  let streaming
  http.on("stream", (stream, headers) => {
    const op = headers[":path"]
    calls.push(op)
    stream.respond({ ":status": 200, "content-type": "application/grpc" })
    if (op === "/ScrcpyService/onStart") {
      assert.ok(stream.session.remoteSettings.initialWindowSize >= 2 * 1024 * 1024)
      streaming = stream
      // SPS, PPS and synthetic NAL headers, no device picture.
      const header = castPacket("000000016764002aacb504c054935010d050784021500000000168ee33c8f0")
      stream.write(header.subarray(0, 3))
      stream.write(
        Buffer.concat([header.subarray(3), castPacket("0000016501"), castPacket("0000016102")]),
      )
      return
    }
    if (op === "/ScrcpyService/onEnd") streaming.end()
    stream.end(Buffer.alloc(5))
  })
  const external = "DEMO tcp:1234 localabstract:uitest_socket [Forward]"
  let mapping = ""
  let unavailable
  f.cast = async (cmd, key) => {
    if (cmd === "fport ls") {
      assert.equal(key, "")
      return [external, mapping].join("\n")
    }
    if (cmd.includes("echo VERIFIED")) return "VERIFIED"
    if (cmd.includes("echo STARTED")) return "STARTED 345 123456\nREADY"
    if (cmd.startsWith("fport tcp:")) {
      assert.equal(key, "DEMO")
      const port = Number(cmd.match(/^fport tcp:(\d+) localabstract:scrcpy_grpc_socket$/)[1])
      if (!unavailable) {
        unavailable = port
        return `[Fail]TCP Port listen failed at ${port}`
      }
      assert.notEqual(port, unavailable)
      http.listen(port, "127.0.0.1")
      await once(http, "listening")
      mapping = `DEMO ${cmd.slice(6)} [Forward]`
      return "Forwardport result:OK"
    }
    if (cmd.startsWith("fport rm ")) {
      assert.equal(key, "")
      assert.equal(`DEMO ${cmd.slice(9)} [Forward]`, mapping)
      assert.equal(calls.at(-1), "/ScrcpyService/onEnd")
      mapping = ""
      return "Remove forward ruler success"
    }
    if (cmd.includes("echo RELEASED")) {
      assert.match(cmd, /\/proc\/345\/stat/)
      assert.match(cmd, /123456/)
      assert.equal(mapping, "")
      calls.push("released")
      return "RELEASED"
    }
  }
  const s = await f.device.openSession({
    permissions: ["display.stream"],
    required: ["display.stream"],
  })
  try {
    assert.equal(mapping, "")
    const track = await s.openMedia({ capability: "display.stream", surfaceId: "main" })
    assert.deepEqual([track.format.width, track.format.height], [608, 1344])
    const frames = track.frames[Symbol.asyncIterator]()
    const first = (await frames.next()).value
    assert.equal(first.keyframe, true)
    assert.equal((await frames.next()).value.keyframe, false)
    await track.close()
  } finally {
    await s.close()
  }
  assert.deepEqual(calls, ["/ScrcpyService/onStart", "/ScrcpyService/onEnd", "released"])
  assert.equal(f.writes.length, 0)
})

test("existing video forwards are not borrowed or removed", async (t) => {
  const f = await fake(t)
  f.cast = (cmd) => {
    if (cmd.includes("echo VERIFIED")) return "VERIFIED"
    if (cmd === "fport ls") return "DEMO tcp:1234 localabstract:scrcpy_grpc_socket [Forward]"
  }
  const s = await open(t, f.device, {
    permissions: ["display.stream"],
    required: ["display.stream"],
  })
  await assert.rejects(
    s.openMedia({ capability: "display.stream", surfaceId: "main" }),
    /MEDIA_BUSY/,
  )
  assert.equal(
    f.commands.filter(({ cmd }) => cmd.includes("echo STARTED") || cmd.startsWith("fport rm"))
      .length,
    0,
  )
})
async function liveSession(t, f, confirmIdle) {
  const capture = async (_, __, signal) => ({
    width: 50,
    height: 100,
    frames: (async function* () {
      yield {
        data: Buffer.of(0, 0, 1, 101, 1),
        frameSeq: 1,
        ptsUs: 1n,
        keyframe: true,
        discontinuity: false,
      }
      if (!signal.aborted) await once(signal, "abort")
    })(),
    close: async () => {},
    requestKeyframe() {},
    confirmIdle,
  })
  const s = await open(t, new HarmonyDevice(f.transport, { capture }), {
    permissions: [...use.permissions, "display.stream"],
    required: ["display.stream", "control"],
  })
  const track = await s.openMedia({ capability: "display.stream", surfaceId: "main" })
  await track.frames[Symbol.asyncIterator]().next()
  await s.observe({ surfaceId: "main", include: ["nodes"] })
  await s.acquireControl()
  return { s, track }
}

test("a stationary stream needs both a matching tree and encoder acknowledgement after frame expiry", async (t) => {
  const f = await fake(t)
  let responds = false
  const { s, track } = await liveSession(t, f, async () => responds)
  const now = performance.now.bind(performance)
  t.mock.method(performance, "now", () => now() + 6000)
  const observe = () => s.observe({ surfaceId: "main", include: [] })
  await assert.rejects(observe(), /STALE_OBSERVATION/)
  responds = true
  assert.equal((await observe()).frame.streamId, track.streamId)
  f.layout.children[0].attributes.bounds = "[0,0][42,60]"
  await s.observe({ surfaceId: "main", include: ["nodes"] })
  await assert.rejects(observe(), /STALE_OBSERVATION/)
  assert.equal(f.writes.length, 0)
})

test("live uinput gestures use validated device pixels and never fall back after a lost reply", async (t) => {
  const f = await fake(t)
  f.help += "\n__UINPUT__\n-T --touch\n-c <x> <y> -touch screen click\n-m <x> <y> [smooth time]"
  const { s } = await liveSession(t, f)
  const tap = { type: "tap", target: { x: 80, y: 165 } }
  const swipe = { type: "swipe", start: { x: 80, y: 165 }, end: { x: 5, y: 10 }, durationMs: 300 }
  for (const [actionId, action, reply] of [
    ["tap", tap, "click coordinate: (80, 165)"],
    ["move", swipe, "smoothTimeMs:300"],
    ["lost", tap, ""],
  ]) {
    const v = await s.observe({ surfaceId: "main", include: [] })
    f.inputReply = `${reply}\n`
    f.drop = !reply
    const input = { actionId, observationId: v.observationId, action }
    await s.act(input)
    assert.equal(
      (await s.wait({ actionId, timeoutMs: 1000 })).status,
      reply ? "dispatched" : "unknown",
    )
    await s.act(input)
  }
  assert.equal(f.writes.length, 3)
  assert.match(f.writes[0], /^shell uinput -T -c 80 165 40 && echo RK_/)
  assert.match(f.writes[1], /^shell uinput -T -m 80 165 5 10 300 && echo RK_/)
  assert.ok(f.writes.every((cmd) => !cmd.includes("uiInput")))
})

test("live video taps follow device geometry while unrelated nodes change, never after track close", async (t) => {
  const f = await fake(t)
  const { s, track } = await liveSession(t, f)
  const view = await s.observe({ surfaceId: "main", include: [] })
  assert.equal(view.frame.streamId, track.streamId)
  assert.equal(view.width, 100)
  assert.equal(view.height, 200)
  assert.equal(view.nodes, undefined)
  f.layout.children[0].attributes.bounds = "[0,0][42,60]"
  const intent = {
    actionId: "live-tap",
    observationId: view.observationId,
    action: { type: "tap", target: { x: 80, y: 165 } },
  }
  assert.equal((await s.act(intent)).status, "accepted")
  assert.equal((await s.wait({ actionId: intent.actionId, timeoutMs: 1000 })).status, "dispatched")
  assert.match(f.writes[0], /click 80 165 /)
  assert.equal(f.commands.filter((c) => c.cmd.includes("uitest dumpLayout")).length, 1)
  const another = await s.observe({ surfaceId: "main", include: [] })
  await track.close()
  const old = { ...intent, actionId: "old", observationId: another.observationId }
  const receipt = await s.act(old)
  const result =
    receipt.status === "accepted"
      ? await s.wait({ actionId: old.actionId, timeoutMs: 1000 })
      : receipt
  assert.equal(result.code, "STALE_OBSERVATION")
  assert.equal(f.writes.length, 1)
})
test("UITest No Error confirms a complete click but cannot mask a real error on another line", async (t) => {
  const f = await fake(t)
  const session = await open(t, f.device)
  await session.acquireControl()
  for (const [id, reply, status] of [
    ["ok", "No Error\r\n", "dispatched"],
    ["err", "No Error\nError: permission denied\n", "unknown"],
    ["bad", "USAGE : click\n", "unknown"],
  ]) {
    f.inputReply = reply
    const input = await intent(session, id)
    await session.act(input)
    assert.equal((await session.wait({ actionId: id, timeoutMs: 1000 })).status, status)
    assert.equal((await session.act(input)).status, status)
  }
  assert.equal(f.writes.length, 3)
})

test("Recents uses one bottom-edge swipe with a hold when supported, even if the reply is lost", async (t) => {
  const f = await fake(t)
  f.help += " keyEvent\n__UINPUT__\n-T  --touch\n-m <x> <y> <x> <y> [-k keep time] [smooth time]"
  const { s } = await liveSession(t, f)
  const { recents } = JSON.parse(readFileSync("protocol/fixtures/navigation.json", "utf8"))
  for (const lost of [false, true]) {
    f.drop = lost
    f.inputReply = "keepTimeMs:400\nsmoothTimeMs:320\n"
    const { observationId } = await s.observe({ surfaceId: "main", include: [] })
    const actionId = s.nextActionId()
    const input = { actionId, observationId, action: recents }
    assert.equal((await s.act(input)).status, "accepted")
    const result = await s.wait({ actionId, timeoutMs: 1000 })
    assert.equal(result.status, lost ? "unknown" : "dispatched")
    assert.equal((await s.act(input)).status, result.status)
  }
  assert.deepEqual(
    f.writes.map((s) => s.split(" &&")[0]),
    Array(2).fill("shell uinput -T -m 50 199 50 124 -k 400 320"),
  )
})

test("navigation keys require UITest support and use only the four advertised commands", async (t) => {
  const f = await fake(t)
  const keys = JSON.parse(readFileSync("protocol/fixtures/navigation.json", "utf8"))
  const press = async (s, key) => {
    const { observationId } = await s.observe({ surfaceId: "main" })
    const actionId = s.nextActionId()
    const first = await s.act({
      actionId,
      observationId,
      action: keys[key] ?? { type: `input.${key}`, version: "1", params: {} },
    })
    return first.status === "accepted" ? s.wait({ actionId, timeoutMs: 2000 }) : first
  }
  const old = await open(t, f.device)
  await old.acquireControl()
  assert.equal((await press(old, "home")).status, "rejected")
  await old.releaseControl()
  f.help += " keyEvent"
  const session = await open(t, f.device)
  assert.equal((await session.describe()).capabilities["input.key"].state, "ready")
  await session.acquireControl()
  for (const key of ["back", "home", "recents", "power"])
    assert.equal((await press(session, key)).status, "dispatched")
  assert.equal((await press(session, "unlisted")).status, "rejected")
  assert.deepEqual(
    f.writes.map((s) => s.split(" &&")[0]),
    ["Back", "Home", "2210", "18"].map((key) => `shell uitest uiInput keyEvent ${key}`),
  )
})

test("MCP supports a redacted focused editor without granting password or video access", async (t) => {
  const f = await fake(t)
  const catalog = agentCatalog([f.target], {
    text: true,
    image: true,
    apps: [{ targetId: f.target, appId: "dev.allowed" }],
  })
  f.layout.children[0].attributes.bundleName = "dev.allowed"
  f.layout.children[0].attributes.hostWindowId = "12"
  f.layout.children[0].attributes.id = "buttonId"
  f.layout.children[1].attributes.bundleName = "dev.other"
  const peer = new DeviceMcp(catalog, true, { image: true })
  t.after(() => peer.close())
  const targetId = "harmony-1"
  const call = async (name, args = {}) =>
    (
      await peer.receive({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name, arguments: { targetId, ...args } },
      })
    ).result
  await peer.receive({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  })
  await peer.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
  const { structuredContent: profile } = await call("device", { op: "connect" })
  const contract = JSON.parse(readFileSync("protocol/fixtures/mcp.json", "utf8"))
  assert.deepEqual(profile.actions, [...contract.actions.harmony, "typeText"])
  assert.equal(profile.text, true)
  assert.equal(profile.image, "unsupported")
  assert.equal(profile.imageReason, "HARMONY_SNAPSHOT_UNAVAILABLE")
  assert.equal(profile.appOps, undefined)
  const context = (
    await call("observe", { context: true, filter: { id: "buttonId", windowId: 12 } })
  ).structuredContent
  assert.equal(context.nodes.length, 1)
  assert.deepEqual(context.context.visibleAppIds, ["dev.allowed"])
  assert(!JSON.stringify(context).includes("dev.other"))
  assert.equal(profile.constraints.maxLength, 512)
  assert.equal(
    (await call("observe", { include: ["image"] })).content[0].text,
    "SNAPSHOT_UNAVAILABLE",
  )
  const field = f.layout.children[1]
  field.attributes.focused = "false"
  field.attributes.id = "hidden"
  field.children = [
    { attributes: { ...field.attributes, type: "Text", text: "hidden" }, children: [] },
  ]
  const initial = await call("observe", { controlDetails: true, filter: { role: "textbox" } })
  assert(!JSON.stringify(initial).includes("hidden"))
  const box = initial.structuredContent.nodes[0]
  assert.equal(box.focused, false)
  assert.equal(box.name, "")
  assert.equal(box.id, undefined)
  const tap = await call("act", {
    actionId: "focus",
    observationId: initial.structuredContent.observationId,
    action: { type: "tap", target: { ref: box.ref } },
  })
  assert.equal(tap.structuredContent.status, "dispatched")
  assert.match(f.writes[0], /click 70 80/)
  field.attributes.focused = "true"
  const view = await call("wait", { until: { role: "textbox", focused: true } })
  assert(view.structuredContent.matched)
  assert(!JSON.stringify(view).includes("hidden"))
  const submit = (observationId, actionId, action = { type: "typeText", text: "Demo 123" }) =>
    call("act", { observationId, actionId, action })
  const { observationId } = view.structuredContent
  assert.equal(
    (await submit(observationId, "t1", { type: "home" })).content[0].text,
    "UNSUPPORTED_ACTION",
  )
  assert.equal(
    (await submit(observationId, "t1", { type: "typeText", text: "\n" })).content[0].text,
    "UNSUPPORTED_TEXT",
  )
  assert.equal((await submit(observationId, "t1")).structuredContent.status, "dispatched")
  assert.equal(f.writes.length, 2)
  f.layout.children[1].attributes.password = "true"
  const password = await call("observe")
  assert(!JSON.stringify(password).includes("hidden"))
  assert.equal(password.structuredContent.nodes.filter((n) => n.editable).length, 0)
  assert.equal(
    (await submit(password.structuredContent.observationId, "t2")).content[0].text,
    "NO_FOCUSED_EDITOR",
  )
  assert.equal(f.writes.length, 2)
})
