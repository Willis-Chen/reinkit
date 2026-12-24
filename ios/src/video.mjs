import { randomUUID } from "node:crypto"
import { encodeFrame, mediaHeader, payloadLimits } from "@reinkit/protocol"

const presets = {
  low: [15, 1000000],
  medium: [30, 4000000],
  high: [30, 8000000],
  ultra: [60, 16000000],
}

// One encoder per device. A reservation belongs to its control session until
// consumed once by a media socket, expired, or explicitly released.
export class Video {
  constructor(device, geometry, onResize) {
    this.device = device
    this.geometry = geometry
    this.onResize = onResize
  }

  async open(owner, { codec = "avc1", quality = "medium" } = {}) {
    if (this.active) throw new Error("MEDIA_BUSY")
    if (
      typeof quality !== "string" ||
      !Object.hasOwn(presets, quality) ||
      !owner.codecs.includes(codec)
    )
      throw new Error("FORMAT_UNAVAILABLE")
    const [fps, bitrate] = presets[quality]
    const job = {
      owner,
      token: randomUUID(),
      seq: 0,
    }
    this.active = job
    job.start = Promise.resolve().then(() =>
      this.device.openVideo(
        { codec, fps, bitrate },
        (frame) => this.receive(job, frame),
        (reason) => {
          if (this.active !== job || job.closing || !job.header) return
          if (reason === "geometry_changed") this.onResize()
          this.end(job, reason)
        },
      ),
    )
    try {
      const { width, height, attached } = await job.start
      if (job.closing) throw new Error("FORMAT_UNAVAILABLE")
      job.attached = attached
      job.header = mediaHeader.parse({
        streamId: randomUUID(),
        clockDomain: "ios.monotonic",
        format: {
          kind: "video",
          codec,
          bitstream: "annexb",
          width,
          height,
          surfaceId: "main",
          geometryVersion: this.geometry(),
        },
      })
      const expiresInMs = 5000
      job.timer = setTimeout(() => this.end(job, "expired"), expiresInMs)
      return { ...job.header, token: job.token, expiresInMs }
    } catch (error) {
      await this.close(owner)
      throw error
    }
  }

  frame(owner) {
    const job = this.active
    if (job?.owner === owner && job.socket && !job.closing && job.seq)
      return { streamId: job.header.streamId, frameSeq: job.seq }
  }

  accepts(authorization) {
    const job = this.active
    return Boolean(
      job?.header && !job.closing && !job.socket && authorization === `Bearer ${job.token}`,
    )
  }

  attach(socket, authorization) {
    const job = this.active
    if (!this.accepts(authorization)) return socket.terminate()
    clearTimeout(job.timer)
    job.socket = socket
    socket.once("close", () => this.end(job, "disconnected"))
    socket.on("message", () => socket.terminate())
    socket.send(JSON.stringify(job.header))
    job.attached?.()
  }

  receive(job, frame) {
    if (this.active !== job || !job.socket || job.closing || (!job.seq && !frame.keyframe)) return
    if (job.socket.bufferedAmount > 2 * payloadLimits.video) return this.end(job, "slow_reader")
    try {
      job.socket.send(
        encodeFrame("video", {
          ...frame,
          frameSeq: ++job.seq,
          discontinuity: frame.discontinuity ?? false,
        }),
      )
    } catch {
      this.end(job, "invalid_data")
    }
  }

  end(job, reason) {
    if (job !== this.active || job.closing) return
    const done = this.close(job.owner)
    job.owner.notify("media.ended", { streamId: job.header.streamId, reason })
    void done.catch(() => job.owner.disconnect())
  }

  async close(owner, streamId) {
    const job = this.active
    if (!job || job.owner !== owner || (streamId && streamId !== job.header?.streamId)) return
    if (!job.closing) {
      clearTimeout(job.timer)
      job.closing = job.start
        .then(
          (source) => source.close(),
          () => undefined, // open() reports failed starts.
        )
        .finally(() => {
          job.socket?.terminate()
          this.active = undefined
        })
    }
    await job.closing
  }

  async shutdown() {
    if (this.active) await this.close(this.active.owner)
  }
}
