import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

type Distribution = {
  version: string
  reinkitMonitor?: {
    notarized: boolean
    repo?: string
    arch: string
    sha256: string
    bytes: number
  }
}
const { version, reinkitMonitor: artifact }: Distribution = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
)
const name = "ReinKit Monitor.app"
const directory = () => join(homedir(), "Applications")
const exists = (file: string) => !!lstatSync(file, { throwIfNoEntry: false })

function verify(path: string) {
  if (!lstatSync(path).isDirectory()) throw new Error("Invalid application path")
  const info = join(path, "Contents/Info.plist")
  const field = (key: string) =>
    execFileSync("/usr/bin/plutil", ["-extract", key, "raw", info], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim()
  if (
    field("CFBundleIdentifier") !== "dev.reinkit.monitor" ||
    field("CFBundleShortVersionString") !== version
  )
    throw new Error("Incompatible Monitor")
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", path], { stdio: "pipe" })
  if (artifact?.notarized)
    execFileSync("/usr/sbin/spctl", ["--assess", "--type", "execute", path], { stdio: "pipe" })
}

export function findMonitor(): string | undefined {
  if (process.platform !== "darwin") return
  const paths = [join(directory(), name)]
  if (process.env.REINKIT_USER_APPS_ONLY !== "1") paths.push(join("/Applications", name))
  let conflict = false
  for (const path of paths) {
    if (!exists(path)) continue
    try {
      verify(path)
      return path
    } catch {
      conflict = true
    }
  }
  if (conflict)
    throw new Error(
      `Existing Monitor differs from ${version} or fails signature checks. Update manually. No files replaced.`,
    )
  return undefined
}

async function unpack(
  stage: string,
  artifact: NonNullable<Distribution["reinkitMonitor"]>,
  local?: string,
) {
  const archive = join(stage, "monitor.zip")
  const remote = async () => {
    const file = `ReinKit-Monitor-${version}-${artifact.arch}.zip`
    const manual = `Download ${file} manually and run reinkit install monitor <path-to-zip>.`
    if (
      !artifact.repo ||
      process.env.REINKIT_OFFLINE === "1" ||
      process.env.npm_config_offline === "true"
    )
      throw new Error(`Monitor download unavailable offline or without a release source. ${manual}`)
    const releases = `https://github.com/${artifact.repo}/releases`
    const url = `${releases}/download/v${version}/${file}`
    const help = `Check ${releases}/tag/v${version}. ${manual}`
    let response: Response
    try {
      response = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(600000) })
    } catch (cause) {
      throw new Error(`Monitor download failed. ${help}`, { cause })
    }
    if (!response.ok || !response.body || !response.url.startsWith("https:"))
      throw new Error(`Monitor download failed (HTTP ${response.status}). ${help}`)
    return Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>)
  }
  const input = local ? createReadStream(local) : await remote()
  const hash = createHash("sha256")
  let bytes = 0
  await pipeline(
    input,
    async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        bytes += chunk.length
        if (bytes > artifact.bytes) throw new Error("Oversized Monitor archive")
        hash.update(chunk)
        yield chunk
      }
    },
    createWriteStream(archive, { flags: "wx", mode: 0o600 }),
  )
  if (bytes !== artifact.bytes || hash.digest("hex") !== artifact.sha256)
    throw new Error("Monitor archive integrity check failed")
  execFileSync("/usr/bin/ditto", ["-x", "-k", archive, stage], { stdio: "pipe" })
  const app = join(stage, name)
  verify(app)
  return app
}

export async function installMonitor(open = false, local = process.env.REINKIT_MONITOR_ARCHIVE) {
  if (process.platform !== "darwin") throw new Error("Monitor requires macOS 14.4+")
  let app = findMonitor()
  if (!app) {
    if (!artifact || artifact.arch !== process.arch)
      throw new Error("No Monitor archive for this build/architecture")
    const dir = directory()
    mkdirSync(dir, { recursive: true })
    const stage = mkdtempSync(join(dir, ".reinkit-"))
    try {
      const bundle = await unpack(stage, artifact, local)
      app = findMonitor()
      if (!app) {
        app = join(dir, name)
        renameSync(bundle, app)
      }
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }
  if (open) execFileSync("/usr/bin/open", [app])
  return app
}
