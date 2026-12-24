import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveCloudArtifacts } from "@reinkit/host"

function temporary(t) {
  const home = mkdtempSync(join(tmpdir(), "rk-monitor-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test("cloud APKs use the distribution android directory only when it has shell.apk", (t) => {
  const resources = pathToFileURL(`${temporary(t)}/ReinKit Monitor.app/Contents/Resources/`)
  const service = new URL("service/", resources)
  const android = new URL("android/", resources)
  const runtime = new URL("runtime/", resources)
  mkdirSync(runtime, { recursive: true })
  writeFileSync(new URL("shell.apk", runtime), "legacy")
  assert.equal(resolveCloudArtifacts(service).href, runtime.href)
  mkdirSync(android)
  writeFileSync(new URL("companion.apk", android), "app")
  assert.equal(resolveCloudArtifacts(service).href, runtime.href)
  writeFileSync(new URL("shell.apk", android), "shell")
  assert.equal(resolveCloudArtifacts(service).href, android.href)
})

test("Monitor startup follows CLI plugin selection and reports bad providers without device discovery", (t) => {
  const home = temporary(t)
  const options = {
    cwd: home,
    input: "",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      npm_config_offline: "true",
      npm_config_cache: join(home, "cache"),
    },
    timeout: 15000,
  }
  const cli = (...args) =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("../../../cli/dist/cli.js", import.meta.url)), "plugin", ...args],
      options,
    ).toString()
  function launch() {
    const packet = execFileSync(
      process.execPath,
      [fileURLToPath(new URL("../dist/main.js", import.meta.url))],
      options,
    )
    if (!packet.length) return
    assert.equal(packet.readUInt32BE(4), 0)
    return JSON.parse(packet.subarray(8, 8 + packet.readUInt32BE(0))).type
  }
  const source = join(home, "test plugin")
  mkdirSync(source)
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({
      name: "example-cloud",
      version: "1.0.0",
      type: "module",
      reinkit: { apiVersion: 1, id: "demo", cloudProvider: "./index.mjs" },
    }),
  )
  const file = join(source, "index.mjs")
  const marker = join(home, "loaded")
  writeFileSync(
    file,
    `
    import { writeFileSync } from "node:fs"
    writeFileSync(${JSON.stringify(marker)}, "yes")
    export function createProvider() { return { list(){}, login(){}, acquire(){}, async close(){} } }
  `,
  )
  assert.equal(launch(), undefined)
  assert(!existsSync(join(home, ".reinkit")))
  assert.match(cli("install", "./test plugin", "--disabled"), /demo disabled/)
  assert.match(cli("list"), /example-cloud@1.0.0/)
  assert.equal(launch(), undefined)
  cli("enable", "demo")
  assert(!existsSync(marker))
  assert.equal(launch(), "cloudAvailable")
  assert(existsSync(marker))
  writeFileSync(file, "export function createProvider() { return {} }")
  cli("update", "demo")
  assert.equal(launch(), "cloudWarning")
  cli("disable", "demo")
  assert.equal(launch(), undefined)
  cli("remove", "demo")
  assert.match(cli("list"), /Plugins: 0/)
})

async function* packets(output) {
  let buffer = Buffer.alloc(0)
  for await (const bytes of output) {
    buffer = Buffer.concat([buffer, bytes])
    while (buffer.length >= 8) {
      const end = 8 + buffer.readUInt32BE(0)
      assert.equal(buffer.readUInt32BE(4), 0)
      if (buffer.length < end) break
      yield JSON.parse(buffer.subarray(8, end))
      buffer = buffer.subarray(end)
    }
  }
  assert.equal(buffer.length, 0)
}

const provider = `
  import { readFileSync, writeFileSync } from "node:fs"
  export function createProvider() {
    let acquire, release
    return {
      async list({ query }) {
        const version = readFileSync(new URL("version.txt", import.meta.url), "utf8")
        if (query === "grant") setImmediate(acquire)
        if (query === "returned") setImmediate(release)
        return { items: [{serial:"A", model:"fixture", version, platform:"android", borrowed:false}], total: 1, pageSize: 1 }
      },
      async login() {},
      async acquire() {
        await new Promise(resolve => { acquire = resolve })
        return {
          owned: true, expiresAt: Date.now() + 60000, async addresses() {}, async check() {},
          async release() { await new Promise(resolve => { release = resolve }) },
        }
      },
      async close() { writeFileSync(process.env.HOME + "/closed", "closed") }
    }
  }
`

