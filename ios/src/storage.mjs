import { lstat, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

// The standalone Runner has no Host dependency. Keep its registry compatible
// with existing clients while keeping build products separate from credentials.
export async function iosDirectory(area) {
  if (!["ios", "cache/ios", "run"].includes(area)) throw new TypeError("Unknown iOS directory")
  let path = homedir()
  for (const part of [".reinkit", ...area.split("/")]) {
    path = join(path, part)
    await mkdir(path, { mode: 0o700, recursive: true })
    const info = await lstat(path)
    if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
      throw new Error("Private ReinKit directory required")
  }
  return path
}
