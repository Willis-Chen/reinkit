import { lstatSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const areas = [
  "config",
  "plugins",
  "logs",
  "files",
  "cache",
  "cache/ffmpeg",
  "cache/harmony",
  "cache/ios",
  "run",
  "ios",
] as const
type Area = (typeof areas)[number]

export function checkPrivateDirectory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return false
  if (
    !info.isDirectory() ||
    (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
  )
    throw new Error("Private ReinKit directory required")
  return true
}

// Validate each component before descending. A private leaf under another
// user's directory would still let that user replace a socket or executable.
export function reinkitDirectory(area: Area, options: { create?: boolean } = {}): string {
  if (!areas.includes(area)) throw new TypeError("Unknown ReinKit directory")
  let path = homedir()
  for (const component of [".reinkit", ...area.split("/")]) {
    path = join(path, component)
    if (options.create) mkdirSync(path, { recursive: true, mode: 0o700 })
    checkPrivateDirectory(path)
  }
  return path
}
