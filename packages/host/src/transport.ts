import {
  type Binding,
  decodeServerFrame,
  encodeRequest,
  type Failure,
  MAX_CONTROL_BYTES,
  type Method,
  paths,
  type Request,
  uiReads,
  type WireParams,
  type WireResults,
} from "@reinkit/protocol"
import WebSocket from "ws"
import { type ConnectionOptions, socket } from "./socket.js"
import { type MediaSubscription, openTrack } from "./track.js"

export class RemoteError extends Error {
  constructor(readonly detail: Failure["error"]) {
    super(detail.message)
  }
}

type Pending = {
  method: Method
  parts?: string[]
  params: WireParams[Method]
  resolve: (result: WireResults[Method]) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** One authenticated control connection. Calls are never retried implicitly. */
export class RuntimeClient {
  private readonly pending = new Map<string, Pending>()
  private readonly tracks = new Map<string, () => void>()
  private readonly lifetime = new AbortController()
  get signal() {
    return this.lifetime.signal
  }
  private nextId = 1
  private binding: Binding | undefined
  private negotiated: WireResults["hello"] | undefined
  private limit = MAX_CONTROL_BYTES
  private constructor(
    private readonly ws: WebSocket,
    private readonly options: ConnectionOptions,
  ) {
    ws.on("error", () => this.close())
    ws.on("close", () => this.close())
    ws.on("message", (bytes, binary) => {
      try {
        if (binary || !Buffer.isBuffer(bytes) || bytes.length > this.limit)
          throw new Error("Invalid control payload")
        const msg = decodeServerFrame(
          bytes.toString(),
          (id) => this.pending.get(id)?.method,
          (id) => this.pending.get(id)?.parts,
        )
        if (!msg) return
        if ("method" in msg) {
          const event = msg.params
          this.requireBinding(event)
          if (event.type === "media.ended") this.tracks.get(event.data.streamId)?.()
          this.options.onEvent?.(event)
          return
        }
        if (!msg.id) throw new Error("Unbound RPC failure")
        const pending = this.pending.get(msg.id)
        if (!pending) throw new Error("Unknown response")
        if ("error" in msg) pending.reject(new RemoteError(msg.error))
        else {
          if (pending.method !== "android.invoke")
            this.checkReply(
              pending.params,
              msg.result as WireResults[Exclude<Method, "android.invoke">],
            )
          pending.resolve(msg.result)
        }
        clearTimeout(pending.timer)
        this.pending.delete(msg.id)
      } catch (cause) {
        this.shutdown(cause instanceof Error ? cause : new Error("Protocol failure"))
      }
    })
  }

  static async connect(options: ConnectionOptions, hello: WireParams["hello"]) {
    const ws = socket(
      options.port,
      paths.control,
      options.token,
      MAX_CONTROL_BYTES,
      options.timeoutMs ?? 10000,
    )
    const client = new RuntimeClient(ws, { ...options })
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve)
        ws.once("close", () => reject(new Error("Connection failed")))
      })
      const negotiated = await client.request("hello", hello)
      if (
        negotiated.targetId !== hello.targetId ||
        !hello.versions.includes(negotiated.version) ||
        negotiated.mediaFormats.some((type) => !hello.mediaFormats.includes(type))
      )
        throw new Error("Invalid negotiation")
      client.negotiated = structuredClone(negotiated)
      client.limit = negotiated.maxMessageBytes
      return { client, negotiated }
    } catch (e) {
      client.close()
      throw e
    }
  }

  private requireBinding(value: Binding) {
    if (
      !this.binding ||
      value.runtimeId !== this.binding.runtimeId ||
      value.sessionId !== this.binding.sessionId
    )
      throw new Error("Session mismatch")
  }

  // Validate before resolving the promise: another event may arrive in the same WS read.
  private checkReply(
    params: WireParams[Method],
    result: WireResults[Exclude<Method, "android.invoke">],
  ) {
    if ("actionId" in params && (!("actionId" in result) || params.actionId !== result.actionId)) {
      throw new Error("Action mismatch")
    }
    if ("sessionId" in result) {
      if (
        !("runtimeId" in params) ||
        params.runtimeId !== result.runtimeId ||
        result.targetId !== this.negotiated?.targetId ||
        ("sessionId" in params && params.sessionId !== result.sessionId)
      ) {
        throw new Error("Session mismatch")
      }
      this.binding = { runtimeId: result.runtimeId, sessionId: result.sessionId }
    }
    if ("snapshot" in result) {
      this.requireBinding(result.snapshot)
      if (result.snapshot.targetId !== this.negotiated?.targetId)
        throw new Error("Snapshot target mismatch")
    }
    if ("surfaceId" in result && "surfaceId" in params && result.surfaceId !== params.surfaceId)
      throw new Error("Surface mismatch")
  }

  async request<M extends Method>(method: M, params: WireParams[M]): Promise<WireResults[M]> {
    if (this.ws.readyState !== WebSocket.OPEN || this.lifetime.signal.aborted)
      throw new Error("Disconnected")
    if (this.pending.size >= 128 || this.ws.bufferedAmount > MAX_CONTROL_BYTES)
      throw new Error("Control queue full")
    if (Array.from(this.pending.values()).some((entry) => entry.method === "session.close"))
      throw new Error("Session closing")
    if (method === "hello" && this.negotiated) throw new Error("Already negotiated")
    if ("runtimeId" in params && this.negotiated?.runtimeId !== params.runtimeId)
      throw new Error("Runtime mismatch")
    if (
      (method === "session.open" || method === "session.resume") &&
      (this.binding || this.pending.size)
    )
      throw new Error("Already opening or bound")
    if ("sessionId" in params && method !== "session.resume") this.requireBinding(params)
    const id = String(this.nextId++)
    const chunks =
      this.negotiated?.uiChunks &&
      (method === "observe" || ("operation" in params && uiReads.has(params.operation)))
    const text = encodeRequest({
      jsonrpc: "2.0",
      id,
      method,
      params: chunks ? { ...params, uiChunks: true } : params,
    } as Request)
    if (Buffer.byteLength(text) > this.limit) throw new RangeError("Request too large")
    const operationTimeout =
      "operation" in params
        ? params.operation === "app.install"
          ? 60000
          : ["app.clear", "app.uninstall"].includes(params.operation)
            ? 30000
            : typeof params.params.timeoutMs === "number"
              ? Math.min(120000, Math.max(0, params.params.timeoutMs))
              : 0
        : 0
    const timeout =
      ((method === "media.open" ? this.options.mediaOpenTimeoutMs : undefined) ??
        this.options.timeoutMs ??
        10000) + ("timeoutMs" in params ? params.timeoutMs : operationTimeout)
    const result = await new Promise<WireResults[M]>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id)
          reject(new Error("RPC timeout"))
          this.close()
        },
        Math.min(timeout, 2147483647),
      )
      this.pending.set(id, {
        method,
        params: structuredClone(params),
        ...(chunks ? { parts: [] } : {}),
        timer,
        resolve: (value) => resolve(value as WireResults[M]),
        reject,
      })
      this.ws.send(text, (error) => {
        if (error) this.close()
      })
    })
    if (method === "session.close") this.close()
    return result
  }

  async openMedia(
    input: WireParams["media.open"],
    options?: { livePlayback?: boolean },
  ): Promise<MediaSubscription> {
    const track = await this.request("media.open", input)
    const { streamId } = track
    if (this.tracks.has(streamId)) {
      this.close()
      throw new Error("Duplicate stream")
    }
    const stop = async () => {
      this.tracks.delete(streamId)
      if (!this.lifetime.signal.aborted)
        await this.request("media.close", {
          runtimeId: input.runtimeId,
          sessionId: input.sessionId,
          streamId,
        })
    }
    try {
      if (
        !this.negotiated?.mediaFormats.includes(
          (
            {
              avc1: "video/avc",
              hvc1: "video/hevc",
              "mp4a.40.2": "audio/mp4a-latm",
              opus: "audio/opus",
              pcm_s16le: "audio/raw",
            } as const
          )[track.format.codec],
        )
      )
        throw new Error("Unnegotiated track")
      if (input.options?.codec && input.options.codec !== track.format.codec)
        throw new Error("Unexpected codec")
      if (
        input.capability === "display.stream"
          ? track.format.kind !== "video" || input.surfaceId !== track.format.surfaceId
          : track.format.kind !== "audio"
      )
        throw new Error("Unexpected track")
      return await openTrack(
        this.options,
        track,
        stop,
        this.lifetime.signal,
        (abort) => this.tracks.set(streamId, abort),
        input.capability === "audio.playback" && options?.livePlayback === true,
      )
    } catch (e) {
      await stop()
      throw e
    }
  }

  async readBlob(input: WireParams["blob.open"], maxBytes = 16 * 1024 * 1024) {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      input.blobId === "." ||
      input.blobId === ".."
    )
      throw new RangeError("Invalid blob request")
    const grant = await this.request("blob.open", input)
    if (grant.blobId !== input.blobId || grant.length > maxBytes)
      throw new Error("Invalid blob grant")
    if (grant.transport === "ws") {
      const timeout = Math.min(grant.expiresInMs, this.options.timeoutMs ?? 10000)
      const deadline = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeout)])
      deadline.throwIfAborted()
      if (grant.mimeType !== "image/png" || !grant.length || grant.length > 8 * 1024 * 1024)
        throw new Error("Invalid snapshot grant")
      const ws = socket(
        this.options.port,
        paths.blobs + encodeURIComponent(grant.blobId),
        grant.token,
        grant.length,
        timeout,
      )
      const stop = () => ws.terminate()
      try {
        return await new Promise<Uint8Array>((resolve, reject) => {
          ws.on("error", reject)
          ws.once("close", () => reject(new Error("Snapshot transfer interrupted")))
          ws.once("message", (data, binary) => {
            if (binary && Buffer.isBuffer(data) && data.length === grant.length) resolve(data)
            else reject(new Error("Invalid snapshot payload"))
          })
          deadline.addEventListener("abort", stop, { once: true })
        })
      } finally {
        deadline.removeEventListener("abort", stop)
        ws.terminate()
      }
    }
    const url = `http://127.0.0.1:${this.options.port}${paths.blobs}${encodeURIComponent(grant.blobId)}`
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${grant.token}`, "Accept-Encoding": "identity" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([
        this.lifetime.signal,
        AbortSignal.timeout(Math.min(grant.expiresInMs, this.options.timeoutMs ?? 10000)),
      ]),
    })
    if (
      response.status !== 200 ||
      !response.body ||
      response.headers.get("content-type") !== grant.mimeType ||
      response.headers.get("content-length") !== String(grant.length) ||
      response.headers.has("content-encoding")
    ) {
      await response.body?.cancel()
      throw new Error("Invalid blob response")
    }
    const data = new Uint8Array(await response.arrayBuffer())
    if (data.length !== grant.length) throw new Error("Blob length mismatch")
    return data
  }

  close() {
    this.shutdown(new Error("Disconnected"))
  }

  private shutdown(reason: Error) {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    for (const end of this.tracks.values()) end()
    this.tracks.clear()
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(reason)
    }
    this.pending.clear()
    this.ws.terminate()
  }
}
