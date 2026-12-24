import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { decodeRequest, encodeFrame, paths } from "@reinkit/protocol"
import { WebSocketServer } from "ws"

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../protocol/fixtures/${name}.json`, import.meta.url), "utf8"))
const { calls } = fixture("control")
const { track } = fixture("media")
const width = 432
const height = 768
const fps = 15

// Generate distinct, deterministic Annex B streams once, outside the timed run.
// Every iteration starts with an IDR and fresh parameter sets. No saved video.
export function pattern(index) {
  const bytes = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=${width}x${height}:rate=${fps}`,
      "-vf",
      `hue=h=${index * 17}`,
      "-frames:v",
      "45",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-tune",
      "zerolatency",
      "-threads",
      "1",
      "-b:v",
      "1M",
      "-g",
      "15",
      "-bf",
      "0",
      "-x264-params",
      "aud=1:repeat-headers=1:scenecut=0",
      "-f",
      "h264",
      "pipe:1",
    ],
    { maxBuffer: 2 ** 21 },
  )
  const aud = Buffer.from([0, 0, 0, 1, 9])
  const offsets = []
  for (let i = bytes.indexOf(aud); i !== -1; i = bytes.indexOf(aud, i + 5)) offsets.push(i)
  assert.equal(offsets.length, 45)
  return offsets.map((start, i) => {
    const data = bytes.subarray(start, offsets[i + 1])
    const keyframe = data.includes(Buffer.from([0, 0, 1, 0x65]))
    assert.equal(keyframe, i % fps === 0)
    return { data, keyframe }
  })
}

function play(ws, header, units, state) {
  ws.send(JSON.stringify(header))
  const start = performance.now()
  let frame = 0
  let timer
  function tick() {
    if (ws.readyState !== ws.OPEN) return
    if (ws.bufferedAmount > 2 ** 20) return ws.terminate()
    const unit = units[frame % units.length]
    ws.send(
      encodeFrame("video", {
        ...unit,
        frameSeq: frame + 1,
        ptsUs: BigInt(Math.round((frame * 1e6) / fps)),
        discontinuity: false,
      }),
    )
    frame++
    state.frames++
    timer = setTimeout(tick, start + (frame * 1000) / fps - performance.now())
  }
  ws.once("close", () => clearTimeout(timer))
  tick()
}

const nodes = ["ReinKit button", "ReinKit motion"].map((name, i) => ({
  name,
  ref: `n${i}`,
  role: i ? "view" : "button",
  sensitive: false,
  visible: true,
  enabled: true,
  clickable: !i,
  bounds: [40, 80 + i * 140, 340, 160 + i * 140],
}))

