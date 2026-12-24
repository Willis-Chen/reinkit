import { once } from "node:events"
import { createConnection, isIPv6, type Socket } from "node:net"
import type { Duplex } from "node:stream"

export const localServer = "adb://127.0.0.1:5037"
export const serialPattern = /^[A-Za-z0-9_.:-]+$/

export function parseSource(source: string) {
  const [, scheme, address, number] =
    /^(adb|adbd):\/\/(\[[\da-fA-F:]+\]|[a-zA-Z0-9_.-]+):([1-9]\d{0,4})$/.exec(source) ?? []
  if (!address || !number || +number > 65535) throw new TypeError("Expected ADB source host:port")
  const host = address.startsWith("[") ? address.slice(1, -1) : address
  if (host.includes(":") && !isIPv6(host)) throw new TypeError("Invalid IPv6 address")
  return { host, port: +number, direct: scheme === "adbd", address: `${address}:${number}` }
}

export async function dial(source: string, signal?: AbortSignal) {
  const { host, port } = parseSource(source)
  const socket = createConnection({ host, port, signal }).setNoDelay().setKeepAlive(true, 10000)
  // Errors between consecutive reads are reported by readExactly or the stream consumer.
  socket.on("error", () => {})
  socket.setTimeout(5000, () => socket.destroy(new Error("ADB connection timed out")))
  await once(socket, "connect")
  return socket
}

// Read only the requested bytes. OKAY and the first bytes of a service can arrive together.
export async function readExactly(socket: Duplex, size: number): Promise<Buffer> {
  if (!size) return Buffer.alloc(0)
  // Drain partial frames before re-arming "readable". Leaving buffered bytes in place
  // can repeatedly wake the same reader and starve the next TCP segment.
  const chunks: Buffer[] = []
  let remaining = size
  while (remaining > 0) {
    if (socket.readableLength) {
      const data: Buffer = socket.read(Math.min(remaining, socket.readableLength))
      if (data.length === size) return data
      chunks.push(data)
      remaining -= data.length
      continue
    }
    if (socket.destroyed || socket.readableEnded)
      throw socket.errored ?? new Error("ADB disconnected")
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        socket.off("readable", ready).off("end", ended).off("close", ended).off("error", ended)
      }
      function ready() {
        cleanup()
        resolve()
      }
      function ended() {
        cleanup()
        reject(socket.errored ?? new Error("ADB disconnected"))
      }
      socket.once("readable", ready).once("end", ended).once("close", ended).once("error", ended)
    })
  }
  return Buffer.concat(chunks, size)
}

async function frame(socket: Duplex) {
  const length = (await readExactly(socket, 4)).toString()
  if (!/^[0-9a-f]{4}$/i.test(length)) throw new Error("Invalid ADB length")
  return (await readExactly(socket, Number.parseInt(length, 16))).toString()
}

export async function expectOkay(socket: Duplex) {
  const status = (await readExactly(socket, 4)).toString()
  if (status === "FAIL") {
    await frame(socket)
    throw new Error("ADB request rejected")
  }
  if (status !== "OKAY") throw new Error("Invalid ADB response")
}

async function request(socket: Socket, command: string) {
  const size = Buffer.byteLength(command)
  if (size > 0xffff) throw new RangeError("ADB request too long")
  socket.write(size.toString(16).padStart(4, "0") + command)
  await expectOkay(socket)
}

export async function serverService(source: string, serial: string, service: string) {
  const socket = await dial(source)
  try {
    await request(socket, `host:transport:${serial}`)
    await request(socket, service)
    return socket.setTimeout(0)
  } catch (error) {
    socket.destroy()
    throw error
  }
}

export async function* serverLists(source: string, watch: boolean, signal?: AbortSignal) {
  const socket = await dial(source, signal)
  try {
    await request(socket, watch ? "host:track-devices-l" : "host:devices-l")
    do {
      const list = await frame(socket)
      socket.setTimeout(0)
      yield list
    } while (watch)
  } finally {
    socket.destroy()
  }
}
