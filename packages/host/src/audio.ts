import { open, unlink } from "node:fs/promises"
import type { EncodedFrame } from "@reinkit/protocol"
import type { MediaSubscription } from "./track.js"

type Track = Pick<MediaSubscription, "clockDomain" | "format">
type AudioFormat = Extract<Track["format"], { kind: "audio" }>

function audio(track: Track): AudioFormat {
  const f = track.format
  if (
    f.kind !== "audio" ||
    ![1, 2].includes(f.channels) ||
    ![16000, 24000, 44100, 48000].includes(f.sampleRate)
  )
    throw new Error("Unsupported audio format")
  return f
}

/** Positive when this packet begins after the reference video frame or audio packet. */
export function audioOffsetUs(
  source: Track,
  packet: EncodedFrame,
  reference: Track,
  anchor: EncodedFrame,
): bigint {
  audio(source)
  if (!source.clockDomain || source.clockDomain !== reference.clockDomain)
    throw new Error("Incompatible clock domains")
  return packet.ptsUs - anchor.ptsUs
}

/** Align and mix two overlapping PCM packets from the same runtime with headroom. */
export function mixAudio(
  a: Track,
  left: EncodedFrame,
  b: Track,
  right: EncodedFrame,
): EncodedFrame {
  const f = audio(a)
  const g = audio(b)
  if (
    f.codec !== "pcm_s16le" ||
    g.codec !== f.codec ||
    f.channels !== g.channels ||
    f.sampleRate !== g.sampleRate
  )
    throw new Error("Incompatible mixer input")
  const delta = audioOffsetUs(b, right, a, left)
  const stride = 2 * f.channels
  const lag =
    Number(((delta < 0n ? -delta : delta) * BigInt(f.sampleRate) + 500000n) / 1000000n) * stride
  const early = delta < 0n ? right : left
  const late = delta < 0n ? left : right
  if (
    early.data.length % stride ||
    late.data.length % stride ||
    lag >= early.data.length ||
    !late.data.length ||
    early.data.length > 65536 ||
    late.data.length > 65536
  )
    throw new Error("Expected overlapping PCM frames")
  const data = Buffer.alloc(Math.max(early.data.length, lag + late.data.length))
  for (const [input, offset] of [
    [early.data, 0],
    [late.data, lag],
  ] as const) {
    const samples = Buffer.from(input.buffer, input.byteOffset, input.length)
    for (let i = 0; i < samples.length; i += 2)
      data.writeInt16LE(
        data.readInt16LE(i + offset) + Math.trunc(samples.readInt16LE(i) / 2),
        i + offset,
      )
  }
  return {
    frameSeq: left.frameSeq,
    ptsUs: early.ptsUs,
    discontinuity: left.discontinuity || right.discontinuity,
    keyframe: false,
    data,
  }
}

function wave(f: AudioFormat, size: number) {
  const h = Buffer.alloc(44)
  h.write("RIFF")
  h.writeUInt32LE(size + 36, 4)
  h.write("WAVEfmt ", 8)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(f.channels, 22)
  h.writeUInt32LE(f.sampleRate, 24)
  h.writeUInt32LE(f.sampleRate * f.channels * 2, 28)
  h.writeUInt16LE(f.channels * 2, 32)
  h.writeUInt16LE(16, 34)
  h.write("data", 36)
  h.writeUInt32LE(size, 40)
  return h
}

function adts(f: AudioFormat, bytes: number) {
  const rate = [48000, 44100, 32000, 24000, 22050, 16000].indexOf(f.sampleRate) + 3
  const length = bytes + 7
  const expected = (2 << 11) | (rate << 7) | (f.channels << 3)
  if (
    length > 8191 ||
    f.audioSpecificConfig.length !== 2 ||
    Buffer.from(f.audioSpecificConfig).readUInt16BE() !== expected
  )
    throw new Error("Invalid AAC LC access unit")
  return Buffer.from([
    0xff,
    0xf1,
    0x40 | (rate << 2),
    (f.channels << 6) | (length >> 11),
    length >> 3,
    (length << 5) | 31,
    0xfc,
  ])
}

/** Explicit host-only export. Supply a finite iterable. The caller owns subscription closure. */
export async function recordAudio(
  track: Track,
  frames: AsyncIterable<EncodedFrame> | Iterable<EncodedFrame>,
  path: string,
) {
  const f = audio(track)
  if (f.codec !== "pcm_s16le" && f.codec !== "mp4a.40.2")
    throw new Error("Use PCM or AAC for recording")
  const pcm = f.codec === "pcm_s16le"
  const file = await open(path, "wx", 0o600)
  let offset = pcm ? 44 : 0
  let complete = false
  let count = 0
  let last: EncodedFrame | undefined
  async function write(bytes: Uint8Array, position: number) {
    let written = 0
    while (written < bytes.length) {
      const part = await file.write(bytes, written, bytes.length - written, position + written)
      if (!part.bytesWritten) throw new Error("Short audio write")
      written += part.bytesWritten
    }
  }
  try {
    for await (const frame of frames) {
      if (
        !frame.data.length ||
        frame.data.length > 65536 ||
        frame.keyframe ||
        frame.discontinuity ||
        (last && (frame.frameSeq !== last.frameSeq + 1 || frame.ptsUs <= last.ptsUs))
      )
        throw new Error("Audio recording interrupted")
      if (pcm) {
        if (frame.data.length % (f.channels * 2) || offset + frame.data.length > 0xffffffff)
          throw new Error("Invalid or oversized WAV")
      } else {
        await write(adts(f, frame.data.length), offset)
        offset += 7
      }
      await write(frame.data, offset)
      offset += frame.data.length
      last = frame
      count++
    }
    if (!count) throw new Error("Empty audio")
    if (pcm) await write(wave(f, offset - 44), 0)
    complete = true
    return { frames: count, bytes: offset, container: pcm ? "wav" : "adts" }
  } finally {
    await file.close()
    if (!complete) await unlink(path)
  }
}
