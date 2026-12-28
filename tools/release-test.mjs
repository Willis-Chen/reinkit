// Exercise package and desktop installation under an isolated HOME, even on CI.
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
const repo = process.argv[3]
const autoInstall = process.argv[4] === "auto"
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
if (!autoInstall) delete env.REINKIT_MONITOR_ARCHIVE
delete env.PACKAGE
delete env.REINKIT_HARMONY_CACHE
const run = (cmd, ...args) =>
  execFileSync(cmd, args, { cwd: home, encoding: "utf8", env, stdio: "pipe", timeout: 120000 })
try {
  const install = ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts=false", tgz]
  writeFileSync(join(home, "package.json"), '{"private":true}')
  run("npm", ...install)
  assert(!existsSync(app), "Local SDK install must not touch the desktop")
  const pkg = join(home, "node_modules/reinkit")
  const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"))
  assert.equal(manifest.name, "reinkit")
  assert.equal(manifest.version, version)
  assert.equal(manifest.repository.url, "git+https://github.com/Willis-Chen/reinkit.git")
  assert.equal(manifest.private, process.argv[5] !== "npm")
  const { reinkitMonitor, scripts } = manifest
  assert.equal(reinkitMonitor.repo, repo)
  assert.equal(!!scripts?.postinstall, autoInstall)
  assert(!existsSync(join(pkg, "monitor.zip")))
  // Change only the simulated availability of the asset, not the installed package.
  run(
    process.execPath,
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict"
    import { createReadStream } from "node:fs"
    delete process.env.REINKIT_MONITOR_ARCHIVE
    delete process.env.REINKIT_OFFLINE
    delete process.env.npm_config_offline
    process.env.GH_TOKEN = process.env.GITHUB_TOKEN = "test-only"
    let attempts = 0
    globalThis.fetch = async (url, init) => {
      attempts++
      assert.equal(url, "https://github.com/${repo}/releases/download/v${version}/ReinKit-Monitor-${version}-${process.arch}.zip")
      const request = new Request(url, init)
      assert.equal(request.credentials, "omit")
      assert(!request.headers.has("authorization") && !request.headers.has("cookie"))
      if (attempts === 1) return new Response(null, { status: 404 })
      const response = new Response(createReadStream(process.argv[1]))
      return Object.defineProperty(response, "url", { value: url })
    }
    const { installMonitor } = await import("./node_modules/reinkit/dist/monitor.js")
    await assert.rejects(installMonitor(), /HTTP 404.*reinkit install monitor <path-to-zip>/)
    assert.equal(attempts, 1)
    await installMonitor()
    assert.equal(attempts, 2)
  `,
    zip,
  )
  assert(existsSync(app))
  rmSync(app, { recursive: true })
  console.log("Anonymous 404 and subsequent install from the same release URL passed.")
  const bin = join(prefix, "bin/reinkit")
  run("npm", ...install, "--global", "--prefix", prefix)
  if (!autoInstall) {
    assert(!existsSync(app), "A private Release must not auto-install Monitor")
    assert.match(run(bin, "doctor"), /Package OK/)
    assert.throws(() => run(bin, "install", "monitor"), /reinkit install monitor <path-to-zip>/)
    assert(!existsSync(app))
    assert.equal(run(bin, "install", "monitor", zip).trim(), app)
    console.log("CLI-only global install and explicit local Monitor ZIP passed.")
  }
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
