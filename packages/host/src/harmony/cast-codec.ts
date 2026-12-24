import type { EncodedFrame } from "@reinkit/protocol"

const invalid = (): never => {
  throw new Error("INVALID_CAST_PACKET")
}

// hosScrcpy 1.0.18-beta Scrcpy.ReplyMessage carries a map<string, ParamValue>.
// Decode only data.val_bytes and len.val_int. Unknown fields are length checked.
function* fields(b: Buffer): Generator<[number, number | Buffer]> {
  let i = 0
  function integer() {
    let v = 0
    for (let shift = 0; shift < 70; shift += 7) {
      const n = b[i++] ?? invalid()
      v += (n & 127) * 2 ** shift
      if (!(n & 128)) return v
    }
    return invalid()
  }
  while (i < b.length) {
    const tag = integer()
    if (tag < 8 || tag > 0xffffffff) invalid()
    const type = tag & 7
    if (type === 0) yield [tag >>> 3, integer()]
    else {
      const size = type === 2 ? integer() : type === 1 ? 8 : type === 5 ? 4 : invalid()
      if (size > b.length - i) invalid()
      if (type === 2) yield [tag >>> 3, b.subarray(i, i + size)]
      i += size
    }
  }
}

function value(b: Buffer, id: number) {
  for (const [key, v] of fields(b)) if (key === id) return v
  return undefined
}

function video(message: Buffer) {
  let bytes: Buffer | undefined
  let length: number | undefined
  for (const [tag, entry] of fields(message)) {
    if (tag !== 3 || !Buffer.isBuffer(entry)) continue
    const name = value(entry, 1)
    const param = value(entry, 2)
    if (!Buffer.isBuffer(name) || !Buffer.isBuffer(param)) continue
    if (name.toString() === "data") {
      const raw = value(param, 5)
      if (Buffer.isBuffer(raw)) bytes = raw
    } else if (name.toString() === "len") {
      const n = value(param, 1)
      if (typeof n === "number") length = n
    }
  }
  if (length !== undefined && length !== (bytes?.length ?? 0)) invalid()
  return bytes
}

// HTTP/2 DATA frames can split or coalesce the 5-byte gRPC envelope and message.
async function* packets(stream: AsyncIterable<Buffer>) {
  const header = Buffer.alloc(5)
  let packet = header,
    offset = 0
  for await (const chunk of stream) {
    for (let i = 0; i < chunk.length; ) {
      const n = chunk.copy(packet, offset, i)
      offset += n
      i += n
      if (offset !== packet.length) continue
      offset = 0
      if (packet === header) {
        const size = header.readUInt32BE(1)
        if (header[0] !== 0 || size > 8 * 1024 * 1024) invalid()
        if (size) packet = Buffer.allocUnsafe(size)
      } else {
        const data = video(packet)
        if (data?.length) yield data
        packet = header
      }
    }
  }
  if (offset || packet !== header) invalid()
}

const marker = Buffer.of(0, 0, 1)
export async function* accessUnits(stream: AsyncIterable<Buffer>): AsyncGenerator<EncodedFrame> {
  let frameSeq = 0,
    sps: Buffer | undefined,
    pps: Buffer | undefined
  for await (const data of packets(stream)) {
    let keyframe = false,
      picture = false
    let pos = data.indexOf(marker)
    if (pos < 0 || pos > 1) invalid()
    const body: Buffer[] = []
    while (pos >= 0) {
      const start = pos + 3
      pos = data.indexOf(marker, start)
      const end = pos < 0 ? data.length : pos - Number(data[pos - 1] === 0)
      if (end <= start) invalid()
      const type = (data[start] ?? invalid()) & 31
      const unit = data.subarray(start, end)
      if (type === 7) sps = unit
      else if (type === 8) pps = unit
      else {
        if (type === 5) keyframe = true
        if (type === 1 || type === 5) picture = true
        body.push(marker, unit)
      }
    }
    if (!picture || (!frameSeq && !keyframe)) continue
    if (keyframe) body.unshift(marker, sps ?? invalid(), marker, pps ?? invalid())
    yield {
      data: Buffer.concat(body),
      frameSeq: ++frameSeq,
      keyframe,
      discontinuity: false,
      ptsUs: process.hrtime.bigint() / 1000n,
    }
  }
}

// Read the visible dimensions from the encoder's SPS, including macroblock cropping.
// Native display bounds are used only for input. The video may be scaled.
export function pictureSize(data: Uint8Array) {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const end = b.indexOf(marker, 4)
  if ((b[3] ?? 0) % 32 !== 7 || end < 8 || end > 65536) invalid()
  const rbsp: number[] = []
  for (let i = 4; i < end; i++) {
    if (b[i] === 3 && b[i - 1] === 0 && b[i - 2] === 0) continue
    rbsp.push(b[i] ?? 0)
  }
  let pos = 0
  function bits(n: number) {
    let value = 0
    for (let i = 0; i < n; i++) {
      const byte = rbsp[pos >> 3] ?? invalid()
      value = 2 * value + ((byte >> (7 - (pos++ & 7))) & 1)
    }
    return value
  }
  function ue() {
    let zeros = 0
    while (bits(1) === 0) if (++zeros > 30) invalid()
    return 2 ** zeros - 1 + bits(zeros)
  }
  const profile = bits(8)
  bits(16)
  ue()
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    if (ue() !== 1) invalid()
    ue()
    ue()
    bits(1)
    if (bits(1)) invalid()
  }
  ue()
  const order = ue()
  if (order === 0) ue()
  if (order === 1) {
    bits(1)
    ue()
    ue()
    const cycles = ue()
    if (cycles > 255) invalid()
    for (let i = 0; i < cycles; i++) ue()
  }
  ue()
  bits(1)
  let width = (1 + ue()) * 16
  let height = (1 + ue()) * 16
  const interlaced = bits(1) === 0
  if (interlaced) {
    bits(1)
    height *= 2
  }
  bits(1)
  if (bits(1)) {
    width -= (ue() + ue()) * 2
    height -= (ue() + ue()) * (interlaced ? 4 : 2)
  }
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) invalid()
  return { width, height }
}
