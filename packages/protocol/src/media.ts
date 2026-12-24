import { z } from "zod"

const size = z.int().positive()
const format = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("video"),
    codec: z.enum(["avc1", "hvc1"]),
    bitstream: z.literal("annexb"),
    width: size,
    height: size,
    surfaceId: z.string().min(1),
    geometryVersion: z.int().nonnegative(),
  }),
  z
    .strictObject({
      kind: z.literal("audio"),
      codec: z.enum(["mp4a.40.2", "pcm_s16le", "opus"]),
      sampleRate: size,
      channels: size,
      audioSpecificConfig: z.base64().max(1024),
    })
    .refine((value) => value.codec !== "mp4a.40.2" || value.audioSpecificConfig.length >= 4),
])
export const mediaHeader = z.strictObject({
  streamId: z.string().min(1),
  clockDomain: z.string().min(1),
  format,
})
export type MediaHeader = z.infer<typeof mediaHeader>
export type TrackFormat = MediaHeader["format"]
export type TrackKind = TrackFormat["kind"]
export type EncodedFrame = {
  frameSeq: number
  ptsUs: bigint
  keyframe: boolean
  discontinuity: boolean
  data: Uint8Array
}
export const FRAME_HEADER_BYTES = 14
export const payloadLimits = { video: 8 * 1024 * 1024, audio: 64 * 1024 } as const

function checkFrame(kind: TrackKind, f: EncodedFrame) {
  if (
    !Object.hasOwn(payloadLimits, kind) ||
    !Number.isInteger(f.frameSeq) ||
    f.frameSeq < 1 ||
    f.frameSeq > 0xffffffff ||
    typeof f.ptsUs !== "bigint" ||
    f.ptsUs < 0n ||
    f.ptsUs > 0xffffffffffffffffn ||
    (kind === "audio" && f.keyframe) ||
    !f.data.length ||
    f.data.length > payloadLimits[kind]
  )
    throw new RangeError("Invalid media frame")
}
export function encodeFrame(kind: TrackKind, f: EncodedFrame): Uint8Array {
  checkFrame(kind, f)
  const bytes = new Uint8Array(FRAME_HEADER_BYTES + f.data.length)
  const header = new DataView(bytes.buffer)
  bytes[0] = 1
  bytes[1] = (f.keyframe ? 1 : 0) | (f.discontinuity ? 2 : 0)
  header.setUint32(2, f.frameSeq)
  header.setBigUint64(6, f.ptsUs)
  bytes.set(f.data, FRAME_HEADER_BYTES)
  return bytes
}
export function decodeFrame(kind: TrackKind, bytes: Uint8Array): EncodedFrame {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length <= FRAME_HEADER_BYTES || bytes[0] !== 1 || header.getUint8(1) > 3)
    throw new RangeError("Invalid media header")
  const flags = header.getUint8(1)
  const frame = {
    frameSeq: header.getUint32(2),
    ptsUs: header.getBigUint64(6),
    keyframe: !!(flags & 1),
    discontinuity: !!(flags & 2),
    data: bytes.subarray(FRAME_HEADER_BYTES),
  }
  checkFrame(kind, frame)
  return frame
}

// Reject stale frames and suppress dependent pictures until a recovery point.
export class FrameReader {
  private last = 0
  private recovering: boolean
  constructor(private readonly kind: TrackKind) {
    this.recovering = kind === "video"
  }
  read(bytes: Uint8Array): EncodedFrame | undefined {
    const f = decodeFrame(this.kind, bytes)
    if (f.frameSeq <= this.last) throw new RangeError("Out of order media frame")
    const gap = this.last + 1 !== f.frameSeq || f.discontinuity
    if (gap && this.kind === "video") this.recovering = true
    const first = this.last === 0
    this.last = f.frameSeq
    if (this.recovering && !f.keyframe) return undefined
    f.discontinuity = gap || (this.recovering && !first)
    this.recovering = false
    return f
  }
}
