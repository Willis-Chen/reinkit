import assert from "node:assert/strict"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import test from "node:test"
import { AndroidDevice, RemoteError, RuntimeClient } from "@reinkit/host"
import { decodeRequest, encodeFrame, paths } from "@reinkit/protocol"
import { WebSocketServer } from "ws"

const fixture = (name) =>
  JSON.parse(
    readFileSync(new URL(`../../../protocol/fixtures/${name}.json`, import.meta.url), "utf8"),
  )
const { calls, event } = fixture("control")
const { track, audio, frames } = fixture("media")
const binding = { runtimeId: "r1", sessionId: "s1" }

async function loopback(
  t,
  { override, wrongHeader = false, wrongLength = false, legacy = false, playback } = {},
) {
  const [hello, expected] = structuredClone(calls.hello).map((message) =>
    playback ? { ...message, mediaFormats: [...message.mediaFormats, "audio/raw"] } : message,
  )
  if (legacy) delete expected.uiChunks
  const messages = []
  const events = []
  const server = createServer((req, res) => {
    assert.equal(req.url, "/v1/blobs/pic")
    assert.equal(req.headers.authorization, "Bearer example")
    res.setHeader("Content-Type", "image/png")
    res.end(wrongLength ? "long" : "png")
  })
  const sockets = new WebSocketServer({ server })
  t.after(() => {
    for (const ws of sockets.clients) ws.terminate()
    sockets.close()
    server.closeAllConnections()
    server.close()
  })
  sockets.on("connection", (ws, req) => {
    if (req.url === paths.media) {
      const isAudio = req.headers.authorization === "Bearer sound"
      assert.equal(req.headers.authorization, isAudio ? "Bearer sound" : "Bearer example")
      const header = isAudio ? (playback ?? audio) : track
      ws.send(JSON.stringify(wrongHeader ? { ...header, streamId: "other" } : header))
      if (header === playback) return
      const bytes = Buffer.from(frames[isAudio ? 1 : 0][6], "hex")
      ws.send(bytes.subarray(0, 7), { fin: false })
      ws.send(bytes.subarray(7), { fin: true })
      return
    }
    assert.equal(req.url, paths.control)
    assert.equal(req.headers.authorization, "Bearer local")
    ws.on("message", (bytes, binary) => {
      assert.equal(binary, false)
      const request = decodeRequest(bytes.toString())
      const { id, method, params } = request
      messages.push(method)
      function reply(result, requestId = id) {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: requestId, result }))
      }
      if (override?.({ ws, request, reply })) return
      if (method === "media.open" && playback && params.capability === "audio.playback")
        return reply({ ...playback, token: "sound", expiresInMs: 1000 })
      if (method === "media.open" && params.capability === "audio.microphone")
        return reply({ ...audio, token: "sound", expiresInMs: 1000 })
      reply(method === "hello" ? expected : calls[method][1])
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const { client, negotiated } = await RuntimeClient.connect(
    {
      port: server.address().port,
      token: "local",
      timeoutMs: 1500,
      onEvent: (e) => {
        events.push(e)
      },
    },
    hello,
  )
  t.after(() => client.close())
  assert.deepEqual(negotiated, expected)
  await client.request("session.open", calls["session.open"][0])
  return { client, messages, events, sockets, port: server.address().port }
}

test("frame observation policy and action sequence survive explicit resume", async (t) => {
  const types = []
  const { port } = await loopback(t, {
    override: ({ request }) => {
      if (request.method === "events.subscribe") types.push(request.params.types)
    },
  })
  const device = new AndroidDevice({
    connectRuntime: async () => ({
      port,
      token: "local",
      targetId: "lab-01",
      close: async () => {},
    }),
  })
  const options = { permissions: ["display.stream"], required: [] }
  const viewer = await device.openSession({ ...options, frameObservations: false })
  try {
    assert.equal(viewer.nextActionId(), "rk.seq.1")
    await viewer.resume()
    assert.equal(viewer.nextActionId(), "rk.seq.2")
    assert.equal(types.length, 2)
    assert.deepEqual(types[0], types[1])
    assert(!types[0].includes("observation.available"))
    assert(types[0].includes("control.revoked"))
  } finally {
    await viewer.close()
  }
  const regular = await device.openSession(options)
  try {
    assert(types.at(-1).includes("observation.available"))
    assert.equal(regular.nextActionId(), "rk.seq.1")
  } finally {
    await regular.close()
  }
})

test("action events can beat act replies, missing events only query once, and disconnect never replays", async (t) => {
  let seq = calls["events.subscribe"][1].seq
  const { port, messages } = await loopback(t, {
    override: ({ request, ws, reply }) => {
      const { actionId } = request.params
      if (request.method === "wait") {
        assert.equal(request.params.timeoutMs, 0)
        reply({ actionId, status: "unknown" })
        return true
      }
      if (request.method !== "act") return
      const notify = (id, status) =>
        ws.send(
          JSON.stringify({
            ...event,
            params: {
              ...event.params,
              seq: ++seq,
              type: "action.changed",
              data: { actionId: id, status },
            },
          }),
        )
      notify("other", "rejected")
      notify(actionId, "accepted")
      if (actionId === "first") notify(actionId, "dispatched")
      reply({ actionId, status: "accepted" })
      if (actionId === "lost") ws.close()
      return true
    },
  })
  const device = new AndroidDevice({
    connectRuntime: async () => ({
      port,
      token: "local",
      targetId: "lab-01",
      close: async () => {},
    }),
  })
  const session = await device.openSession({ permissions: ["control"], required: [] })
  await session.acquireControl()
  const send = (actionId, timeout) =>
    session.actAndWait({ actionId, observationId: "o41", action: calls.act[0].action }, timeout)
  assert.equal((await send("first", 500)).status, "dispatched")
  assert(!messages.includes("wait"))
  assert.equal((await send("missing", 10)).status, "unknown")
  assert.equal((await send("lost", 500)).status, "unknown")
  assert.deepEqual(
    messages.filter((m) => ["act", "wait"].includes(m)),
    ["act", "act", "wait", "act"],
  )
  await session.close()
})

test("an event arriving during close cannot interrupt the close receipt", async (t) => {
  const { port, messages } = await loopback(t, {
    override: ({ request, ws, reply }) => {
      if (request.method !== "session.close") return
      ws.send(JSON.stringify({ ...event, params: { ...event.params, seq: 32 } }))
      setTimeout(() => reply({ ok: true }), 20)
      return true
    },
  })
  let closed = 0
  const device = new AndroidDevice({
    connectRuntime: async () => ({
      port,
      token: "local",
      targetId: "lab-01",
      close: async () => {
        closed++
      },
    }),
  })
  const session = await device.openSession({ permissions: ["control"], required: [] })
  await session.close()
  assert(!messages.includes("events.ack"))
  assert.equal(closed, 1)
})

test("cancel overtakes wait; event and RPCs use independent IDs", async (t) => {
  let waiting
  const { client, events } = await loopback(t, {
    override: ({ request, reply, ws }) => {
      if (request.method === "wait") {
        waiting = request.id
        return true
      }
      if (request.method === "cancel") {
        ws.send(JSON.stringify(event))
        reply(calls.cancel[1])
        reply(calls.wait[1], waiting)
        return true
      }
    },
  })
  const wait = client.request("wait", calls.wait[0])
  const cancel = client.request("cancel", calls.cancel[0])
  assert.deepEqual(await cancel, calls.cancel[1])
  assert.deepEqual(await wait, calls.wait[1])
  assert.deepEqual(events, [event.params])
  await assert.rejects(
    client.request("control.acquire", { ...binding, sessionId: "s2" }),
    /mismatch/,
  )
  await assert.rejects(client.request("session.open", calls["session.open"][0]), /bound/)
})

test("separate video/audio WS, fragmented frames, HTTP and idempotent close", async (t) => {
  const { client, sockets, messages } = await loopback(t)
  const v = await client.openMedia(calls["media.open"][0])
  const a = await client.openMedia({ ...binding, capability: "audio.microphone" })
  assert.equal(sockets.clients.size, 3)
  assert.equal((await v.frames.next()).value.ptsUs, 4294967297n)
  assert.equal((await a.frames.next()).value.ptsUs, 18446744073709551615n)
  assert.deepEqual([...a.format.audioSpecificConfig], [18, 16])
  await Promise.all([v.close(), v.close()])
  assert.equal(messages.filter((m) => m === "media.close").length, 1)
  assert.equal(Buffer.from(await client.readBlob(calls["blob.open"][0])).toString(), "png")
  assert.equal((await client.request("session.describe", binding)).sessionId, "s1")
  const next = a.frames.next()
  await client.request("session.close", binding)
  assert.equal((await next).done, true)
  await assert.rejects(client.request("session.renew", binding), /Disconnected/)
})

test("wrong media binding and wrong blob length do not kill control", async (t) => {
  const { client, messages } = await loopback(t, { wrongHeader: true, wrongLength: true })
  await assert.rejects(client.openMedia(calls["media.open"][0]), /Invalid/)
  assert.ok(messages.includes("media.close"))
  await assert.rejects(client.readBlob(calls["blob.open"][0]), /Invalid/)
  assert.deepEqual(await client.request("control.acquire", binding), { controlEpoch: 4 })
})

test("RPC errors preserve codes; disconnect fails pending action without replay", async (t) => {
  const { client, messages } = await loopback(t, {
    override: ({ request, ws }) => {
      if (request.method === "act") {
        ws.terminate()
        return true
      }
      if (request.method === "control.acquire") {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32000, message: "Busy", data: { code: "CONTROL_BUSY" } },
          }),
        )
        return true
      }
    },
  })
  await assert.rejects(
    client.request("control.acquire", binding),
    (e) => e instanceof RemoteError && e.detail.data.code === "CONTROL_BUSY",
  )
  await assert.rejects(client.request("act", calls.act[0]), /Disconnected/)
  assert.equal(messages.filter((m) => m === "act").length, 1)
})

