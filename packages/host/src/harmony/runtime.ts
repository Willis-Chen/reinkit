import { randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  type Description,
  decodeRequest,
  encodeServerMessage,
  MAX_CONTROL_BYTES,
  negotiateVersion,
  type Permission,
  paths,
  type Request,
  type SessionEvent,
  SnapshotSlot,
  type WireResults,
} from "@reinkit/protocol"
import { type WebSocket, WebSocketServer } from "ws"
import type { HdcLink } from "../hdc/transport.js"
import { HarmonyActions } from "./actions.js"
import { type Capture, HarmonyMedia } from "./media.js"
import { type HarmonyInfo, observeLayout, screenCapture } from "./uitest.js"

const leaseMs = 15000
const ok = { ok: true } as const
const fault = (code: string): never => {
  throw new Error(code)
}

// Each instance exposes one authenticated session. The device lock spans all instances.
export class HarmonyRuntime {
  private readonly binding = { runtimeId: randomUUID(), sessionId: randomUUID() }
  private readonly token = randomUUID()
  private readonly image = new SnapshotSlot()
  private readonly actions: HarmonyActions
  private readonly media: HarmonyMedia
  private readonly server: WebSocketServer
  private readonly permissions = new Set<Permission>()
  private readonly history: SessionEvent[] = []
  private eventTypes = new Set<string>()
  private socket: WebSocket | undefined
  private next = 0
  private resumeToken: string | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private readonly revoked = () => this.expire()
  private revoking: Promise<void> | undefined
  private opened = false
  private cleanup: Promise<void> | undefined
  private geometry = 1
  private viewport: { width: number; height: number; time: number } | undefined
  private observation = 0

