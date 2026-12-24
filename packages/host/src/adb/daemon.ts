import { createPrivateKey } from "node:crypto"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import type { Socket } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { Duplex } from "node:stream"
import {
  AdbCommand,
  type AdbDaemonConnection,
  AdbDaemonTransport,
  AdbPacket,
  type AdbSocket,
  calculateChecksum,
} from "@yume-chan/adb"
import { ReadableStream, WritableStream } from "@yume-chan/stream-extra"
import { dial, parseSource, readExactly } from "./server.js"

export class Unauthorized extends Error {}

// Use only the operator's existing Android key. Never create or replace a key during discovery.
const credentials = {
  async *iterateKeys() {
    const pem = await readFile(join(homedir(), ".android", "adbkey"))
    const key = createPrivateKey(pem)
    yield { buffer: key.export({ type: "pkcs8", format: "der" }), name: "ReinKit" }
  },
  generateKey(): never {
    throw new Unauthorized()
  },
}

function packets(socket: Socket, auth: () => void): AdbDaemonConnection {
  let legacy = false
  return {
    readable: new ReadableStream({
      async pull(controller) {
        const header = await readExactly(socket, 24)
        const command = header.readUInt32LE()
        const arg0 = header.readUInt32LE(4)
        const arg1 = header.readUInt32LE(8)
        const size = header.readUInt32LE(12)
        if (header.readInt32LE(20) !== ~command || size > 1024 * 1024)
          throw new Error("Invalid adbd header")
        if (command === AdbCommand.Connect) {
          if (arg0 < 0x01000000 || !arg1) throw new Error("Invalid adbd version or packet size")
          legacy = arg0 < 0x01000001
        }
        if (command === AdbCommand.Auth) {
          if (arg0 !== 1 || size !== 20) throw new Error("Invalid ADB authorization challenge")
          auth()
        }
        const payload = await readExactly(socket, size)
        if (legacy && header.readUInt32LE(16) !== calculateChecksum(payload))
          throw new Error("Invalid adbd checksum")
        controller.enqueue({ command, arg0, arg1, payload })
      },
      cancel() {
        socket.destroy()
      },
    }),
    writable: new WritableStream({
      write(chunk) {
        // Serialization copies the payload. Release the producer's buffer before awaiting TCP
        // so a disconnect rejects the write only once, including a final CLSE during teardown.
        const bytes = chunk.tryConsume((packet) => AdbPacket.serialize(packet))
        return new Promise<void>((resolve, reject) => {
          socket.write(bytes, (error) => (error ? reject(error) : resolve()))
        })
      },
      close() {
        socket.destroy()
      },
      abort() {
        socket.destroy()
      },
    }),
  }
}

export function streamOf(channel: AdbSocket) {
  // adbd closes both halves together. Drain final readable bytes even when the
  // Web writable is already closed (Duplex.fromWeb treats that as a read error).
  const reader = channel.readable.getReader()
  const writer = channel.writable.getWriter()
  const stream = new Duplex({
    read() {
      void reader.read().then(
        ({ value, done }) => this.push(done ? null : value),
        (error) => this.destroy(error),
      )
    },
    write(data, _encoding, callback) {
      void writer.write(data).then(() => callback(), callback)
    },
    destroy(error, callback) {
      void Promise.resolve(channel.close()).then(() => callback(error), callback)
    },
  })
  stream.on("error", () => {})
  return stream
}

async function connect(source: string) {
  const socket = await dial(source)
  let authenticating = false
  const timer = setTimeout(() => socket.destroy(), 5000)
  try {
    const daemon = await AdbDaemonTransport.authenticate({
      serial: parseSource(source).address,
      connection: packets(socket, () => {
        authenticating = true
      }),
      credentialStore: credentials,
      initialDelayedAckBytes: 0,
    })
    socket.setTimeout(0)
    const disconnected = daemon.disconnected.then(
      () => socket.destroy(),
      (error) => socket.destroy(error),
    )
    if (daemon.banner.state !== "device") throw new Error("Expected Android device")
    return {
      daemon,
      disconnected,
      close: () => socket.destroy(),
      async waitForClose(signal?: AbortSignal): Promise<never> {
        if (!socket.destroyed) await once(socket, "close", signal ? { signal } : {})
        throw new Error("adbd disconnected")
      },
    }
  } catch (error) {
    socket.destroy()
    if (authenticating) throw new Unauthorized("ADB authorization required")
    throw error
  } finally {
    clearTimeout(timer)
  }
}

// A direct endpoint can accept just one TCP connection. Multiplex discovery, control and media
// on that connection and retire it when the last owner releases it or the device disconnects.
const connections = new Map<string, { link: ReturnType<typeof connect>; refs: number }>()
export async function acquireDaemon(source: string) {
  let entry = connections.get(source)
  if (!entry) {
    entry = { link: connect(source), refs: 0 }
    connections.set(source, entry)
    const clear = () => {
      if (connections.get(source) === entry) connections.delete(source)
    }
    void entry.link.then((link) => link.disconnected).then(clear, clear)
  }
  entry.refs++
  const link = await entry.link
  let released = false
  return {
    ...link,
    release() {
      if (released) return
      released = true
      if (--entry.refs === 0) {
        if (connections.get(source) === entry) connections.delete(source)
        link.close()
      }
    },
  }
}