test("reject a reply for another action before notifying the caller", async (t) => {
  const { client } = await loopback(t, {
    override: ({ request, reply }) => {
      if (request.method === "act") {
        reply({ status: "matched", actionId: "different" })
        return true
      }
    },
  })
  await assert.rejects(client.request("act", calls.act[0]), /Action mismatch/)
  await assert.rejects(client.request("session.describe", binding), /Disconnected/)
})

test("cross-session events fail closed", async (t) => {
  const { client, events } = await loopback(t, {
    override: ({ request, ws }) => {
      if (request.method === "cancel") {
        ws.send(JSON.stringify({ ...event, params: { ...event.params, sessionId: "other" } }))
        return true
      }
    },
  })
  await assert.rejects(client.request("cancel", calls.cancel[0]), /Session mismatch/)
  assert.equal(events.length, 0)
})

async function pcmReader(t, livePlayback) {
  const playback = {
    ...audio,
    format: {
      kind: "audio",
      codec: "pcm_s16le",
      sampleRate: 48000,
      channels: 1,
      audioSpecificConfig: "",
    },
  }
  const { client, sockets, messages } = await loopback(t, { playback })
  const source = {
    ...binding,
    capability: "audio.playback",
    sourceId: "uid:10001",
    options: { codec: "pcm_s16le" },
  }
  const sound = await client.openMedia(source, { livePlayback })
  const media = [...sockets.clients][1]
  let seq = 0
  function sendPackets(count) {
    for (let i = 0; i < count; i++)
      media.send(
        encodeFrame("audio", {
          frameSeq: ++seq,
          ptsUs: BigInt(seq) * 20000n,
          keyframe: false,
          discontinuity: false,
          data: new Uint8Array(1920),
        }),
      )
  }
  async function flush() {
    const ack = once(media, "pong")
    media.ping()
    await ack
  }
  return { sound, media, sendPackets, flush, messages, client }
}