// One port and one writer per target. Reply to every accepted action only via
// wait, and independently count the actual transitions received on the wire.
export async function loopback(index, units) {
  const targetId = `loop-${String(index + 1).padStart(2, "0")}`
  const token = randomUUID()
  const runtimeId = randomUUID()
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false })
  await once(server, "listening")
  const port = server.address().port
  const state = {
    targetId,
    frames: 0,
    opened: 0,
    closed: 0,
    tracks: 0,
    down: 0,
    move: 0,
    up: 0,
    activate: 0,
    waits: 0,
    renew: 0,
  }
  const media = new Map()
  let writer
  let epoch = 0
  let error
  server.on("connection", (ws, req) => {
    const fail = (e) => {
      error ??= e
      ws.terminate()
    }
    ws.on("error", fail)
    if (req.url === paths.media) {
      const pending = media.get(req.headers.authorization)
      if (!pending || pending.socket) return fail(new Error("Invalid track"))
      pending.socket = ws
      play(ws, pending.header, units, state)
      return
    }
    if (req.url !== paths.control || req.headers.authorization !== `Bearer ${token}`)
      return fail(new Error("Invalid control link"))
    const sessionId = randomUUID()
    const binding = { runtimeId, sessionId }
    const description = { ...calls["session.describe"][1], ...binding, targetId }
    let trackKey
    let observation = 0
    let sequence = 0
    let events = 0
    let pending
    let pressed = false
    let opened = false
    const notify = (type, data) =>
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "event",
          params: { ...binding, seq: ++events, type, data },
        }),
      )
    function handle({ method, params: p }) {
      if ("runtimeId" in p) assert.equal(p.runtimeId, runtimeId)
      if ("sessionId" in p) {
        assert(opened)
        assert.equal(p.sessionId, sessionId)
      }
      switch (method) {
        case "hello":
          assert.equal(p.targetId, targetId)
          return { ...calls.hello[1], runtimeId, targetId }
        case "session.open":
          assert(!opened)
          opened = true
          state.opened++
          return { ...calls[method][1], ...description }
        case "events.subscribe":
          return { ...calls[method][1], snapshot: description }
        case "session.describe":
          return description
        case "session.renew":
          state.renew++
          break
        case "session.close":
          assert(!trackKey && writer !== ws && !pending && !pressed)
          opened = false
          state.closed++
          break
        case "media.open": {
          assert.equal(p.capability, "display.stream")
          assert.equal(p.options.quality, "low")
          assert.equal(p.options.codec, "avc1")
          assert(!trackKey)
          const header = {
            ...track,
            streamId: randomUUID(),
            format: { ...track.format, width, height },
          }
          const ticket = randomUUID()
          trackKey = `Bearer ${ticket}`
          media.set(trackKey, { header })
          state.tracks++
          return { ...header, token: ticket, expiresInMs: 5000 }
        }
        case "media.close":
          assert.equal(media.get(trackKey)?.header.streamId, p.streamId)
          media.delete(trackKey)
          trackKey = undefined
          state.tracks--
          break
        case "observe":
          return {
            ...calls.observe[1],
            width,
            height,
            observationId: `${sessionId}-${++observation}`,
            nodes: p.include?.length === 0 ? undefined : nodes,
          }
        case "control.acquire":
          assert(!writer)
          writer = ws
          return { controlEpoch: ++epoch }
        case "control.release":
          assert(writer === ws && p.controlEpoch === epoch && !pending && !pressed)
          writer = undefined
          notify("control.revoked", { controlEpoch: epoch })
          break
        case "act": {
          assert(writer === ws && p.controlEpoch === epoch && !pending)
          assert.equal(p.observationId, `${sessionId}-${observation}`)
          const { action, actionId } = p
          if (action.type === "activate") {
            assert.equal(action.target.ref, "n0")
            assert.equal(actionId, "test")
            assert.equal(state.activate++, 0)
          } else {
            assert.equal(actionId, `rk.seq.${++sequence}`)
            assert.equal(action.type, "input.gesture")
            const [step] = action.params.steps
            assert.equal(action.params.steps.length, 1)
            assert(step.x >= 0 && step.x < width && step.y >= 0 && step.y < height)
            assert(["down", "move", "up"].includes(step.phase))
            assert.equal(step.phase === "down", !pressed)
            pressed = step.phase !== "up"
            state[step.phase]++
          }
          pending = { actionId, status: "dispatched", injected: true }
          notify("action.changed", pending)
          return { actionId, status: "accepted" }
        }
        case "wait": {
          assert.equal(p.actionId, pending?.actionId)
          const result = pending
          pending = undefined
          state.waits++
          return result
        }
        case "events.ack":
          break
        default:
          throw new Error(`Unexpected test RPC ${method}`)
      }
      return calls[method][1]
    }
    ws.on("message", (bytes, binary) => {
      try {
        assert(!binary)
        const request = decodeRequest(bytes.toString())
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: handle(request) }))
      } catch (e) {
        fail(e)
      }
    })
  })
  return {
    targetId,
    token,
    port,
    runtimeId,
    state,
    idle() {
      if (error) throw error
      return !server.clients.size && !media.size && !writer && state.opened === state.closed
    },
    async close() {
      for (const ws of server.clients) ws.terminate()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
