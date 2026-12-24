import { lstatSync, unlinkSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { reinkitDirectory } from "@reinkit/host"

export function endpoint(create = false) {
  const path = join(reinkitDirectory("run", { create }), "mcp.sock")
  if (Buffer.byteLength(path) > 103) throw new Error("Socket path too long")
  return path
}

// An unclean exit can leave the pathname bound without a listener. Only recover
// our own socket after an explicit refusal, never on a timeout or a live peer.
export async function prepareEndpoint() {
  const path = endpoint(true)
  const old = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!old) return path
  const uid = process.getuid?.()
  if (uid === undefined || !old.isSocket() || old.uid !== BigInt(uid))
    throw new Error("Unexpected MCP endpoint")

  const refused = await new Promise<boolean>((resolve) => {
    const probe = createConnection(path)
    const finish = (stale: boolean) => {
      probe.destroy()
      resolve(stale)
    }
    probe.setTimeout(1000, () => finish(false))
    probe.once("connect", () => finish(false))
    probe.once("error", (e: NodeJS.ErrnoException) => finish(e.code === "ECONNREFUSED"))
  })
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (
    !refused ||
    !current?.isSocket() ||
    current.dev !== old.dev ||
    current.ino !== old.ino ||
    current.ctimeNs !== old.ctimeNs
  )
    throw new Error("MCP endpoint in use")
  unlinkSync(path)
  return path
}
