// Exercise the actual lifecycle hook under an isolated HOME, even on CI.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const { version } = JSON.parse(
  readFileSync(new URL("../apps/cli/package.json", import.meta.url), "utf8"),
)
const assets = resolve(process.argv[2])
const zip = join(assets, `ReinKit-Monitor-${version}-${process.arch}.zip`)
const tgz = join(assets, `reinkit-${version}.tgz`)
const home = mkdtempSync(join(tmpdir(), "reinkit release-"))
const prefix = join(home, "prefix")
const app = join(home, "Applications/ReinKit Monitor.app")
const env = {
  ...process.env,
  HOME: home,
  REINKIT_MONITOR_ARCHIVE: zip,
  REINKIT_OFFLINE: "1",
  REINKIT_SKIP_MONITOR: "0",
  REINKIT_USER_APPS_ONLY: "1",
  npm_config_cache: join(home, "cache"),
}
delete env.CI
delete env.PACKAGE
delete env.REINKIT_HARMONY_CACHE
const run = (cmd, ...args) =>
  execFileSync(cmd, args, { cwd: home, encoding: "utf8", env, stdio: "pipe", timeout: 120000 })
try {
  const install = ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts=false", tgz]
  writeFileSync(join(home, "package.json"), '{"private":true}')
  run("npm", ...install)
  assert(!existsSync(app), "Local SDK install must not touch the desktop")
  const bin = join(prefix, "bin/reinkit")
  run("npm", ...install, "--global", "--prefix", prefix)
  const identity = statSync(app).ino
  assert.match(run(bin, "doctor"), /Package OK/)
  assert.equal(run(bin, "install", "monitor").trim(), app)
  assert.equal(statSync(app).ino, identity)
  const tool = join(home, "reinkit")
  symlinkSync(join(app, "Contents/Resources/reinkit"), tool)
  assert.equal(run(tool, "--version").trim(), version)
  assert.match(run(tool, "doctor"), /Package OK/)
  assert.throws(() => run(tool, "install", "harmony"), /No verified hosScrcpy in cache/)
  assert.throws(() => run(bin, "install", "harmony", "9.9.9"), /Supported hosScrcpy versions/)
  run("npm", "uninstall", "--offline", "--global", "--prefix", prefix, "reinkit")
  assert.equal(statSync(app).ino, identity, "Uninstall must preserve the app")
  run("npm", ...install, "--global", "--prefix", prefix)
  assert.equal(statSync(app).ino, identity, "A standalone installation must be reused")
  rmSync(app, { recursive: true })
  env.REINKIT_MONITOR_ARCHIVE = join(home, "invalid.zip")
  writeFileSync(env.REINKIT_MONITOR_ARCHIVE, "invalid")
  run("npm", "uninstall", "--offline", "--global", "--prefix", prefix, "reinkit")
  run("npm", ...install, "--global", "--prefix", prefix)
  assert.equal(run(bin, "--version").trim(), version, "Bad downloads must not block the CLI")
  assert.throws(() => run(bin, "install", "monitor"), /integrity check failed/)
  assert(!existsSync(app))
  mkdirSync(app)
  assert.throws(() => run(bin, "install", "monitor"), /No files replaced/)
  assert(existsSync(app))
  rmSync(app, { recursive: true })
  env.REINKIT_MONITOR_ARCHIVE = zip
  run("npm", "uninstall", "--offline", "--global", "--prefix", prefix, "reinkit")
  run("npm", ...install, "--global", "--prefix", prefix, "--ignore-scripts")
  assert(!existsSync(app))
  assert.equal(run(bin, "install", "monitor").trim(), app)
  console.log("Local, global, desktop CLI, reuse, uninstall, integrity and conflict checks passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
