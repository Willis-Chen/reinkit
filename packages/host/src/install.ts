import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { access, lstat, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { promisify } from "node:util"
import { AndroidApplications } from "./application.js"
import { pushFile } from "./files.js"
import { parseHdcSource } from "./hdc/channel.js"
import { HdcTransport } from "./hdc/transport.js"
import { simulatorId } from "./ios-simulator.js"
import type { AndroidSession } from "./session.js"

const run = promisify(execFile)

async function checkPackage(path: string, extension: string, directory = false) {
  if (!isAbsolute(path) || !path.toLowerCase().endsWith(extension))
    throw new Error("INVALID_PACKAGE")
  const item = await lstat(path)
  if (directory ? !item.isDirectory() : !item.isFile() || !item.size)
    throw new Error("INVALID_PACKAGE")
}

async function apkId(path: string) {
  const roots = new Set([
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), "Library/Android/sdk"),
  ])
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue
    const dir = join(root, "build-tools")
    const versions = await readdir(dir).catch(() => [] as string[])
    for (const version of versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
      const aapt = join(dir, version, "aapt")
      if (
        !(await access(aapt, 1).then(
          () => true,
          () => false,
        ))
      )
        continue
      const { stdout } = await run(aapt, ["dump", "badging", path], {
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024,
      })
      const pkg = /^package: name='([^']+)'/m.exec(stdout)?.[1]
      if (pkg) return pkg
      throw new Error("INVALID_PACKAGE")
    }
  }
  throw new Error("APK_ID_REQUIRED")
}

/** Trusted host only. The runtime independently verifies the package name before installing. */
export async function installApk(
  session: AndroidSession,
  path: string,
  options: { package?: string; replace?: boolean; testOnly?: boolean; signal?: AbortSignal } = {},
) {
  await checkPackage(path, ".apk")
  const pkg = options.package?.trim() || (await apkId(path))
  if (!/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(pkg)) throw new Error("INVALID_PACKAGE")
  const temp = `monitor-${randomUUID()}.apk`
  const invoke = (operation: string, params: Record<string, unknown>) =>
    session.invoke(operation, params) as Promise<Record<string, unknown>>
  options.signal?.throwIfAborted()
  await session.acquireControl()
  try {
    await pushFile(invoke, temp, path, options.signal ? { signal: options.signal } : {})
    try {
      options.signal?.throwIfAborted()
      const apps = new AndroidApplications(session.client, session.binding, session.controlEpoch)
      return await apps.install(pkg, temp, {
        replace: options.replace === true,
        testOnly: options.testOnly === true,
      })
    } finally {
      await invoke("files.delete", { path: temp })
    }
  } finally {
    await session.releaseControl()
  }
}

/** Targets are explicit even if the local tool has only one connected device. */
export async function installIOSApp(serial: string, path: string) {
  const udid = serial.replace(/^ios:/, "")
  const sim = simulatorId.test(udid)
  if (!sim && !/^(?:[A-F\d]{8}-[A-F\d]{16}|[A-F\d]{40})$/i.test(udid))
    throw new Error("INVALID_TARGET")
  await checkPackage(path, ".app", true)
  await run(
    "/usr/bin/xcrun",
    sim
      ? ["simctl", "install", udid, path]
      : ["devicectl", "device", "install", "app", "--device", udid, path],
    { timeout: 120000 },
  )
}

export async function installHap(targetId: string, path: string, replace = false) {
  const target = new HdcTransport(targetId)
  const server = parseHdcSource(target.source).direct ? HdcTransport.localServer : target.source
  await checkPackage(path, ".hap")
  const studio = "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc"
  const tool =
    process.env.HDC_PATH ||
    (await access(studio, 1).then(
      () => studio,
      () => "hdc",
    ))
  const args = [
    "-s",
    server.slice("hdc://".length),
    "-t",
    target.serial,
    "install",
    ...(replace ? ["-r"] : []),
    path,
  ]
  // Finder launches don't inherit the user's shell PATH. Keep explicit tool choices first.
  const env = { ...process.env }
  if (process.platform === "darwin" && !isAbsolute(tool))
    env.PATH = [env.PATH, "/usr/local/bin", "/opt/homebrew/bin"].filter(Boolean).join(":")
  // Remote HDC transfers the entire HAP before installation. Large uploads can exceed 2 min.
  const signal = AbortSignal.timeout(300_000)
  // HDC can exit successfully even when the device rejected the HAP. Only expose known
  // device errors. Raw diagnostics include the local package path.
  const { stdout, stderr, failed } = await run(tool, args, { signal, env }).then(
    (reply) => ({ ...reply, failed: false }),
    (error) => {
      if (error.code === "ENOENT") throw new Error("HDC_TOOL_REQUIRED")
      return {
        stdout: String(error.stdout ?? ""),
        stderr: String(error.stderr ?? ""),
        failed: true,
      }
    },
  )
  const reply = `${stdout}\n${stderr}`
  if (/failed to install bundle\.\s*code:\s*9568257\b/i.test(reply))
    throw new Error("HDC_SIGNATURE_REJECTED")
  if (
    failed ||
    !/msg:\s*install bundle successfully\.?\s*$/im.test(stdout) ||
    /\[Fail\]|failed to install bundle/i.test(reply)
  )
    throw new Error("HDC_INSTALL_UNCONFIRMED")
}