  constructor(
    private readonly link: HdcLink,
    private readonly info: HarmonyInfo,
    capture?: Capture,
    private readonly signal?: AbortSignal,
  ) {
    this.actions = new HarmonyActions(link, info, (receipt) =>
      this.publish({ type: "action.changed", data: receipt }),
    )
    this.media = new HarmonyMedia(link, capture, (streamId, reason) =>
      this.publish({ type: "media.ended", data: { streamId, reason } }),
    )
    const transfers = new WeakMap<import("node:http").IncomingMessage, Uint8Array>()
    const claim = (req: import("node:http").IncomingMessage) => {
      const bytes = this.image.take(req.url, req.headers.authorization, performance.now())
      if (!bytes) return false
      transfers.set(req, bytes)
      return true
    }
    this.server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      maxPayload: MAX_CONTROL_BYTES,
      perMessageDeflate: false,
      verifyClient: ({ req }: { req: import("node:http").IncomingMessage }) =>
        !req.headers.origin &&
        !this.closed &&
        (claim(req) ||
          (req.url === paths.control && req.headers.authorization === `Bearer ${this.token}`) ||
          (req.url === paths.media && this.media.authorize(req.headers.authorization))),
    })
    signal?.addEventListener("abort", this.revoked, { once: true })
    this.server.on("connection", (socket, req) => {
      socket.on("error", () => socket.terminate())
      const data = transfers.get(req)
      if (data) {
        transfers.delete(req)
        socket.send(data, () => socket.close())
        return
      }
      if (req.url === paths.media) {
        this.media.attach(socket, this.geometry)
        return
      }
      this.attach(socket)
    })
  }
  private publish(payload: Pick<SessionEvent, "type" | "data">) {
    if (!this.eventTypes.has(payload.type) || this.closed) return
    const event = { ...this.binding, ...payload, seq: ++this.next } as SessionEvent
    this.history.push(event)
    if (this.history.length > 128) this.history.shift()
    this.sendEvent(event)
  }
  private sendEvent(event: SessionEvent) {
    if (this.socket?.readyState === 1)
      this.socket.send(encodeServerMessage({ jsonrpc: "2.0", method: "event", params: event }))
  }
  private attach(ws: WebSocket) {
    let hello = false,
      pending = 0
    ws.on("close", () => {
      if (this.socket === ws) {
        this.socket = undefined
        void this.revoke().catch(() => this.expire())
      }
    })
    const reply = (text: string) => {
      if (ws.readyState !== 1) return
      if (ws.bufferedAmount > MAX_CONTROL_BYTES) ws.terminate()
      else ws.send(text)
    }
    ws.on("message", async (buf, binary) => {
      if (binary || !Buffer.isBuffer(buf) || ++pending > 128) {
        ws.terminate()
        return
      }
      let id: string | null = null
      try {
        const req = decodeRequest(buf.toString())
        id = req.id
        if (this.closed) fault("SESSION_CLOSED")
        if (req.method === "hello") {
          if (hello || req.params.targetId !== this.link.targetId) fault("TARGET_MISMATCH")
          const version = negotiateVersion(req.params.versions)
          if (!version) throw new Error("INCOMPATIBLE_VERSION")
          hello = true
          reply(
            encodeServerMessage(
              {
                jsonrpc: "2.0",
                id,
                result: {
                  targetId: this.link.targetId,
                  runtimeId: this.binding.runtimeId,
                  version,
                  mediaFormats: this.media.available
                    ? req.params.mediaFormats.filter((v) => v === "video/avc")
                    : [],
                  maxMessageBytes: MAX_CONTROL_BYTES,
                },
              },
              "hello",
            ),
          )
          return
        }
        if (!hello) fault("HELLO_REQUIRED")
        const result = await this.handle(ws, req)
        reply(encodeServerMessage({ jsonrpc: "2.0", id, result }, req.method))
      } catch (err) {
        const code =
          err instanceof Error && /^[A-Z_]+$/.test(err.message)
            ? err.message
            : "HARMONY_REQUEST_FAILED"
        reply(
          encodeServerMessage({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: code, data: { code } },
          }),
        )
      } finally {
        pending--
      }
    })
  }
  bracketSnapshot(observationId: string) {
    return this.actions.bracketSnapshot(observationId)
  }

  async connectRuntime() {
    if (this.closed) throw new Error("SESSION_CLOSED")
    if (!this.server.address()) await once(this.server, "listening")
    const address = this.server.address()
    if (!address || typeof address === "string") throw new Error("RUNTIME_UNAVAILABLE")
    return {
      targetId: this.link.targetId,
      port: address.port,
      token: this.token,
      mediaOpenTimeoutMs: 20000,
      // Session.close and lease expiry dispose the server. Resume keeps the ledger.
      close: async () => {},
    }
  }
  private describe(): Description {
    const capabilities: Description["capabilities"] = {}
    const status = (allowed: boolean, supported: boolean) => ({
      state: !supported
        ? ("unsupported" as const)
        : allowed
          ? ("ready" as const)
          : ("needsConsent" as const),
    })
    const has = (p: Permission) => this.permissions.has(p)
    capabilities["ui.observe"] = status(has("ui.observe"), this.info.layout)
    capabilities.control = status(
      has("control") && has("ui.observe"),
      this.info.touch && this.info.layout,
    )
    capabilities["input.touch"] = { ...capabilities.control, actions: ["tap", "activate", "swipe"] }
    if (this.info.keys)
      capabilities["input.key"] = {
        ...capabilities.control,
        version: "1",
        actions: ["input.home", "input.back", "input.recents", "input.power"],
      }
    capabilities["input.text"] = status(
      has("input.text") && has("control") && has("ui.observe"),
      this.info.text && this.info.layout,
    )
    capabilities["input.text"].constraints = {
      maxLength: 512,
      characterSet: "letters, numbers, spaces and .,_@+-",
    }
    capabilities["input.touch"].constraints = { minSpeed: 200, maxSpeed: 40000, maxAgeMs: 5000 }
    capabilities["display.snapshot"] =
      this.info.screenshot && this.info.layout
        ? status(has("display.snapshot"), true)
        : { state: "unsupported", reason: "HARMONY_SNAPSHOT_UNAVAILABLE" }
    capabilities["display.stream"] = this.media.available
      ? status(has("display.stream"), true)
      : { state: "unavailable", reason: "HARMONY_VIDEO_NOT_PREPARED" }
    return {
      ...this.binding,
      targetId: this.link.targetId,
      ...(this.actions.epoch ? { controlEpoch: this.actions.epoch } : {}),
      surfaces: [{ surfaceId: "main", geometryVersion: this.geometry }],
      capabilities,
    }
  }
  private renew() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.expire(), leaseMs)
    return { leaseMs }
  }
  private expire() {
    void this.dispose().catch(() => process.emitWarning("Harmony session cleanup incomplete"))
  }
  private revoke() {
    this.image.clear()
    if (this.revoking) return this.revoking
    this.observation++
    this.revoking = Promise.allSettled([this.actions.release(), this.media.close()])
      .then((results) => {
        if (results.some((result) => result.status === "rejected"))
          throw new Error("CLEANUP_UNCONFIRMED")
      })
      .finally(() => {
        this.revoking = undefined
      })
    return this.revoking
  }
  private async handle(
    ws: WebSocket,
    req: Exclude<Request, { method: "hello" }>,
  ): Promise<WireResults[keyof WireResults]> {
    const p = req.params
    if (
      p.runtimeId !== this.binding.runtimeId ||
      ("sessionId" in p && p.sessionId !== this.binding.sessionId)
    )
      fault("SESSION_MISMATCH")
    if (req.method === "session.open" || req.method === "session.resume") {
      if (req.method === "session.open") {
        if (this.opened) fault("SESSION_BOUND")
        this.opened = true
        for (const permission of req.params.permissions) this.permissions.add(permission)
        const { capabilities } = this.describe()
        for (const required of req.params.required) {
          if (capabilities[required]?.state !== "ready")
            fault(
              required === "display.stream"
                ? "HARMONY_VIDEO_NOT_PREPARED"
                : "CAPABILITY_UNAVAILABLE",
            )
        }
      } else {
        if (!this.resumeToken || req.params.resumeToken !== this.resumeToken) fault("SESSION_LOST")
        this.resumeToken = undefined
        this.socket?.terminate()
        this.socket = undefined
        await this.revoke()
        if (this.closed || ws.readyState !== 1) fault("SESSION_CLOSED")
      }
      this.socket = ws
      this.resumeToken = randomUUID()
      return { ...this.describe(), ...this.renew(), resumeToken: this.resumeToken }
    }
    if (this.socket !== ws) fault("SESSION_LOST")
    switch (req.method) {
      case "session.describe":
        return this.describe()
      case "session.renew":
        return this.renew()
      case "session.close":
        this.closed = true
        await this.revoke()
        return ok
      case "events.subscribe": {
        this.eventTypes = new Set(req.params.types)
        const cursor = req.params.afterSeq ?? this.next
        if (cursor < this.next - this.history.length || cursor > this.next) fault("RESYNC_REQUIRED")
        for (const e of this.history) if (e.seq > cursor) this.sendEvent(e)
        return { snapshot: this.describe(), seq: this.next, window: 128 }
      }
      case "events.ack":
        return ok
      case "control.acquire":
        if (this.describe().capabilities.control?.state !== "ready") fault("CONTROL_DENIED")
        return this.actions.acquire()
      case "control.release":
        if (req.params.controlEpoch !== this.actions.epoch) fault("CONTROL_LOST")
        this.observation++
        await this.actions.release()
        return ok
      case "blob.open":
        return this.image.open(req.params.blobId, randomUUID(), performance.now())
      case "observe": {
        const image = req.params.include?.includes("image")
        if (
          req.params.surfaceId !== "main" ||
          this.describe().capabilities["ui.observe"]?.state !== "ready" ||
          (image && this.describe().capabilities["display.snapshot"]?.state !== "ready")
        )
          fault("CAPABILITY_UNAVAILABLE")
        const generation = ++this.observation
        this.actions.observation = undefined
        const livePointer = req.params.include?.length === 0 && this.media.streaming
        if (livePointer) this.actions.preparePointer()
        const previous = this.viewport
        if (
          livePointer &&
          previous &&
          performance.now() - previous.time < 3000 &&
          this.media.currentFrame(this.geometry)
        )
          return this.pointerView(previous.width, previous.height)
        const started = performance.now()
        const view = await observeLayout(this.link)
        if (this.closed || generation !== this.observation) fault("STALE_OBSERVATION")
        const { width, height } = view.layout
        if (previous && (previous.width !== width || previous.height !== height)) {
          this.geometry++
          this.publish({
            type: "surface.changed",
            data: { surfaceId: "main", geometryVersion: this.geometry },
          })
          await this.media.close()
        } else await this.media.confirmLayout(view.fingerprint, started)
        if (this.closed || generation !== this.observation) fault("STALE_OBSERVATION")
        this.viewport = { width, height, time: performance.now() }
        if (livePointer) return this.pointerView(width, height)
        const bytes = image ? await screenCapture(this.link) : undefined
        if (this.closed || generation !== this.observation) fault("STALE_OBSERVATION")
        const id = randomUUID()
        const still = bytes
          ? this.image.put(bytes, id, performance.now(), req.params.maxImageBytes)
          : undefined
        if (still) setTimeout(() => this.image.clear(id), 5000).unref()
        this.actions.observation = { view, time: started }
        const { nodes, ...rest } = view.layout
        return {
          ...rest,
          geometryVersion: this.geometry,
          ...(still ? { image: still } : {}),
          ...(req.params.include && !req.params.include.includes("nodes") ? {} : { nodes }),
        }
      }
      case "act":
        return this.actions.submit(
          req.params,
          this.describe().capabilities["input.text"]?.state === "ready",
        )
      case "wait":
        return this.actions.query(req.params.actionId, req.params.timeoutMs)
      case "cancel":
        return this.actions.query(req.params.actionId, "cancel")
      case "media.open":
        if (
          !this.permissions.has("display.stream") ||
          req.params.capability !== "display.stream" ||
          req.params.surfaceId !== "main"
        )
          throw new Error("CAPABILITY_UNAVAILABLE")
        return this.media.open(this.geometry, req.params.options)
      case "media.close":
        await this.media.close(req.params.streamId)
        return ok
      case "media.requestKeyframe":
        this.media.keyframe(req.params.streamId)
        return ok
      default:
        return fault("CAPABILITY_UNAVAILABLE")
    }
  }
  private pointerView(width: number, height: number) {
    const geometryVersion = this.geometry
    const frame = this.media.currentFrame(geometryVersion) ?? fault("STALE_OBSERVATION")
    const layout = { surfaceId: "main", width, height, observationId: randomUUID() }
    this.actions.observation = {
      view: { layout: { ...layout, nodes: [] } },
      time: performance.now(),
      live: () =>
        !this.closed &&
        geometryVersion === this.geometry &&
        this.media.currentFrame(geometryVersion)?.streamId === frame.streamId,
    }
    return { ...layout, geometryVersion, frame }
  }
  dispose() {
    this.cleanup ??= this.stop()
    return this.cleanup
  }
  private async stop() {
    this.closed = true
    this.signal?.removeEventListener("abort", this.revoked)
    clearTimeout(this.timer)
    this.socket = undefined
    try {
      await this.revoke()
    } finally {
      for (const client of this.server.clients) client.terminate()
      this.server.close()
      await this.link.close()
    }
  }
}
