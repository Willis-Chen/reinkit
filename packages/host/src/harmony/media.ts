import { randomUUID } from "node:crypto"
import { type EncodedFrame, encodeFrame, payloadLimits, type WireResults } from "@reinkit/protocol"
import type { WebSocket } from "ws"
import type { HdcLink } from "../hdc/transport.js"

export interface HarmonyStream {
  width: number
  height: number
  frames: AsyncIterable<EncodedFrame>
  requestKeyframe(): void
  confirmIdle?(): Promise<boolean>
  close(): Promise<void>
}

export type Capture = (
  target: Readonly<Pick<HdcLink, "source" | "key" | "targetId">>,
  options: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
) => Promise<HarmonyStream>
type Track = {
  id: string
  controller: AbortController
  source?: HarmonyStream
  ticket?: string
  timer?: ReturnType<typeof setTimeout>
  socket?: WebSocket
  frame?: {
    frameSeq: number
    time: number
    geometryVersion: number
    layout?: string
    confirmed?: number
  }
  pending: Promise<HarmonyStream>
}

export class HarmonyMedia {
  private closing: Promise<void> | undefined
  private track: Track | undefined
  constructor(
    private readonly link: HdcLink,
    private readonly capture: Capture | undefined,
    private readonly ended: (id: string, reason: string) => void,
  ) {}
  get available() {
    return !!this.capture
  }
  // A still desktop can stop producing frames entirely. Only revalidate the
  // same picture if a recent layout agrees and the live encoder responds.
  async confirmLayout(fingerprint: string, started: number) {
    const track = this.track
    const frame = track?.frame
    if (!frame || !track?.source?.confirmIdle || frame.time > started) return
    const age = performance.now() - frame.time
    if (!frame.layout && age <= 5000) frame.layout = fingerprint
    if (frame.layout !== fingerprint) {
      delete frame.confirmed
      return
    }
    if (age >= 3000 && (await track.source.confirmIdle()) && track.frame === frame)
      frame.confirmed = started
  }
  currentFrame(geometryVersion: number) {
    const track = this.track
    const frame = track?.frame
    if (
      !track ||
      track.socket?.readyState !== 1 ||
      !frame ||
      frame.geometryVersion !== geometryVersion ||
      performance.now() - (frame.confirmed ?? frame.time) > 5000
    )
      return
    return { streamId: track.id, frameSeq: frame.frameSeq }
  }
  get streaming() {
    return !!this.track?.socket
  }
  async open(
    geometryVersion: number,
    options: Record<string, unknown> = {},
  ): Promise<WireResults["media.open"]> {
    if (!this.capture) throw new Error("HARMONY_VIDEO_NOT_PREPARED")
    if (this.track || this.closing) throw new Error("MEDIA_BUSY")
    if (options.codec && options.codec !== "avc1") throw new Error("FORMAT_UNAVAILABLE")
    const controller = new AbortController()
    const { key, targetId, source } = this.link
    const t: Track = {
      id: randomUUID(),
      controller,
      pending: this.capture({ key, targetId, source }, options, controller.signal),
    }
    this.track = t
    try {
      t.source = await t.pending
      controller.signal.throwIfAborted()
      const { width, height } = t.source
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
        throw new Error("FORMAT_UNAVAILABLE")
      t.ticket = randomUUID()
      t.timer = setTimeout(() => this.finish(t, "timeout"), 5000)
      return {
        streamId: t.id,
        token: t.ticket,
        expiresInMs: 5000,
        clockDomain: "host.monotonic",
        format: {
          kind: "video",
          codec: "avc1",
          bitstream: "annexb",
          surfaceId: "main",
          width,
          height,
          geometryVersion,
        },
      }
    } catch (e) {
      await this.close(t.id)
      throw e
    }
  }
  authorize(header?: string) {
    const t = this.track
    if (!t?.ticket || header !== `Bearer ${t.ticket}`) return false
    delete t.ticket
    return true
  }
  attach(socket: WebSocket, geometryVersion: number) {
    const t = this.track
    if (!t?.source || t.socket || t.ticket) {
      socket.terminate()
      return
    }
    clearTimeout(t.timer)
    t.socket = socket
    socket.on("message", () => socket.terminate())
    socket.on("close", () => this.finish(t, "closed"))
    const { width, height, frames } = t.source
    socket.send(
      JSON.stringify({
        streamId: t.id,
        clockDomain: "host.monotonic",
        format: {
          kind: "video",
          codec: "avc1",
          bitstream: "annexb",
          surfaceId: "main",
          width,
          height,
          geometryVersion,
        },
      }),
    )
    const pump = async () => {
      for await (const frame of frames) {
        if (t !== this.track || socket.readyState !== 1) return
        if (socket.bufferedAmount > payloadLimits.video) throw new Error("MEDIA_OVERFLOW")
        socket.send(encodeFrame("video", frame))
        t.frame = { frameSeq: frame.frameSeq, geometryVersion, time: performance.now() }
      }
    }
    void pump().then(
      () => this.finish(t, "ended"),
      () => this.finish(t, "unavailable"),
    )
  }
  keyframe(id: string) {
    if (!this.track?.source || this.track.id !== id) throw new Error("MEDIA_CLOSED")
    this.track.source.requestKeyframe()
  }
  private finish(t: Track, reason: string) {
    if (t !== this.track) return
    this.ended(t.id, reason)
    void this.close(t.id).catch(() => process.emitWarning("Harmony media cleanup incomplete"))
  }
  async close(id?: string) {
    if (this.closing) return this.closing
    const t = this.track
    if (!t || (id && t.id !== id)) return
    this.track = undefined
    clearTimeout(t.timer)
    t.controller.abort()
    t.socket?.terminate()
    this.closing = t.pending
      .then(
        (source) => source.close(),
        () => {},
      )
      .finally(() => {
        this.closing = undefined
      })
    await this.closing
  }
}
