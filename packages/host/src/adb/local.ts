import { execFile } from "node:child_process"
import { access, constants, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"
import { promisify } from "node:util"
import { AdbTransport } from "../android-adb.js"

const run = promisify(execFile)
async function executable() {
  const roots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), "Library/Android/sdk"),
  ]
  const directories = [
    ...roots.flatMap((root) => (root ? [join(root, "platform-tools")] : [])),
    ...(process.env.PATH ?? "").split(delimiter),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ]
  for (const dir of new Set(directories)) {
    if (!isAbsolute(dir)) continue
    const path = join(dir, process.platform === "win32" ? "adb.exe" : "adb")
    try {
      await access(path, constants.X_OK)
      if ((await stat(path)).isFile()) return path
    } catch {
      // Finder and the terminal may see different SDK locations.
    }
  }
  throw new Error("ADB_NOT_FOUND")
}

async function start() {
  try {
    await AdbTransport.listDevices()
    return
  } catch (error) {
    // Never ask a different adb version to replace an existing server.
    if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error
  }
  const env = { ...process.env }
  delete env.ADB_SERVER_SOCKET
  delete env.ANDROID_ADB_SERVER_ADDRESS
  delete env.ANDROID_ADB_SERVER_PORT
  await run(await executable(), ["-P", "5037", "start-server"], { env, timeout: 10000 })
  await AdbTransport.listDevices()
}

let starting: Promise<void> | undefined
/** Explicit local operator action. Discovery never launches processes. */
export function startLocalAdbServer() {
  starting ??= start().finally(() => {
    starting = undefined
  })
  return starting
}
