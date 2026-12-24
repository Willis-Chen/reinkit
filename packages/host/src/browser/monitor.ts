import { once } from "node:events"
import { lstat, mkdir, readdir } from "node:fs/promises"
import { request } from "node:http"
import { connect } from "node:net"
import { join } from "node:path"
import type { BrowserAction } from "@reinkit/protocol"
import { WebSocket } from "ws"
import { reinkitDirectory } from "../storage.js"

const models: Record<string, string> = {
  chromium: "Chromium",
  webkit: "WebKit",
  firefox: "Firefox",
}
const name = /^(chromium|firefox|webkit|playwright)-[a-f0-9]{32}$/
export async function directory(create = false) {
  const root = process.env.REINKIT_WEB_DIR ?? join(reinkitDirectory("run", { create }), "web")
  if (create) await mkdir(root, { recursive: true, mode: 0o700 })
  const stat = await lstat(root)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw new Error("UNSAFE_BROWSER_DIRECTORY")
  return root
}
function call(socketPath: string, viewer?: string, command?: BrowserCommand) {
  return new Promise<boolean>((resolve) => {
    const req = request(
      {
        socketPath,
        agent: false,
        method: viewer ? "POST" : "HEAD",
        path: viewer ? `/${viewer}` : "/",
      },
      (res) => {
        res.resume()
        resolve(res.statusCode === 204)
      },
    )
    req.on("error", () => resolve(false))
    req.setTimeout(viewer ? 6000 : 500, () => req.destroy())
    req.end(command ? JSON.stringify(command) : undefined)
  })
}

export async function sharedBrowsers() {
  let root: string
  try {
    root = await directory()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const entries = await readdir(root, { withFileTypes: true })
  const ids = entries
    .filter((e) => e.isSocket() && name.test(e.name))
    .map((e) => e.name)
    .sort()
  const targets = await Promise.all(
    ids.map(async (id) => {
      if (!(await call(join(root, id)))) return []
      const engine = id.slice(0, id.indexOf("-"))
      return [
        {
          serial: `web:${id}`,
          platform: "web" as const,
          state: "device" as const,
          model: models[engine] ?? "Playwright",
        },
      ]
    }),
  )
  return targets.flat()
}

export const BrowserInput = {
  click: (x: number, y: number): BrowserAction => ({
    type: "pointer.click",
    version: "1",
    params: { x, y },
  }),
  scroll: (deltaX: number, deltaY: number): BrowserAction => ({
    type: "pointer.scroll",
    version: "1",
    params: { deltaX, deltaY },
  }),
  navigation: (op: "navigate" | "back" | "forward" | "reload", url?: string): BrowserAction =>
    op === "navigate"
      ? { type: "browser.navigate", version: "1", params: { url: url ?? "" } }
      : { type: `browser.${op}`, version: "1", params: {} },
} as const

export type BrowserCommand = { stream: string } & (
  | { type: "tab"; surfaceId: string }
  | { type: "take" | "release" }
  | { type: "input"; action: BrowserAction }
)
export type BrowserFrame = {
  stream: string
  surfaces: string[]
  surfaceId: string
  access: "watch" | "available" | "held" | "busy"
  text: boolean
  address?: string
  width: number
  height: number
  data: Buffer
}

// The video socket is receive-only. A separate, viewer-scoped control
// channel never retries writes after a timeout or dropped connection.
export async function watchBrowser(
  serial: string,
  receive: (frame: BrowserFrame) => Promise<void>,
) {
  const id = serial.slice(4)
  if (!serial.startsWith("web:") || !name.test(id)) throw new Error("INVALID_BROWSER")
  const path = join(await directory(), id)
  const socket = new WebSocket(`ws+unix://${path}:/`, {
    // Preserve spaces and non-ASCII characters in the local directory.
    createConnection: () => connect({ path }),
    handshakeTimeout: 2500,
    maxPayload: 9 * 1024 * 1024,
    perMessageDeflate: false,
  })
  let viewer = ""
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))
  socket.on("error", () => socket.terminate())
  // pause() cannot recall messages already decoded from the same socket read.
  // Keep the last complete state and never interleave two renderer callbacks.
  let pending: Buffer | undefined
  let rendering = false
  socket.on("message", async (packet: Buffer) => {
    pending = packet
    if (rendering) return
    rendering = true
    socket.pause()
    try {
      while (pending && socket.readyState === WebSocket.OPEN) {
        const bytes = pending
        pending = undefined
        const length = bytes.readUInt32BE()
        if (length > 65536 || length + 4 > bytes.length) throw new Error("INVALID_HEADER")
        const { token, ...meta } = JSON.parse(bytes.toString("utf8", 4, length + 4))
        if (!/^[a-f0-9]{32}$/.test(token)) throw new Error("INVALID_VIEWER")
        viewer = token
        await receive({ ...meta, data: bytes.subarray(length + 4) })
      }
      rendering = false
      socket.resume()
    } catch {
      socket.terminate()
    }
  })
  await once(socket, "open")
  return {
    closed,
    command: (command: BrowserCommand) =>
      viewer && socket.readyState === WebSocket.OPEN
        ? call(path, viewer, command)
        : Promise.resolve(false),
    close: () => socket.terminate(),
  }
}
