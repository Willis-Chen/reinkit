import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { createConnection, createServer, type Socket } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Duplex } from "node:stream"
import { acquireDaemon, streamOf } from "./daemon.js"
import { dial, expectOkay, parseSource, readExactly, serverService } from "./server.js"

export async function services(
  source: string,
  serial: string,
  options: { optional?: boolean } = {},
) {
  const direct = parseSource(source).direct ? await acquireDaemon(source) : undefined
  return {
    direct,
    release() {
      direct?.release()
    },
    async open(name: string): Promise<Duplex> {
      if (!direct) return serverService(source, serial, name)
      const pending = new AbortController()
      let timer: NodeJS.Timeout | undefined
      let abandoned = false
      const opening = Promise.resolve(direct.daemon.connect(name)).then(async (channel) => {
        if (abandoned) {
          await channel.close()
          throw new Error("adbd channel expired")
        }
        return channel
      })
      try {
        const channel = await Promise.race([
          opening,
          direct.waitForClose(pending.signal),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              // Optional work must never tear down a shared video transport.
              if (!options.optional) direct.close()
              reject(new Error("adbd open timed out"))
            }, 10000)
          }),
        ])
        return streamOf(channel)
      } finally {
        abandoned = true
        pending.abort()
        clearTimeout(timer)
      }
    },
  }
}
type Services = Awaited<ReturnType<typeof services>>

async function exchange<T>(
  link: Services,
  name: string,
  read: (stream: Duplex) => Promise<T>,
  timeout = 15000,
) {
  const stream = await link.open(name)
  const timer = setTimeout(() => stream.destroy(new Error("ADB service timed out")), timeout)
  try {
    return await read(stream)
  } finally {
    clearTimeout(timer)
    stream.destroy()
  }
}

export function shell(link: Services, command: string) {
  return exchange(link, `shell:${command}`, async (stream) => {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of stream) {
      size += chunk.length
      if (size > 65536) throw new Error("ADB shell output too large")
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString().trim()
  })
}

// ADB exec channels carry raw stdin, including zero bytes. PackageManager
// reads exactly -S bytes, then may wait for confirmation on the device.
export async function streamPackage(
  link: Services,
  data: Buffer,
  replace: boolean,
  signal?: AbortSignal,
) {
  if (!data.length) throw new Error("COMPANION_INSTALL_FAILED")
  const service = `exec:cmd package install ${replace ? "-r " : ""}-S ${data.length}`
  await exchange(
    link,
    service,
    async (stream) => {
      const abort = () => stream.destroy(new Error("COMPANION_CANCELLED"))
      signal?.addEventListener("abort", abort, { once: true })
      try {
        signal?.throwIfAborted()
        for (let offset = 0; offset < data.length; offset += 65536) {
          signal?.throwIfAborted()
          const chunk = data.subarray(offset, offset + 65536)
          await new Promise<void>((resolve, reject) =>
            stream.write(chunk, (error) => (error ? reject(error) : resolve())),
          )
        }
        let output = ""
        for await (const part of stream) {
          output += part.toString()
          if (output.length > 4096) throw new Error("COMPANION_INSTALL_FAILED")
        }
        if (!/^Success\s*$/m.test(output)) throw new Error("COMPANION_INSTALL_FAILED")
      } finally {
        signal?.removeEventListener("abort", abort)
      }
    },
    120000,
  )
}

// SYNC v1 works with API 26 and proxies that don't advertise sendrecv_v2.
export async function push(link: Services, path: string, data: Uint8Array) {
  await exchange(
    link,
    "sync:",
    async (stream) => {
      const send = async (type: string, value: number, payload?: Uint8Array) => {
        const header = Buffer.alloc(8)
        header.write(type)
        header.writeUInt32LE(value, 4)
        const bytes = payload ? Buffer.concat([header, payload]) : header
        await new Promise<void>((resolve, reject) =>
          stream.write(bytes, (error) => (error ? reject(error) : resolve())),
        )
      }
      const target = Buffer.from(`${path},${0o100644}`)
      await send("SEND", target.length, target)
      for (let offset = 0; offset < data.length; offset += 65536) {
        const chunk = data.subarray(offset, offset + 65536)
        await send("DATA", chunk.length, chunk)
      }
      await send("DONE", Math.floor(Date.now() / 1000))
      if ((await readExactly(stream, 8)).toString("ascii", 0, 4) !== "OKAY")
        throw new Error("ADB push failed")
    },
    60000,
  )
}

function bridge(client: Socket, remote: Duplex) {
  client.on("error", () => remote.destroy())
  remote.on("error", () => client.destroy())
  client.once("close", () => remote.destroy())
  remote.once("close", () => client.end())
  client.pipe(remote).pipe(client)
}

// The WS client always dials loopback here. A forward created on a remote ADB server
// would bind a port on the wrong computer.
export async function forward(link: Services, device: string) {
  const clients = new Set<Socket>()
  const server = createServer((client) => {
    clients.add(client)
    client.once("close", () => clients.delete(client))
    client.on("error", () => client.destroy())
    void link.open(device).then(
      (remote) => {
        if (client.destroyed) remote.destroy()
        else bridge(client, remote)
      },
      () => client.destroy(),
    )
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("Missing loopback port")
  return {
    port: addr.port,
    async close() {
      for (const client of clients) client.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      link.release()
    },
  }
}

export async function reverse(link: Services, device: string, host: string) {
  if (link.direct) {
    if (!host.startsWith("tcp:")) throw new TypeError("Expected a local TCP port")
    link.direct.daemon.addReverseTunnel((channel) => {
      bridge(createConnection(Number(host.slice(4)), "127.0.0.1"), streamOf(channel))
    }, host)
  }
  try {
    await exchange(link, `reverse:forward:norebind:${device};${host}`, expectOkay)
  } catch (error) {
    link.direct?.daemon.removeReverseTunnel(host)
    throw error
  }
  return async () => {
    try {
      await exchange(link, `reverse:killforward:${device}`, expectOkay)
    } finally {
      link.direct?.daemon.removeReverseTunnel(host)
      link.release()
    }
  }
}

// Emulator console commands have their own local protocol, separate from ADB services.
export async function consoleCommand(port: number, command: string) {
  const socket = await dial(`adb://127.0.0.1:${port}`)
  async function response() {
    let text = ""
    for await (const bytes of socket.iterator({ destroyOnReturn: false })) {
      text += bytes.toString()
      if (text.length > 65536 || /(?:^|\n)KO[:\s]/.test(text)) break
      if (/(?:^|\n)OK\r?\n$/.test(text)) return text.replace(/\r/g, "").slice(0, -3).trim()
    }
    throw new Error("Emulator did not confirm command")
  }
  try {
    const hello = await response()
    if (!hello.startsWith("Android Console:")) throw new Error("Expected Android emulator")
    if (hello.includes("Authentication required")) {
      const token = (await readFile(join(homedir(), ".emulator_console_auth_token"), "utf8")).trim()
      socket.write(`auth ${token}\n`)
      await response()
    }
    socket.write(`${command}\n`)
    return await response()
  } finally {
    socket.destroy()
  }
}
