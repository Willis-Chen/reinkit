import { randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  decodeRequest,
  encodeServerMessage,
  MAX_CONTROL_BYTES,
  negotiateVersion,
  ProtocolError,
  paths,
  SnapshotSlot,
} from "@reinkit/protocol"
import { WebSocket, WebSocketServer } from "ws"
import { Control } from "./control.mjs"
import { observation } from "./observation.mjs"
import { Video } from "./video.mjs"

const leaseMs = 30000
const mime = { avc1: "video/avc", hvc1: "video/hevc" }
const fail = (code) => {
  throw new Error(code)
}
const errors = new Set([
  "INCOMPATIBLE_VERSION",
  "SESSION_MISMATCH",
  "CAPABILITY_UNAVAILABLE",
  "PERMISSION_DENIED",
  "UNKNOWN_SURFACE",
  "UNSUPPORTED",
  "FORMAT_UNAVAILABLE",
  "MEDIA_BUSY",
  "BLOB_UNAVAILABLE",
  "IMAGE_TOO_LARGE",
  "SNAPSHOT_UNAVAILABLE",
  "TREE_TOO_LARGE",
  "UI_CHANGED",
  "STALE_OBSERVATION",
  "INVALID_TREE",
  "INVALID_ACTION",
  "CONTROL_LOST",
  "CONTROL_BUSY",
  "ACTION_ID_CONFLICT",
  "SESSION_ACTION_LIMIT",
  "FOREGROUND_UNAVAILABLE",
])

