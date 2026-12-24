import { isDeepStrictEqual } from "node:util"
import {
  type EncodedFrame,
  FRAME_HEADER_BYTES,
  FrameReader,
  mediaHeader,
  paths,
  payloadLimits,
  type TrackFormat,
  type WireResults,
} from "@reinkit/protocol"
import { type ConnectionOptions, socket } from "./socket.js"

export type MediaSubscription = {
  streamId: string
  clockDomain: string
  format:
    | Exclude<TrackFormat, { kind: "audio" }>
    | (Omit<Extract<TrackFormat, { kind: "audio" }>, "audioSpecificConfig"> & {
        audioSpecificConfig: Uint8Array
      })
  frames: AsyncIterable<EncodedFrame>
  close(): Promise<void>
}

// Bound both memory and frame count. A permanently stalled reader loses only its own track.
export async function openTrack(
  options: ConnectionOptions,
  grant: WireResults["media.open"],
  release: () => Promise<void>,
  signal: AbortSignal,
  register: (end: () => void) => void,
  livePlayback = false,
): Promise<MediaSubscription> {
  signal.throwIfAborted()
  const { streamId, format, clockDomain } = grant
  const timeout = Math.min(grant.expiresInMs, options.timeoutMs ?? 10000)
  const ws = socket(
    options.port,
    paths.media,
    grant.token,
    payloadLimits[format.kind] + FRAME_HEADER_BYTES,
    timeout,
  )
  const reader = new FrameReader(format.kind)
  let ready = false
  let ended = false
  let error: Error | undefined
  let wake: (() => void) | undefined
  let queuedBytes = 0
  let unconsumed = 0
  const livePCM = livePlayback && format.kind === "audio" && format.codec === "pcm_s16le"
  const queue: EncodedFrame[] = []
  let closing: Promise<void> | undefined
  const stop = () => {
    closing ??= release()
    return closing
  }
  const end = (failure?: Error) => {
    if (ended) return
    ended = true
    error = failure
    queue.length = 0
    ws.terminate()
    wake?.()
    // A background close observes release failure even if the caller never iterates.
    // The original promise remains rejected for close() and the iterator.
    if (ready)
      void stop().catch((cause) => {
        error ??= cause
      })
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => end(new Error("Track timeout")), timeout)
    register(() => end())
    ws.on("error", () => end(new Error("Media connection failed")))
    ws.on("close", () => {
      clearTimeout(timer)
      if (!ready) reject(error ?? new Error("Track closed before format"))
      end()
    })
    ws.on("message", (bytes, binary) => {
      if (ended) return
      try {
        if (!ready) {
          if (binary || !Buffer.isBuffer(bytes) || bytes.length > 65536) throw new Error()
          const header = mediaHeader.parse(JSON.parse(bytes.toString()))
          if (!isDeepStrictEqual(header, { streamId, format, clockDomain })) throw new Error()
          ready = true
          clearTimeout(timer)
          resolve()
          return
        }
        if (!binary || !Buffer.isBuffer(bytes)) throw new Error()
        const frame = reader.read(bytes)
        if (!frame) return
        // Live playback can skip whole PCM packets after a slow render or a
        // network burst. Keep at most 160 ms and still retire abandoned readers.
        if (livePCM) {
          if (++unconsumed > 250) throw new Error()
          if (queue.length >= 8) {
            const removed = queue.shift()
            if (removed) queuedBytes -= removed.data.byteLength
            if (queue[0]) queue[0].discontinuity = true
          }
        }
        queuedBytes += frame.data.byteLength
        if (queue.length >= 64 || queuedBytes > 16 * 1024 * 1024) throw new Error()
        queue.push(frame)
        wake?.()
      } catch {
        end(new Error("Invalid or overloaded media stream"))
      }
    })
  })
  const close = () => {
    end()
    return stop()
  }
  async function* frames() {
    try {
      while (!ended) {
        const frame = queue.shift()
        if (frame) {
          unconsumed = 0
          queuedBytes -= frame.data.byteLength
          yield frame
        } else
          await new Promise<void>((resolve) => {
            wake = resolve
          })
      }
      if (error) throw error
    } finally {
      await close()
    }
  }
  return {
    streamId,
    clockDomain,
    format:
      format.kind === "audio"
        ? { ...format, audioSpecificConfig: Buffer.from(format.audioSpecificConfig, "base64") }
        : format,
    frames: frames(),
    close,
  }
}
