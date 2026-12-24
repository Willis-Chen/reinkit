import { createConnection, isIPv6, type Socket } from "node:net"

export const localHdc = "hdc://127.0.0.1:8710"
export function parseHdcSource(source: string) {
  const m = /^(hdcd?):\/\/(\[[a-fA-F0-9:]+\]|[a-zA-Z0-9_.-]+):([1-9]\d{0,4})$/.exec(source)
  if (!m?.[2] || !m[3] || Number(m[3]) > 65535) throw new TypeError("Invalid HDC source")
  const host = m[2].startsWith("[") ? m[2].slice(1, -1) : m[2]
  const direct = m[1] === "hdcd"
  if ((m[2].startsWith("[") && !isIPv6(host)) || host.startsWith("-"))
    throw new TypeError("Invalid HDC host")
  const address = `${host}:${m[3]}`
  if (direct && !validKey(address)) throw new TypeError("Invalid HDC connect-key")
  return { host, port: Number(m[3]), address, direct }
}

export function validKey(key: string) {
  return /^[a-zA-Z0-9_:][a-zA-Z0-9_.:-]{0,31}$/.test(key)
}

// HDC client channel: a length-prefixed banner with a 32-byte connect-key union,
// then a NUL-terminated request and a sequence of framed replies ending at EOF.
// Only support the public 44-byte channel variant. Never negotiate an unknown version.
export function prepareChannel(source: string, signal?: AbortSignal) {
  const { host, port, direct } = parseHdcSource(source)
  if (direct) throw new TypeError("Invalid HDC request")
  signal?.throwIfAborted()
  const deadline = AbortSignal.timeout(12000)
  const socket = createConnection({
    host,
    port,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  }).setNoDelay()
  // A gesture can end or be cancelled before the server sends its banner.
  // Keep the socket paused and send no key or command until dispatch.
  socket.on("error", () => socket.destroy())
  let used = false
  return {
    cancel: () => {
      if (!used) socket.destroy()
    },
    async send(key: string, command: string) {
      if (used) throw new Error("HDC_CHANNEL_USED")
      used = true
      if ((key && !validKey(key)) || command.includes("\0")) {
        socket.destroy()
        throw new TypeError("Invalid HDC request")
      }
      return exchange(socket, key, command, deadline, signal)
    },
  }
}

export async function channel(source: string, key: string, command: string, signal?: AbortSignal) {
  return prepareChannel(source, signal).send(key, command)
}

async function exchange(
  socket: Socket,
  key: string,
  command: string,
  deadline: AbortSignal,
  signal?: AbortSignal,
) {
  let packet = Buffer.alloc(4),
    offset = 0,
    header = true,
    greeted = false,
    total = 0
  const chunks: Buffer[] = []
  try {
    for await (const buf of socket) {
      let i = 0
      while (i < buf.length) {
        const n = buf.copy(packet, offset, i)
        i += n
        offset += n
        if (offset !== packet.length) continue
        offset = 0
        if (header) {
          const size = packet.readUInt32BE()
          if (!greeted && size !== 44) throw new Error("HDC_INCOMPATIBLE")
          total += size
          if (!size || total > 8 * 1024 * 1024) throw new Error("HDC_INVALID_FRAME")
          packet = Buffer.allocUnsafe(size)
        } else {
          if (!greeted) {
            if (packet.toString("ascii", 0, 8) !== "OHOS HDC") throw new Error("HDC_INCOMPATIBLE")
            const body = Buffer.from(`${command}\0`)
            const request = Buffer.alloc(52 + body.length)
            request.writeUInt32BE(44)
            packet.copy(request, 4, 0, 12)
            request.write(key, 16)
            request.writeUInt32BE(body.length, 48)
            body.copy(request, 52)
            socket.write(request)
            greeted = true
          } else chunks.push(packet)
          packet = Buffer.alloc(4)
        }
        header = !header
      }
    }
    if (!greeted || !header || offset) throw new Error("HDC_INCOMPLETE")
    const result = Buffer.concat(chunks).toString("utf8").replaceAll("\0", "").trim()
    const busyPort = /^\[Fail\]TCP Port listen failed at (\d+)$/.exec(result)?.[1]
    if (busyPort && command.startsWith(`fport tcp:${busyPort} `)) throw new Error("HDC_PORT_BUSY")
    if (/^\[Fail\]/im.test(result)) throw new Error("HDC_COMMAND_FAILED")
    return result
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && error.message.startsWith("HDC_")) throw error
    throw new Error(deadline.aborted ? "HDC_TIMEOUT" : "HDC_UNREACHABLE")
  } finally {
    socket.destroy()
  }
}
