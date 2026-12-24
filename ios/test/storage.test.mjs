import assert from "node:assert/strict"
import { lstat, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { reinkitDirectory } from "@reinkit/host"
import { iosDirectory } from "../src/storage.mjs"

test(
  "the standalone iOS Runner and Host agree on private storage",
  { skip: process.platform === "win32" },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "rk-ios-"))
    const original = process.env.HOME
    process.env.HOME = home
    t.after(async () => {
      if (original === undefined) delete process.env.HOME
      else process.env.HOME = original
      await rm(home, { recursive: true, force: true })
    })
    for (const area of ["ios", "cache/ios", "run"]) {
      const path = await iosDirectory(area)
      assert.equal(path, join(home, ".reinkit", area))
      assert.equal(path, reinkitDirectory(area))
      assert.equal((await lstat(path)).mode & 0o777, 0o700)
    }
  },
)
