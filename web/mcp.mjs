// Explicit host grants. No target creation, origin changes or browser handles over MCP.
import { parseArgs } from "node:util"
import { DeviceMcp } from "@reinkit/agent"
import { BrowserProvider } from "@reinkit/host"

async function start() {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      origin: { type: "string", multiple: true },
      text: { type: "boolean" },
      sequence: { type: "boolean" },
      cua: { type: "boolean" },
      headed: { type: "boolean" },
      viewport: { type: "string" },
      image: { type: "boolean" },
      monitor: { type: "boolean" },
      "allow-takeover": { type: "boolean" },
      engine: { type: "string", default: "chromium" },
    },
  })
  if (!values.url) throw new Error("Missing URL")
  const url = new URL(values.url)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Invalid URL")
  if (!["chromium", "webkit", "firefox"].includes(values.engine)) throw new Error("Invalid engine")
  const origins = [url.origin, ...(values.origin ?? [])]
  if (values["allow-takeover"] && !values.monitor) throw new Error("Monitor required")
  const monitor = values.monitor ? (values["allow-takeover"] ? "takeover" : "watch") : undefined
  const targets = new BrowserProvider({
    web: {
      monitor,
      installMissing: true,
      viewport: values.viewport,
      url: url.href,
      origins,
      headed: values.headed,
      engine: values.engine,
    },
  }).bindings(values.text, values.image)
  const open = targets.get("web")
  const shared = monitor ? await open() : undefined
  if (shared) {
    process.stderr.write(
      `ReinKit Monitor · ${values.engine} · ${shared.monitorId.slice(-6)} · 共享未遮罩画面 · ${monitor === "watch" ? "只读" : "允许接管"}\n`,
    )
    targets.set(
      "web",
      Object.assign(async () => shared, { profile: open.profile }),
    )
  }
  const server = new DeviceMcp(targets, values.text, { sequence: values.sequence, cua: values.cua })
  let buffer = ""
  let pending = 0
  let closed = false
  async function stop() {
    if (closed) return
    closed = true
    process.stdin.destroy()
    await server.close()
    await shared?.close()
  }
  function fail() {
    process.exitCode = 1
    void stop()
  }
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  process.stdout.on("error", fail)
  process.stdin.on("error", fail)
  process.stdin.once("end", stop)
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => {
    buffer += chunk
    while (!closed) {
      const end = buffer.indexOf("\n")
      if ((end < 0 ? buffer.length : end) > 65536 || pending >= 64) return fail()
      if (end < 0) return
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let request
      try {
        request = JSON.parse(line)
      } catch {
        request = null
      }
      pending++
      server
        .receive(request)
        .then((reply) => {
          if (!closed && reply) process.stdout.write(`${JSON.stringify(reply)}\n`)
          if (process.stdout.writableLength > 4 * 1024 * 1024) fail()
        })
        .catch(fail)
        .finally(() => pending--)
    }
  })
}
try {
  await start()
} catch (error) {
  if (["FFMPEG_REQUIRED", "BROWSER_REQUIRED"].includes(error.message))
    process.stderr.write(
      "Web dependencies missing. Run reinkit install web [engine] or check offline mode.\n",
    )
  if (error.message === "INVALID_VIEWPORT")
    process.stderr.write(
      "Invalid --viewport. Use WIDTHxHEIGHT with both dimensions between 2 and 8192.\n",
    )
  process.stderr.write(
    "Usage: node web/mcp.mjs --url https://example.test/ [--origin https://other.test] [--text] [--image] [--headed] [--viewport 1920x1080] [--monitor [--allow-takeover]] [--engine chromium|webkit|firefox]\n",
  )
  process.exitCode = 1
}
