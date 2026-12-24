import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { harmonyDriverStatus, harmonyDrivers, IOSDevice, reinkitDirectory } from "@reinkit/host"

function isolatedHome(t) {
  const home = mkdtempSync(join(tmpdir(), "rk-home-"))
  const original = { ...process.env }
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.REINKIT_HARMONY_CACHE
  t.after(() => {
    for (const key of ["HOME", "USERPROFILE", "REINKIT_HARMONY_CACHE"]) {
      if (original[key] === undefined) delete process.env[key]
      else process.env[key] = original[key]
    }
    rmSync(home, { recursive: true, force: true })
  })
  return join(home, ".reinkit")
}

test("discovery does not create directories, writes create only the private area requested", async (t) => {
  const root = isolatedHome(t)
  assert.deepEqual(await IOSDevice.listDevices(), [])
  assert((await harmonyDriverStatus()).every((d) => d.status === "missing"))
  for (const area of ["config", "logs", "files", "cache", "ios", "run"])
    assert.equal(reinkitDirectory(area), join(root, area))
  assert(!existsSync(root))
  assert.throws(() => reinkitDirectory("../escape", { create: true }), /Unknown/)
  const files = reinkitDirectory("files", { create: true })
  if (process.platform !== "win32") {
    for (const path of [root, files]) assert.equal(lstatSync(path).mode & 0o777, 0o700)
  }
  assert(!existsSync(join(root, "logs")))
})

test(
  "a redirected parent or shared socket directory is rejected before writing",
  { skip: process.platform === "win32" },
  (t) => {
    const root = isolatedHome(t)
    const target = join(root, "..", "other")
    mkdirSync(target, { mode: 0o700 })
    symlinkSync(target, root)
    assert.throws(() => reinkitDirectory("run", { create: true }), /Private/)
    assert(!existsSync(join(target, "run")))
    rmSync(root)
    const run = reinkitDirectory("run", { create: true })
    chmodSync(run, 0o755)
    assert.throws(() => reinkitDirectory("run"), /Private/)
    assert.throws(() => reinkitDirectory("run", { create: true }), /Private/)
  },
)

test("Harmony uses the private cache by default and honors an explicit deployment path", async (t) => {
  const root = isolatedHome(t)
  const folder = join(reinkitDirectory("cache/harmony", { create: true }), harmonyDrivers[0].sha256)
  mkdirSync(folder)
  writeFileSync(join(folder, "hosScrcpy.jar"), "invalid")
  assert.equal((await harmonyDriverStatus())[0].status, "invalid")
  process.env.REINKIT_HARMONY_CACHE = join(root, "override")
  assert.equal((await harmonyDriverStatus())[0].status, "missing")
})
