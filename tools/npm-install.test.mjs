import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"

const root = resolve(import.meta.dirname, "..")
const { version } = JSON.parse(readFileSync(join(root, "apps/cli/package.json"), "utf8"))
const archive = join(root, "dist", `reinkit-${version}.tgz`)

async function handshake(bin, cwd, args, cua) {
  const child = spawn(bin, args, { cwd, timeout: 15000, stdio: ["pipe", "pipe", "inherit"] })
  const done = once(child, "close")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function rpc(method, params, id) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`)
    if (!id) return
    const line = await lines.next()
    assert.ok(!line.done, "MCP exited early")
    const response = JSON.parse(line.value)
    assert.equal(response.id, id)
    assert.ok(response.result, JSON.stringify(response.error))
    return response.result
  }
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-11-25" }, 1)
    assert.equal(init.serverInfo.name, "reinkit")
    await rpc("notifications/initialized", {})
    const { tools } = await rpc("tools/list", {}, 2)
    assert.ok(tools.some((tool) => tool.name === "observe"))
    if (cua) {
      assert.ok(!tools.some((tool) => tool.name === "act"))
      const result = await rpc(
        "tools/call",
        {
          name: "js",
          arguments: { targetId: "fixture", code: "return 6 * 7" },
        },
        3,
      )
      assert.equal(result.structuredContent.value, 42)
    }
    child.stdin.end()
    assert.equal((await done)[0], 0)
  } finally {
    child.kill()
  }
}

test("offline npm installation works without workspace links, scripts or development dependencies", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "reinkit consumer-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const run = (cmd, ...args) =>
    execFileSync(cmd, args, { cwd, encoding: "utf8", timeout: 60000, stdio: "pipe" })
  function install(...args) {
    run(
      "npm",
      "install",
      "--offline",
      "--cache",
      join(cwd, "cache"),
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      ...args,
      archive,
    )
  }
  writeFileSync(join(cwd, "package.json"), '{"name":"fixture","private":true,"type":"module"}')
  install()
  const path = join(cwd, "node_modules/reinkit")
  const bin = join(cwd, "node_modules/.bin/reinkit")
  assert.equal(run(bin, "--version").trim(), version)
  assert.match(run(bin, "doctor"), /Package OK/)
  assert.throws(() => run(bin, "mcp", "--stdio", "--view"), /ReinKit/)
  for (const module of ["shell", "companion"]) {
    const apk = join(root, "android", module, "build/outputs/apk/debug", `${module}-debug.apk`)
    assert.deepEqual(readFileSync(join(path, "android", `${module}.apk`)), readFileSync(apk))
  }
  const ios = join(path, "node_modules/@reinkit/ios")
  for (const file of JSON.parse(readFileSync(join(ios, "package.json"), "utf8")).files)
    assert.ok(existsSync(join(ios, file)), file)
  for (const file of ["dist/HarmonyCapture.java", "dist/harmony.mjs", "dist/web.mjs"])
    assert.ok(existsSync(join(path, file)), file)
  for (const name of ["agent", "host", "protocol"]) {
    const pkg = join(path, "node_modules/@reinkit", name)
    assert.ok(existsSync(join(pkg, "dist/index.d.ts")))
    for (const item of ["src", "test", "dist/build.tsbuildinfo"])
      assert.ok(!existsSync(join(pkg, item)))
  }
  const source = `import { AdbTransport, AndroidDevice, DeviceMcp, runtimeAssets, startAndroidShell } from "reinkit"
const adb = new AdbTransport("fixture")
const device = new AndroidDevice(adb)
const assets = runtimeAssets()
const start = () => startAndroidShell(adb, { shellApk: assets.shellApk })
if (!device || !DeviceMcp || !assets.iosSimulator || !start) throw Error("missing exports")
`
  writeFileSync(join(cwd, "consumer.ts"), source)
  run(
    process.execPath,
    join(root, "node_modules/typescript/bin/tsc"),
    "--module",
    "nodenext",
    "--strict",
    "--target",
    "es2022",
    "consumer.ts",
  )
  run(process.execPath, "consumer.js")
  await handshake(bin, cwd, ["mcp", "--stdio", "--view", "--cua", "fixture"], true)
  await handshake(bin, cwd, ["web", "--url", "https://example.test/"], false)
  const prefix = join(cwd, "global")
  install("--global", "--prefix", prefix)
  assert.match(run(join(prefix, "bin/reinkit"), "doctor"), /Package OK/)
})