const page = {
  type: "cloudList",
  platform: "android",
  mine: false,
  query: "",
  page: 1,
  request: "page",
}

function service(t, bundled = false) {
  const home = temporary(t)
  const source = join(home, "fixture")
  mkdirSync(source)
  function fixture(version) {
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({
        name: "fixture-cloud",
        version,
        type: "module",
        reinkit: { apiVersion: 1, id: "fixture", cloudProvider: "./index.mjs" },
      }),
    )
    writeFileSync(join(source, "index.mjs"), provider)
    writeFileSync(join(source, "version.txt"), version)
  }
  fixture("1.0.0")
  let dist = fileURLToPath(new URL("../dist/", import.meta.url))
  if (bundled) {
    const copy = join(home, "service")
    cpSync(dist, copy, { recursive: true })
    dist = copy
    writeFileSync(join(dist, "package.json"), '{"type":"module"}')
    symlinkSync(
      fileURLToPath(new URL("../../../../node_modules", import.meta.url)),
      join(home, "node_modules"),
      "junction",
    )
    const bundle = join(home, "cloud-provider")
    mkdirSync(bundle)
    writeFileSync(join(bundle, "index.mjs"), provider)
    writeFileSync(join(bundle, "version.txt"), "bundled")
  }
  const child = spawn(process.execPath, [join(dist, "main.js")], {
    cwd: home,
    timeout: 20000,
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      npm_config_offline: "true",
      npm_config_cache: join(home, "cache"),
    },
  })
  t.after(() => {
    child.kill()
  })
  const done = once(child, "close")
  const stream = packets(child.stdout)
  const send = (command) => child.stdin.write(`${JSON.stringify(command)}\n`)
  async function next(type) {
    const { value } = await stream.next()
    assert.equal(value?.type, type, JSON.stringify(value))
    return value
  }
  async function available(expected) {
    assert.equal((await next("cloudAvailable")).available, expected)
  }
  async function end() {
    child.stdin.end()
    assert.equal((await stream.next()).done, true)
    assert.equal((await done)[0], 0)
  }
  return {
    home,
    fixture,
    install: { type: "pluginInstall", spec: source },
    send,
    next,
    available,
    end,
  }
}

test("plugin IPC serializes mutations, hot reloads the updated module, and isolates errors", async (t) => {
  const { fixture, install, send, next, available, end } = service(t)
  send({ type: "pluginList", request: "initial" })
  assert.deepEqual(await next("plugins"), {
    type: "plugins",
    plugins: [],
    request: "initial",
    bundledCloud: false,
    restartRequired: false,
  })
  send({ ...install, request: "install", disabled: true })
  send({ type: "pluginList", request: "refresh" })
  await available(false)
  const installed = await next("plugins")
  assert.equal(installed.request, "install")
  assert.equal(installed.plugins[0].enabled, false)
  assert.equal((await next("plugins")).request, "refresh")
  send({ type: "pluginSetEnabled", id: "fixture", enabled: true })
  await available(true)
  assert.equal((await next("plugins")).plugins[0].enabled, true)
  send(page)
  assert.equal((await next("cloudPage")).items[0].version, "1.0.0")
  fixture("2.0.0")
  send({ type: "pluginUpdate", id: "fixture" })
  await available(true)
  assert.equal((await next("plugins")).plugins[0].version, "2.0.0")
  send(page)
  assert.equal((await next("cloudPage")).items[0].version, "2.0.0")
  send({ ...install, registry: "https://user:do-not-echo@example.invalid/" })
  const failure = await next("plugins")
  assert.match(failure.message, /仓库地址/)
  assert(!JSON.stringify(failure).includes("do-not-echo"))
  send({ type: "pluginSetEnabled", id: "fixture", enabled: false })
  await available(false)
  assert.equal((await next("plugins")).restartRequired, false)
  send({ type: "pluginRemove", id: "fixture" })
  await available(false)
  assert.deepEqual((await next("plugins")).plugins, [])
  await end()
})

