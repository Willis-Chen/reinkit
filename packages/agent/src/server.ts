import { createServer, type Socket } from "node:net"
import type { Readable, Writable } from "node:stream"
import { type AgentAccess, type AppGrant, agentCatalog } from "@reinkit/host"
import { prepareEndpoint } from "./local.js"
import { type DeviceBindings, DeviceMcp } from "./mcp.js"
import type { Modes } from "./program.js"

function serve(socket: Readable, output: Writable, peer: DeviceMcp) {
  let buffer = ""
  let pending = 0
  function reply(value: unknown) {
    if (!value || socket.destroyed) return
    // One complete observation may exceed the backlog bound on its own.
    if (output.writableLength > 4 * 1024 * 1024) {
      socket.destroy()
      return
    }
    if (!output.write(`${JSON.stringify(value)}\n`)) socket.pause()
  }
  socket.setEncoding("utf8")
  output.on("drain", () => socket.resume())
  socket.on("error", () => socket.destroy())
  socket.on("data", (chunk: string) => {
    buffer += chunk
    for (;;) {
      const end = buffer.indexOf("\n")
      if (end < 0) break
      if (end > 65536 || pending >= 64) {
        socket.destroy()
        return
      }
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let request: unknown
      try {
        request = JSON.parse(line)
      } catch {
        reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
        continue
      }
      pending++
      void peer
        .receive(request)
        .then(reply)
        .catch(() => socket.destroy())
        .finally(() => {
          pending--
        })
    }
    if (buffer.length > 65536) socket.destroy()
  })
}

const lifetime = new AbortController()

function stdio(targets: DeviceBindings, access: AgentAccess, modes: Modes) {
  const peer = new DeviceMcp(targets, access.text, { ...access, ...modes })
  const stop = () => {
    lifetime.abort()
    process.stdin.destroy()
    void peer.close()
  }
  process.stdin.once("close", stop)
  process.stdin.once("end", stop)
  process.stdout.once("error", stop)
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  serve(process.stdin, process.stdout, peer)
}

async function start(targets: DeviceBindings, access: AgentAccess) {
  const clients = new Set<Socket>()
  const cleanup = new Set<Promise<void>>()
  const server = createServer((socket) => {
    clients.add(socket)
    const peer = new DeviceMcp(targets, access.text, access)
    socket.once("close", () => {
      clients.delete(socket)
      const closing = peer.close().finally(() => cleanup.delete(closing))
      cleanup.add(closing)
    })
    serve(socket, socket, peer)
  })
  server.maxConnections = 32
  process.umask(0o077)
  const path = await prepareEndpoint()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(path, () => {
      server.off("error", reject)
      resolve()
    })
  })
  let stopping = false
  async function stop() {
    if (stopping) return
    stopping = true
    lifetime.abort()
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    await Promise.all(
      [...clients].map(
        (socket) =>
          new Promise<void>((resolve) => {
            socket.once("close", () => resolve())
            socket.destroy()
          }),
      ),
    )
    await Promise.all([closed, ...cleanup])
    process.stdin.destroy()
  }
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  process.stdin.once("end", stop)
  process.stdin.once("error", stop)
  process.stdout.once("error", stop)
  if (process.stdin.readableEnded || process.stdin.destroyed) return stop()
  process.stdin.resume()
  process.stdout.write("ready\n")
}

// Monitor sends one JSON line over its private lifetime pipe. Leave stdin open for revocation.
async function readSelection(): Promise<string[]> {
  let input = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin.iterator({ destroyOnReturn: false })) {
    input += chunk
    if (Buffer.byteLength(input) > 65536) break
    if (!input.includes("\n")) continue
    const parsed: unknown = JSON.parse(input)
    if (Array.isArray(parsed) && parsed.every((id) => typeof id === "string")) return parsed
    break
  }
  throw new Error("Invalid selection")
}

// Only the operator-facing launcher supplies this allowlist, never an MCP request.
try {
  const args = process.argv.slice(2)
  const direct = args[0] === "--stdio"
  if (direct) args.shift()
  const mode = args.shift()
  if (mode !== "--view" && mode !== "--control" && mode !== "--text")
    throw new Error("Explicit grant required")
  const access = {
    text: mode === "--text",
    readOnly: mode === "--view",
    image: args[0] === "--image",
  }
  if (access.image) args.shift()
  const modes: Modes = {}
  if (direct && args[0] === "--cua") {
    args.shift()
    modes.cua = true
    if (args.at(0) === "--brief") {
      args.shift()
      modes.brief = true
    }
  }
  const apps: AppGrant[] = []
  const rotationTargets: string[] = []
  while (direct && (args[0] === "--app" || args[0] === "--link" || args[0] === "--rotation")) {
    if (args[0] === "--rotation") {
      args.shift()
      const id = args.shift()
      if (!id || id.startsWith("--")) throw new Error("Missing rotation target")
      rotationTargets.push(id)
      continue
    }
    const link = args.shift() === "--link"
    const targetId = args.shift(),
      appId = args.shift()
    if (!targetId || !appId) throw new Error("Missing grant")
    if (link) {
      const grant = apps.find((g) => g.targetId === targetId && g.appId === appId)
      const url = args.shift()
      if (!grant || !url) throw new Error("Missing app or link")
      grant.links = [...(grant.links ?? []), url]
    } else apps.push({ targetId, appId })
  }
  const selection =
    !direct && args.length === 1 && args[0] === "--targets-stdin" ? await readSelection() : args
  if (selection.some((id) => id.startsWith("--"))) throw new Error("Invalid flag")
  const entry = process.env.REINKIT_IOS_SIMULATOR_RUNTIME
  const targets = agentCatalog(
    selection,
    { ...access, apps, rotationTargets },
    entry ? { entry, signal: lifetime.signal } : undefined,
  )
  if (direct) stdio(targets, access, modes)
  else await start(targets, access)
} catch {
  process.stdin.destroy()
  process.stderr.write("Cannot start ReinKit MCP. Check device selection and existing service.\n")
  process.exitCode = 1
}
