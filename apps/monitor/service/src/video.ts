import type { MediaSubscription } from "@reinkit/host"

export type VideoOptions = {
  quality: "low" | "medium" | "high" | "ultra"
  codec: "avc1" | "hvc1"
}

// CoreMedia takes one length-prefixed sample per access unit and separate parameter sets.
export function sample(bytes: Uint8Array, codec: VideoOptions["codec"], keyframe: boolean) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
  const marker = Buffer.from([0, 0, 1])
  const required = codec === "avc1" ? [7, 8] : [32, 33, 34]
  const sets = new Map<number, string>()
  const chunks: Buffer[] = []
  let cursor = data.indexOf(marker)
  if (cursor < 0 || cursor > 1 || data[0] !== 0) throw new Error("Invalid Annex B")
  while (cursor >= 0) {
    const start = cursor + marker.length
    cursor = data.indexOf(marker, start)
    const end = cursor < 0 ? data.length : cursor - Number(data[cursor - 1] === 0)
    const first = data[start]
    if (first === undefined || start >= end) throw new Error("Empty NAL")
    const type = codec === "avc1" ? first & 31 : (first >> 1) & 63
    if (required.includes(type)) {
      sets.set(type, data.toString("base64", start, end))
    } else {
      const size = Buffer.alloc(4)
      size.writeUInt32BE(end - start)
      chunks.push(size, data.subarray(start, end))
    }
  }
  if (!chunks.length || (keyframe && sets.size !== required.length))
    throw new Error("Missing video data")
  const parameters = keyframe ? required.map((type) => sets.get(type)) : undefined
  return { parameters, payload: Buffer.concat(chunks) }
}

export type Send = (header: Record<string, unknown>, payload?: Uint8Array) => Promise<void>

export async function renderVideo(track: MediaSubscription, send: Send) {
  if (track.format.kind !== "video") throw new Error("Expected video")
  const { codec } = track.format
  for await (const frame of track.frames) {
    const { parameters, payload } = sample(frame.data, codec, frame.keyframe)
    await send(
      {
        type: "frame",
        stream: track.streamId,
        pts: Number(frame.ptsUs),
        parameters,
        gap: frame.discontinuity,
      },
      payload,
    )
  }
}
