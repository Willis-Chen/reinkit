import { execFile, spawn } from "node:child_process"
import { Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { EncodedFrame, TrackFormat } from "@reinkit/protocol"
import { ffmpegExecutable } from "./ffmpeg.js"

export type FrameRegion = { x: number; y: number; width: number; height: number }
type VideoFormat = Extract<TrackFormat, { kind: "video" }>
type Options = {
  /** Host-controlled executable, never supplied by the device or an agent. */
  ffmpeg?: string
  signal?: AbortSignal
}

let decoder: Promise<boolean> | undefined
let decoderPath: string | undefined
export function hasVideoDecoder() {
  const path = ffmpegExecutable()
  if (path !== decoderPath) decoder = undefined
  decoderPath = path
  decoder ??= new Promise<boolean>((resolve) => {
    execFile(path, ["-version"], { timeout: 2000 }, (error) => resolve(!error))
  })
  return decoder
}

async function convert(
  input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  args: string[],
  output: Writable,
  options: Options,
) {
  options.signal?.throwIfAborted()
  const proc = spawn(
    options.ffmpeg ?? ffmpegExecutable(),
    ["-nostdin", "-loglevel", "error", "-xerror", ...args, "pipe:1"],
    { stdio: ["pipe", "pipe", "ignore"] },
  )
  const closed = new Promise<void>((resolve, reject) => {
    proc.once("error", reject)
    proc.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error("Video conversion failed")),
    )
  })
  const stop = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
  try {
    await Promise.all([
      closed,
      pipeline(input, proc.stdin, { signal }),
      pipeline(proc.stdout, output, { signal }),
    ])
  } finally {
    stop.abort()
    if (proc.exitCode === null) proc.kill("SIGKILL")
  }
}

function checkFrame(frame: EncodedFrame, previous?: EncodedFrame) {
  if (
    !frame.data.length ||
    frame.data.length > 8 * 1024 * 1024 ||
    frame.ptsUs < 0n ||
    !Number.isSafeInteger(frame.frameSeq) ||
    frame.frameSeq < 1
  )
    throw new Error("Invalid video frame")
  if (previous && (frame.ptsUs <= previous.ptsUs || frame.frameSeq <= previous.frameSeq))
    throw new Error("Invalid video order")
  if (
    !frame.keyframe &&
    (!previous || frame.discontinuity || frame.frameSeq !== previous.frameSeq + 1)
  )
    throw new Error("Missing keyframe")
}

/** Decode the last frame in a contiguous, bounded group starting at an IDR. */
export async function decodeVideoFrame(
  format: VideoFormat,
  frames: readonly EncodedFrame[],
  options: Options & { maxPixels?: number; crop?: FrameRegion } = {},
) {
  const last = frames.at(-1)
  if (!last || frames.length > 256) throw new RangeError("Invalid video group")
  let total = 0
  for (const [i, f] of frames.entries()) {
    checkFrame(f, frames[i - 1])
    total += f.data.length
    if (total > 32 * 1024 * 1024) throw new RangeError("Video group too large")
  }
  let { width, height } = format
  const filters = [`select=eq(n\\,${frames.length - 1})`]
  if (options.crop) {
    const { x, y, width: w, height: h } = options.crop
    if (
      ![x, y, w, h].every(Number.isSafeInteger) ||
      x < 0 ||
      y < 0 ||
      w < 1 ||
      h < 1 ||
      x + w > width ||
      y + h > height
    )
      throw new RangeError("Invalid crop")
    filters.push(`crop=w=${w}:h=${h}:x=${x}:y=${y}:exact=1`)
    width = w
    height = h
  }
  if (options.maxPixels !== undefined) {
    if (!Number.isSafeInteger(options.maxPixels) || options.maxPixels < 1)
      throw new RangeError("Invalid pixel limit")
    if (width * height > options.maxPixels) {
      const scale = Math.sqrt(options.maxPixels / (width * height))
      width = Math.max(1, Math.floor(width * scale))
      height = Math.max(1, Math.floor(height * scale))
      filters.push(`scale=${width}:${height}`)
    }
  }
  const chunks: Buffer[] = []
  let bytes = 0
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      bytes += chunk.length
      if (bytes > 64 * 1024 * 1024) return done(new RangeError("Decoded frame too large"))
      chunks.push(chunk)
      done()
    },
  })
  await convert(
    frames.map((f) => f.data),
    [
      "-f",
      format.codec === "avc1" ? "h264" : "hevc",
      "-i",
      "pipe:0",
      "-vf",
      filters.join(","),
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
    ],
    sink,
    options,
  )
  const data = Buffer.concat(chunks)
  if (
    bytes < 24 ||
    data.readUInt32BE(0) !== 0x89504e47 ||
    data.readUInt32BE(16) !== width ||
    data.readUInt32BE(20) !== height
  )
    throw new Error("Decoded frame does not match the video format")
  return {
    mimeType: "image/png" as const,
    frameSeq: last.frameSeq,
    ptsUs: last.ptsUs,
    data,
  }
}