test("a pending grant, active tile and in-flight return preserve the running provider and its files", async (t) => {
  const { home, fixture, install, send, next, available, end } = service(t)
  const closed = join(home, "closed")
  send(install)
  await available(true)
  await next("plugins")
  send(page)
  await next("cloudPage")
  send({ type: "cloudAdd", serial: "A", request: "page" })
  send({ type: "pluginSetEnabled", id: "fixture", enabled: false })
  assert.equal((await next("plugins")).restartRequired, true)
  send({ ...page, query: "grant" })
  await next("cloudPage")
  assert.equal((await next("devices")).devices.length, 1)
  const { serial } = await next("cloudAdded")
  fixture("2.0.0")
  send({ type: "pluginUpdate" })
  const updated = await next("plugins")
  assert.equal(updated.restartRequired, true)
  assert.equal(updated.plugins[0].version, "2.0.0")
  send(page)
  assert.equal((await next("cloudPage")).items[0].version, "1.0.0")
  send({ type: "cloudRelease", serial })
  assert.equal((await next("devices")).devices.length, 0)
  send({ type: "pluginRemove", id: "fixture" })
  const removed = await next("plugins")
  assert.equal(removed.restartRequired, true)
  assert.deepEqual(removed.plugins, [])
  send({ type: "pluginList" })
  assert.equal((await next("plugins")).restartRequired, true)
  assert(!existsSync(closed))
  send({ ...page, query: "returned" })
  assert.equal((await next("cloudPage")).items[0].version, "1.0.0")
  await end()
  assert(existsSync(closed))
  assert(!existsSync(join(home, ".reinkit/plugins/fixture")))
})

test("deferred cleanup never removes a replacement installed under the same id", async (t) => {
  const { home, fixture, install, send, next, available, end } = service(t)
  const file = join(home, ".reinkit/plugins/fixture/node_modules/fixture-cloud/version.txt")
  send(install)
  await available(true)
  await next("plugins")
  const original = realpathSync(file)
  send(page)
  await next("cloudPage")
  send({ type: "cloudAdd", serial: "A", request: "page" })
  send({ ...page, query: "grant" })
  await next("cloudPage")
  await next("devices")
  await next("cloudAdded")
  send({ type: "pluginRemove", id: "fixture" })
  assert.equal((await next("plugins")).restartRequired, true)
  fixture("3.0.0")
  send(install)
  assert.equal((await next("plugins")).restartRequired, true)
  assert.equal(readFileSync(original, "utf8"), "1.0.0")
  await end()
  assert(!existsSync(original))
  assert.equal(readFileSync(file, "utf8"), "3.0.0")
})

test("bundled startup sends only the legacy handshake before cloudPage and never swaps providers", async (t) => {
  const { home, install, send, next, end } = service(t, true)
  send(page)
  assert.deepEqual(await next("cloudAvailable"), { type: "cloudAvailable" })
  assert.equal((await next("cloudPage")).items[0].version, "bundled")
  send(install)
  const saved = await next("plugins")
  assert.equal(saved.bundledCloud, true)
  assert.equal(saved.restartRequired, false)
  assert.equal(saved.plugins[0].enabled, true)
  assert(!existsSync(join(home, "closed")))
  send(page)
  assert.equal((await next("cloudPage")).items[0].version, "bundled")
  await end()
})

test("a provider throwing during reload is redacted and can be disabled without restarting", async (t) => {
  const { install, send, next, available, end } = service(t)
  writeFileSync(join(install.spec, "index.mjs"), 'throw new Error("sensitive test detail")')
  send(install)
  await available(false)
  const event = await next("plugins")
  assert.match(event.message, /加载失败/)
  assert(!event.message.includes("sensitive"))
  send({ type: "pluginSetEnabled", id: "fixture", enabled: false })
  await available(false)
  assert.equal((await next("plugins")).message, undefined)
  await end()
})
