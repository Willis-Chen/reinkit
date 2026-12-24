import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createServer, isIPv4 } from "node:net"
import type { Binding } from "@reinkit/protocol"
import type { AdbTransport } from "./android-adb.js"
import type { RuntimeClient } from "./transport.js"

const relayDigest = "4a59a5dad69f08c0a86e0273a83a0a25fe2f8bd0a3f625887ee98ef46b9aafb8"

async function freePort() {
  const server = createServer()
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => {
        if (!address || typeof address === "string") reject(new Error("No loopback port"))
        else resolve(address.port)
      })
    })
  })
}

async function launch(jar: string, port: number) {
  const hash = createHash("sha256")
    .update(await readFile(jar))
    .digest("hex")
  if (hash !== relayDigest) throw new Error("Expected gnirehtet-java v2.5.1 relay")
  const proc = spawn(
    "java",
    ["-Djava.net.preferIPv4Stack=true", "-jar", jar, "relay", "-p", String(port)],
    { stdio: ["ignore", "pipe", "pipe"] },
  )
  // Relay traces can include destination addresses. Drop stdout/stderr after startup.
  try {
    await new Promise<void>((resolve, reject) => {
      let line = ""
      const timer = setTimeout(() => reject(new Error("Relay timed out")), 5000)
      function cleanup() {
        clearTimeout(timer)
        proc.stdout.off("data", read)
        proc.stderr.off("data", read)
      }
      function read(b: Buffer) {
        line = (line + b.toString()).slice(-2048)
        if (line.includes("Relay server started")) {
          cleanup()
          resolve()
        }
      }
      proc.once("error", (error) => {
        cleanup()
        reject(error)
      })
      proc.once("exit", () => {
        cleanup()
        reject(new Error("Relay exited"))
      })
      proc.stdout.on("data", read)
      proc.stderr.on("data", read)
    })
    proc.stdout.resume()
    proc.stderr.resume()
    return proc
  } catch (error) {
    proc.kill()
    throw error
  }
}

/** Host-owned lifecycle. The Android side still requires explicit user approval and VPN consent. */
export async function startReverseTether(
  transport: AdbTransport,
  client: RuntimeClient,
  control: Binding & { controlEpoch: number },
  options: { relayJar: string; dns?: string },
) {
  const dns = options.dns ?? "8.8.8.8"
  if (!isIPv4(dns)) throw new Error("Expected IPv4 DNS server")
  const port = await freePort()
  const proc = await launch(options.relayJar, port)
  const socket = `reinkit-vpn-${randomBytes(16).toString("hex")}`
  const invoke = (operation: string, params: Record<string, unknown> = {}) =>
    client.request("android.invoke", { ...control, operation, params })
  const status = () => invoke("network.tether.status")
  let remove: (() => Promise<void>) | undefined
  let timer: NodeJS.Timeout | undefined
  let closed: Promise<void> | undefined
  const onExit = () => {
    proc.kill()
  }
  function finish(stop: boolean) {
    closed ??= (async () => {
      if (timer) clearTimeout(timer)
      process.off("exit", onExit)
      try {
        if (stop) await invoke("network.tether.stop", { socket })
      } finally {
        proc.kill()
        if (remove) await remove()
      }
    })()
    return closed
  }
  async function poll() {
    try {
      if ((await invoke("network.tether.renew", { socket })).state !== "stopped") {
        if (!closed) timer = setTimeout(poll, 3000)
        return
      }
    } catch {
      // Lost authority or session. A closed relay causes the device to tear down the VPN.
    }
    await finish(false).catch(() => {})
  }
  try {
    process.once("exit", onExit)
    remove = await transport.reverse(`localabstract:${socket}`, `tcp:${port}`)
    if (proc.exitCode !== null || proc.signalCode !== null) throw new Error("Relay unavailable")
    const initial = await invoke("network.tether.start", { socket, dns })
    proc.once("exit", () => void finish(false).catch(() => {}))
    timer = setTimeout(poll, 3000)
    return { initial, status, close: () => finish(true) }
  } catch (error) {
    await finish(false)
    throw error
  }
}