// Annex B carries no per-picture timestamp. Wrap the access units in MPEG-TS on
// the pipe to retain variable source timing, independent of Host queueing lag.
function table(pid: number, section: number[]) {
  const packet = Buffer.alloc(188, 0xff)
  packet.set([0x47, 0x40 | (pid >> 8), pid & 255, 0x10, 0, ...section])
  let crc = 0xffffffff
  for (const value of section) {
    crc ^= value << 24
    for (let i = 0; i < 8; i++) crc = (crc << 1) ^ (crc & 0x80000000 ? 0x04c11db7 : 0)
  }
  packet.writeUInt32BE(crc >>> 0, 5 + section.length)
  return packet
}

async function* timed(
  format: VideoFormat,
  frames: AsyncIterable<EncodedFrame> | Iterable<EncodedFrame>,
) {
  // Program 1, PMT PID 0x100, video PID 0x101, 90 kHz PTS (no reordered pictures).
  yield table(0, [0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe1, 0])
  yield table(0x100, [
    2,
    0xb0,
    18,
    0,
    1,
    0xc1,
    0,
    0,
    0xe1,
    1,
    0xf0,
    0,
    format.codec === "hvc1" ? 0x24 : 0x1b,
    0xe1,
    1,
    0xf0,
    0,
  ])
  let origin: bigint | undefined
  let previous: EncodedFrame | undefined
  let counter = 0
  let tick = -1
  for await (const f of frames) {
    checkFrame(f, previous)
    previous = f
    origin ??= f.ptsUs
    tick = Math.max(tick + 1, Number(((f.ptsUs - origin) * 9n) / 100n))
    const pts = tick % 0x200000000
    const pes = Buffer.concat([
      Buffer.from([
        0,
        0,
        1,
        0xe0,
        0,
        0,
        0x80,
        0x80,
        5,
        0x21 | (Math.floor(pts / 2 ** 30) << 1),
        pts >>> 22,
        ((pts >>> 14) & 254) | 1,
        pts >>> 7,
        ((pts << 1) & 254) | 1,
      ]),
      f.data,
    ])
    const packets = Buffer.alloc(Math.ceil((pes.length + 8) / 184) * 188, 0xff)
    let cursor = 0
    for (let i = 0; i < packets.length; i += 188) {
      const first = i === 0
      const length = Math.min(first ? 176 : 184, pes.length - cursor)
      const gap = 184 - length
      packets.set([0x47, first ? 0x41 : 1, 1, (gap ? 0x30 : 0x10) | (counter++ & 15)], i)
      if (gap) packets[i + 4] = gap - 1
      if (gap >= 2) packets[i + 5] = first ? (f.keyframe ? 0x50 : 0x10) : 0
      if (first) {
        packets.writeUInt32BE(Math.floor(pts / 2), i + 6)
        packets.set([((pts & 1) << 7) | 0x7e, 0], i + 10)
      }
      packets.set(pes.subarray(cursor, cursor + length), i + 4 + gap)
      cursor += length
    }
    yield packets
  }
  if (!previous) throw new Error("Empty recording")
}

/** Remux one track as fragmented MP4. End the iterable to flush the final fragment. */
export async function recordVideo(
  format: VideoFormat,
  frames: AsyncIterable<EncodedFrame> | Iterable<EncodedFrame>,
  sink: Writable,
  options: Options = {},
) {
  await convert(
    timed(format, frames),
    [
      "-f",
      "mpegts",
      "-i",
      "pipe:0",
      "-map",
      "0:v:0",
      "-c:v",
      "copy",
      "-movflags",
      "+frag_keyframe+empty_moov",
      "-f",
      "mp4",
    ],
    sink,
    options,
  )
}