test("a delayed live PCM reader catches up with one marked gap and keeps the same subscription", async (t) => {
  const { sound, sendPackets, flush, messages } = await pcmReader(t, true)
  sendPackets(1)
  assert.equal((await sound.frames.next()).value.frameSeq, 1)
  sendPackets(90)
  await flush()
  for (let seq = 84; seq <= 91; seq++) {
    const { value } = await sound.frames.next()
    assert.equal(value.frameSeq, seq)
    assert.equal(value.discontinuity, seq === 84)
  }
  sendPackets(1)
  const next = (await sound.frames.next()).value
  assert.equal(next.frameSeq, 92)
  assert.equal(next.discontinuity, false)
  assert(!messages.includes("media.close"))
  await sound.close()
  assert.equal(messages.filter((m) => m === "media.close").length, 1)
})

test("recording keeps the entire PCM sequence and does not opt into live skipping", async (t) => {
  const { sound, sendPackets, flush } = await pcmReader(t, undefined)
  sendPackets(32)
  await flush()
  for (let seq = 1; seq <= 32; seq++) {
    const { value } = await sound.frames.next()
    assert.equal(value.frameSeq, seq)
    assert.equal(value.discontinuity, false)
  }
  await sound.close()
})

test("a permanently stalled playback reader still releases only its own track", async (t) => {
  const { sound, media, sendPackets, client } = await pcmReader(t, true)
  const closed = once(media, "close")
  sendPackets(251)
  await closed
  await assert.rejects(sound.frames.next(), /overloaded/)
  assert.deepEqual(await client.request("control.acquire", binding), { controlEpoch: 4 })
})

test("bad frame terminates only the track", async (t) => {
  const { client, sockets } = await loopback(t)
  const video = await client.openMedia(calls["media.open"][0])
  await video.frames.next()
  const media = [...sockets.clients][1]
  media.send(Buffer.from([1, 2]))
  await assert.rejects(video.frames.next(), /Invalid/)
  assert.deepEqual(await client.request("control.acquire", binding), { controlEpoch: 4 })
})

test("UI reads negotiate multipart results and preserve the last node over 1 MiB", async (t) => {
  const tail = { ref: "tail", name: "末尾", role: "text", parent: "first" }
  const nodes = [{ ref: "first", role: "list", name: "中".repeat(400000) }, tail]
  for (const legacy of [true, false]) {
    const { client } = await loopback(t, {
      legacy,
      override: ({ request, ws, reply }) => {
        if (!["observe", "android.invoke"].includes(request.method)) return
        assert.equal(request.params.uiChunks, legacy ? undefined : true)
        const result = { ...calls.observe[1], nodes: legacy ? [tail] : nodes }
        if (legacy) {
          reply(result)
          return true
        }
        const id = request.id
        const text = JSON.stringify({ jsonrpc: "2.0", id, result })
        let index = 0
        for (let i = 0; i < text.length; i += 100000)
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "ui.chunk",
              params: { id, index: index++, data: text.slice(i, i + 100000) },
            }),
          )
        reply({ uiChunks: index })
        return true
      },
    })
    for (const [method, params] of [
      ["observe", calls.observe[0]],
      ["android.invoke", { ...binding, operation: "ui.tree", params: {} }],
    ]) {
      const result = await client.request(method, params)
      assert.deepEqual(result.nodes, legacy ? [tail] : nodes)
    }
  }
})