export async function serve(device, targetId, onIdle) {
  const runtimeId = randomUUID()
  const token = randomUUID()
  const sessions = new Set()
  let geometryVersion = 1
  const surface = () => ({ surfaceId: "main", geometryVersion })
  const video = new Video(
    device,
    () => geometryVersion,
    () => {
      geometryVersion++
      for (const session of sessions) session.notify("surface.changed", surface())
    },
  )
  const control = new Control(
    device,
    () => geometryVersion,
    (owner) => video.frame(owner),
  )
  const transfers = new WeakMap()
  function claim(req) {
    if (!req.url?.startsWith(paths.blobs)) return false
    for (const session of sessions) {
      const data = session.image.take(req.url, req.headers.authorization, performance.now())
      if (data) {
        transfers.set(req, data)
        return true
      }
    }
    return false
  }
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    maxPayload: MAX_CONTROL_BYTES,
    perMessageDeflate: false,
    verifyClient: ({ req }) =>
      !req.headers.origin &&
      (claim(req) ||
        (req.url === paths.media && video.accepts(req.headers.authorization)) ||
        (req.url === paths.control && req.headers.authorization === `Bearer ${token}`)),
  })
  let idle
  function scheduleIdle() {
    if (onIdle && !server.clients.size) idle = setTimeout(onIdle, 5000)
  }
  server.on("connection", (ws, req) => {
    clearTimeout(idle)
    ws.once("close", scheduleIdle)
    ws.on("error", () => ws.terminate())
    const data = transfers.get(req)
    if (data) {
      transfers.delete(req)
      ws.send(data, () => ws.close())
      return
    }
    if (req.url === paths.media) {
      video.attach(ws, req.headers.authorization)
      return
    }
    let negotiated = false
    let grants
    let types = []
    let seq = 0
    let pending = 0
    const binding = { runtimeId, sessionId: randomUUID() }
    const session = {
      image: new SnapshotSlot(),
      codecs: [],
      actions: new Map(),
      disconnect: () => ws.terminate(),
      notify(type, data) {
        if (ws.readyState !== WebSocket.OPEN || !types.includes(type)) return
        ws.send(
          encodeServerMessage({
            jsonrpc: "2.0",
            method: "event",
            params: { ...binding, seq: ++seq, type, data },
          }),
        )
      },
    }
    const deadline = setTimeout(session.disconnect, leaseMs)
    ws.on("close", () => {
      clearTimeout(deadline)
      session.image.clear()
      session.read = undefined
      control.release(session)
      sessions.delete(session)
      void video.close(session).catch(() => console.error("iOS video shutdown failed"))
    })
    const describe = () => ({
      ...binding,
      targetId,
      surfaces: [surface()],
      capabilities: grants,
      ...(control.owner === session && { controlEpoch: control.epoch }),
    })
    async function handle({ method, params }) {
      if (method === "hello") {
        if (negotiated || params.targetId !== targetId) fail("SESSION_MISMATCH")
        const version = negotiateVersion(params.versions)
        if (!version) fail("INCOMPATIBLE_VERSION")
        negotiated = true
        session.codecs = device.codecs.filter((key) => params.mediaFormats.includes(mime[key]))
        return {
          targetId,
          runtimeId,
          version,
          mediaFormats: session.codecs.map((key) => mime[key]),
          maxMessageBytes: MAX_CONTROL_BYTES,
        }
      }
      if (!negotiated || params.runtimeId !== runtimeId) fail("SESSION_MISMATCH")
      if (method === "session.resume") fail("UNSUPPORTED")
      if (method === "session.open") {
        if (grants) fail("SESSION_MISMATCH")
        const allowed = new Map([
          ["ui.observe", { state: "ready", constraints: { coordinates: "points" } }],
          [
            "display.stream",
            session.codecs.length
              ? { state: "ready", constraints: { codecs: session.codecs } }
              : {
                  state: "unavailable",
                  reason: device.codecs.length ? "no_common_codec" : "display_unavailable",
                },
          ],
        ])
        if (device.screenshot) allowed.set("display.snapshot", { state: "ready" })
        if (device.application)
          allowed.set("app.manage", {
            state: "ready",
            actions: ["current", "status", "launch", "stop", "restart"],
          })
        if (device.perform) {
          allowed.set("control", {
            state: "ready",
            constraints: { gestures: "complete", maxAgeMs: 5000 },
          })
          allowed.set("input.text", {
            state: "ready",
            actions: [
              "typeText",
              "input.clearText",
              "input.replaceText",
              "input.submit",
              "input.deleteBackward",
            ],
            constraints: { maxLength: 1024, maxEraseLength: 128 },
          })
        }
        const requested = Object.fromEntries(
          params.permissions.map((key) => [key, allowed.get(key) ?? { state: "unsupported" }]),
        )
        if (params.required.some((key) => requested[key]?.state !== "ready"))
          fail("CAPABILITY_UNAVAILABLE")
        if (
          requested.control?.state === "ready" &&
          requested["input.text"]?.state === "ready" &&
          requested["ui.observe"]?.state === "ready"
        ) {
          requested["keyboard.press"] = {
            state: "ready",
            version: "1",
            actions: ["keyboard.press"],
            constraints: { keys: ["Backspace", "Enter"] },
          }
        }
        if (requested.control?.state === "ready") {
          requested["input.key"] = {
            state: "ready",
            version: "1",
            actions: [
              "input.home",
              "input.recents",
              ...(device.powerButton ? ["input.power"] : []),
            ],
          }
          requested["input.touch"] = {
            actions: [
              "tap",
              "activate",
              "swipe",
              "input.doubleTap",
              "input.longPress",
              "input.drag",
            ],
            state: "ready",
            constraints: {
              coordinates: "points",
              continuous: false,
              ...(device.touchSurface &&
              requested["display.stream"]?.state === "ready" &&
              requested["ui.observe"]?.state === "ready"
                ? { streamObservation: true }
                : {}),
            },
          }
        }
        grants = requested
        sessions.add(session)
        deadline.refresh()
        return { ...describe(), leaseMs, resumeToken: randomUUID() }
      }
      if (!grants || params.sessionId !== binding.sessionId) fail("SESSION_MISMATCH")
      if ("surfaceId" in params && params.surfaceId !== "main") fail("UNKNOWN_SURFACE")
      switch (method) {
        case "session.describe":
          return describe()
        case "session.renew":
          deadline.refresh()
          return { leaseMs }
        case "session.close":
          types = []
          session.image.clear()
          session.read = undefined
          negotiated = false
          control.release(session)
          sessions.delete(session)
          grants = undefined
          await video.close(session)
          return { ok: true }
        case "events.subscribe":
          types = params.types
          return { snapshot: describe(), seq, window: 128 }
        case "events.ack":
          return { ok: true }
        case "control.acquire":
          if (grants.control?.state !== "ready")
            fail(device.perform ? "PERMISSION_DENIED" : "UNSUPPORTED")
          return control.acquire(session)
        case "control.release":
          return control.release(session, params.controlEpoch)
        case "ios.app":
          if (grants["app.manage"]?.state !== "ready") fail("PERMISSION_DENIED")
          if (params.op === "current" || params.op === "status")
            return device.application(params.op, params.appId)
          if (grants.control?.state !== "ready") fail("PERMISSION_DENIED")
          return control.application(session, params)
        case "act":
          return control.submit(session, params, grants)
        case "wait":
        case "cancel":
          return control.query(session, params, method === "cancel")
        case "observe": {
          if (grants["ui.observe"]?.state !== "ready") fail("PERMISSION_DENIED")
          const image = params.include?.includes("image")
          if (image && grants["display.snapshot"]?.state !== "ready") fail("PERMISSION_DENIED")
          const version = geometryVersion
          const generation = control.generation
          const request = Symbol()
          session.read = request
          session.view = undefined
          if (params.streamId !== undefined) {
            if (!grants["input.touch"]?.constraints?.streamObservation) fail("PERMISSION_DENIED")
            if (params.include?.length !== 0 || params.maxImageBytes !== undefined)
              fail("INVALID_ACTION")
            const frame = video.frame(session)
            if (frame?.streamId !== params.streamId) fail("STALE_OBSERVATION")
            const { width, height, scene } = await device.touchSurface()
            if (
              request !== session.read ||
              version !== geometryVersion ||
              video.frame(session)?.streamId !== frame.streamId
            )
              fail("STALE_OBSERVATION")
            const view = {
              observationId: randomUUID(),
              surfaceId: "main",
              geometryVersion: version,
              width,
              height,
              frame,
            }
            control.remember(session, view, scene, generation)
            return view
          }
          const hardware =
            device.powerButton && params.include?.length === 0 && grants.control?.state === "ready"
          const { root, bundleId, scene, width, height } = hardware
            ? await device.powerButton()
            : await device.observe()
          if (image && request !== session.read) fail("UI_CHANGED")
          const bytes = image ? await device.screenshot() : undefined
          if (version !== geometryVersion || (image && request !== session.read)) fail("UI_CHANGED")
          const view = hardware
            ? {
                observationId: randomUUID(),
                surfaceId: "main",
                geometryVersion: version,
                width,
                height,
              }
            : observation(root, version, bundleId)
          if (image) {
            if (!Buffer.isBuffer(bytes)) fail("SNAPSHOT_UNAVAILABLE")
            const id = randomUUID()
            view.image = session.image.put(bytes, id, performance.now(), params.maxImageBytes)
            setTimeout(() => session.image.clear(id), 5000).unref()
            if (!params.include.includes("nodes")) delete view.nodes
          }
          if (request === session.read && grants?.control?.state === "ready")
            control.remember(session, view, scene, generation)
          return view
        }
        case "blob.open":
          return session.image.open(params.blobId, randomUUID(), performance.now())
        case "media.open":
          if (params.capability !== "display.stream") fail("UNSUPPORTED")
          if (grants[params.capability]?.state !== "ready") fail("PERMISSION_DENIED")
          return video.open(session, params.options)
        case "media.close":
          await video.close(session, params.streamId)
          return { ok: true }
        default:
          fail("UNSUPPORTED")
      }
    }

    ws.on("message", async (bytes, binary) => {
      if (binary || ++pending > 32 || ws.bufferedAmount > MAX_CONTROL_BYTES) return ws.terminate()
      let request
      try {
        request = decodeRequest(bytes.toString())
        const result = await handle(request)
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeServerMessage({ jsonrpc: "2.0", id: request.id, result }, request.method))
          if (request.method === "session.close") ws.close()
        }
      } catch (e) {
        const code = errors.has(e.message) ? e.message : "REQUEST_FAILED"
        if (ws.readyState === WebSocket.OPEN)
          ws.send(
            encodeServerMessage({
              jsonrpc: "2.0",
              id: request?.id ?? null,
              error: {
                code: e instanceof ProtocolError ? e.code : -32000,
                message: code,
                data: { code },
              },
            }),
          )
      } finally {
        pending--
      }
    })
  })
  await once(server, "listening")
  scheduleIdle()
  return {
    token,
    port: server.address().port,
    async close() {
      onIdle = undefined
      clearTimeout(idle)
      const closed = new Promise((resolve) => server.close(resolve))
      for (const ws of server.clients) ws.terminate()
      try {
        await video.shutdown()
      } finally {
        await closed
      }
    },
  }
}
