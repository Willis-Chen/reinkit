import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { chmod, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { downloadVerified } from "./download.js"
import { reinkitDirectory } from "./storage.js"

// Immutable upstream ffmpeg-static assets. Do not execute a downloaded binary until verified.
const builds: Record<string, [number, string]> = {
  "darwin-arm64": [45568216, "a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584"],
  "darwin-x64": [78862176, "ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894"],
  "linux-arm64": [51134160, "6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce"],
  "linux-x64": [79826272, "e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99"],
}
const platform = `${process.platform}-${process.arch}`
const build = builds[platform]
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex")
const file = (create = false) =>
  join(reinkitDirectory("cache/ffmpeg", { create }), `ffmpeg-${build?.[1]}`)
let checked = ""

export function ffmpegExecutable() {
  if (!build) return "ffmpeg"
  const path = file()
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info?.isFile() || info.size !== build[0]) return "ffmpeg"
  const key = `${path}/${info.ino}/${info.ctimeMs}`
  if (key !== checked) {
    if (sha256(readFileSync(path)) !== build[1]) return "ffmpeg"
    checked = key
  }
  return path
}

async function encoder(path: string) {
  try {
    const { stdout } = await promisify(execFile)(path, ["-hide_banner", "-encoders"], {
      timeout: 5000,
    })
    return /\slibx264\s/.test(stdout)
  } catch {
    return false
  }
}

export async function hasWebEncoder() {
  return encoder(ffmpegExecutable())
}

export async function installWebEncoder() {
  if (await hasWebEncoder()) return
  if (!build || process.env.REINKIT_OFFLINE === "1") throw new Error("FFMPEG_REQUIRED")
  const path = file(true)
  const temp = `${path}.${randomUUID()}`
  try {
    const url = `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-${platform}`
    const data = await downloadVerified(url, build[0], build[1])
    await writeFile(temp, data, { flag: "wx", mode: 0o600 })
    await chmod(temp, 0o700)
    if (!(await encoder(temp))) throw new Error("NO_LIBX264")
    await rename(temp, path)
  } catch (cause) {
    throw new Error("FFMPEG_REQUIRED", { cause })
  } finally {
    await rm(temp, { force: true })
  }
}
