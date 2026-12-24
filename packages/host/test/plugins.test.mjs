import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import {
  installPlugin,
  listPlugins,
  loadConfiguredCloudProvider,
  removePlugin,
  setPluginEnabled,
  updatePlugins,
} from "@reinkit/host"

const name = "@example/test-cloud"
const entry = `node_modules/${name}/lib/provider.js`
const manifest = { apiVersion: 1, id: "test-1", cloudProvider: "./lib/provider.js" }

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "rk plugins-"))
  const env = { ...process.env }
  const vars = {
    HOME: home,
    USERPROFILE: home,
    npm_config_offline: "true",
    npm_config_cache: join(home, "cache"),
  }
  Object.assign(process.env, vars)
  t.after(() => {
    for (const key of Object.keys(vars)) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
    rmSync(home, { recursive: true, force: true })
  })
  const root = join(home, ".reinkit")
  const dir = join(root, "plugins")
  const config = join(root, "config/plugins.json")
  const read = () => JSON.parse(readFileSync(config, "utf8"))
  const source = join(home, "source")
  mkdirSync(join(source, "lib"), { recursive: true })
  function fixture(reinkit = manifest, version = "1.2.3") {
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({
        name,
        version,
        type: "module",
        reinkit,
        scripts: { install: "exit 1", prepare: "exit 1" },
      }),
    )
    writeFileSync(
      join(source, "lib/provider.js"),
      `export function createProvider() { return { version: "${version}", list(){}, login(){}, acquire(){}, close(){} } }`,
    )
    return source
  }
  return { home, root, dir, config, read, fixture, source: fixture() }
}

test("local installs are isolated snapshots, atomic updates preserve state and remove cleans up", async (t) => {
  const { home, root, dir, source, fixture, config, read } = setup(t)
  assert.deepEqual(listPlugins(), [])
  assert.equal(await loadConfiguredCloudProvider(), undefined)
  assert(!existsSync(root))
  const plugin = await installPlugin(source)
  const id = plugin.id
  assert.deepEqual(plugin, {
    id: "test-1",
    package: name,
    entry,
    apiVersion: 1,
    capabilities: ["cloudProvider"],
    enabled: true,
    source: { local: source },
    version: "1.2.3",
    installedAt: plugin.installedAt,
  })
  assert.equal(new Date(plugin.installedAt).toISOString(), plugin.installedAt)
  assert.deepEqual(read(), { version: 1, plugins: { [id]: plugin } })
  const folder = join(dir, id)
  if (process.platform !== "win32") {
    for (const d of [root, join(root, "config"), dir, folder])
      assert.equal(lstatSync(d).mode & 0o777, 0o700)
    assert.equal(lstatSync(config).mode & 0o777, 0o600)
  }
  assert(!existsSync(join(home, ".npmrc")))
  const original = realpathSync(join(folder, entry))
  assert(original.startsWith(realpathSync(folder)))
  fixture(manifest, "2.0.0")
  assert.equal((await loadConfiguredCloudProvider()).version, "1.2.3")
  setPluginEnabled(id, false)
  assert.equal(await loadConfiguredCloudProvider(), undefined)
  assert.equal((await updatePlugins(id))[0].enabled, false)
  assert(!existsSync(original))
  assert.equal((await installPlugin(source)).enabled, false)
  setPluginEnabled(id, true)
  assert.equal((await installPlugin(source, { disabled: true })).enabled, true)
  assert.equal((await loadConfiguredCloudProvider()).version, "2.0.0")
  assert.throws(() => removePlugin("../test-1"), /plugin id/)
  removePlugin(id)
  assert.deepEqual(read(), { version: 1, plugins: {} })
  assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(await updatePlugins(), [])
  await assert.rejects(updatePlugins(id), /not installed/)
})

test("tgz and directory with the same package name can coexist but only one can be enabled", async (t) => {
  const { home, source, fixture, config, read, dir } = setup(t)
  const [packed] = JSON.parse(
    execFileSync(
      "npm",
      ["pack", "--json", "--offline", "--ignore-scripts", "--pack-destination", home],
      { cwd: source },
    ),
  )
  const archive = join(home, packed.filename)
  const first = await installPlugin(archive)
  assert.deepEqual(first.source, { local: archive })
  fixture({ ...manifest, id: "second" }, "2.1.0-beta.1")
  await assert.rejects(installPlugin(source), /disable test-1/)
  assert.deepEqual(readdirSync(dir), [first.id])
  await installPlugin(source, { disabled: true })
  assert.throws(() => setPluginEnabled("second", true), /disable test-1/)
  setPluginEnabled(first.id, false)
  setPluginEnabled("second", true)
  const updates = await updatePlugins()
  assert.deepEqual(
    updates.map((p) => [p.version, p.enabled]),
    [
      ["1.2.3", false],
      ["2.1.0-beta.1", true],
    ],
  )
  const data = read()
  data.plugins[first.id].enabled = true
  writeFileSync(config, JSON.stringify(data))
  await assert.rejects(loadConfiguredCloudProvider(), /Multiple cloudProvider/)
  setPluginEnabled("second", false)
  assert.equal((await loadConfiguredCloudProvider()).version, "1.2.3")
  rmSync(archive)
  fixture({ ...manifest, id: "second" }, "2.2.0")
  await assert.rejects(updatePlugins(), /test-1/)
  assert.equal(read().plugins.second.version, "2.2.0")
  assert.equal((await loadConfiguredCloudProvider()).version, "1.2.3")
})

test("incompatible manifests, invalid ids and unsafe paths never publish or overwrite the old tree", async (t) => {
  const { dir, fixture, source, read } = setup(t)
  const { id } = await installPlugin(source)
  const before = read()
  const previous = realpathSync(join(dir, id, entry))
  for (const [value, error] of [
    [null, /manifest/],
    [{ ...manifest, apiVersion: "1" }, /apiVersion/],
    [{ ...manifest, apiVersion: 2 }, /apiVersion/],
    [{ ...manifest, id: "../bad" }, /plugin id/],
    [{ ...manifest, id: "a".repeat(65) }, /plugin id/],
    [{ ...manifest, id: "different" }, /id or installation changed/],
    [{ ...manifest, cloudProvider: "lib/../lib/provider.js" }, /relative/],
    [{ ...manifest, cloudProvider: "/outside.mjs" }, /relative/],
    [{ ...manifest, cloudProvider: "./lib/provider.cjs" }, /relative/],
  ]) {
    fixture(value)
    await assert.rejects(updatePlugins(id), error)
  }
  rmSync(join(source, "package.json"))
  await assert.rejects(updatePlugins(id), /npm install failed/)
  assert.deepEqual(read(), before)
  assert.deepEqual(readdirSync(dir), [id])
  assert.equal(realpathSync(join(dir, id, entry)), previous)
  assert.equal((await loadConfiguredCloudProvider()).version, "1.2.3")
})

test("config commit failure rolls back a published update and removal", async (t) => {
  const { source, dir, fixture, config, read } = setup(t)
  const { id } = await installPlugin(source)
  const before = read()
  const previous = readdirSync(join(dir, id))
  fixture(manifest, "3.0.0")
  const rename = fs.renameSync
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === config) throw new Error("simulated write failure")
    rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(updatePlugins(id), /simulated write failure/)
    assert.throws(() => removePlugin(id), /simulated write failure/)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(read(), before)
  assert.deepEqual(readdirSync(dir), [id])
  assert.deepEqual(readdirSync(join(dir, id)), previous)
  assert.equal((await loadConfiguredCloudProvider()).version, "1.2.3")
})

test(
  "bundled providers take priority, external loading revalidates paths, metadata and permissions",
  { skip: process.platform === "win32" },
  async (t) => {
    const { dir, root, home, source, config, read } = setup(t)
    const { id } = await installPlugin(source)
    const folder = join(dir, id)
    const file = join(folder, entry)
    const bundled = join(home, "bundled.mjs")
    assert.equal((await loadConfiguredCloudProvider(pathToFileURL(bundled))).version, "1.2.3")
    for (const path of [root, join(root, "config"), dir, folder, config]) {
      chmodSync(path, 0o755)
      await assert.rejects(loadConfiguredCloudProvider(), /Private/)
      chmodSync(path, path === config ? 0o600 : 0o700)
    }
    const data = read()
    writeFileSync(config, JSON.stringify({ ...data, version: 2 }))
    await assert.rejects(loadConfiguredCloudProvider(), /plugins.json/)
    const plugin = data.plugins[id]
    plugin.entry = "../escape.mjs"
    writeFileSync(config, JSON.stringify(data))
    await assert.rejects(loadConfiguredCloudProvider(), /relative/)
    plugin.entry = entry
    writeFileSync(config, JSON.stringify(data))
    writeFileSync(bundled, "export function createProvider() { return { bundled: true } }")
    renameSync(folder, join(home, "redirect"))
    symlinkSync(join(home, "redirect"), folder)
    await assert.rejects(loadConfiguredCloudProvider(), /Private/)
    rmSync(folder)
    renameSync(join(home, "redirect"), folder)
    rmSync(file)
    symlinkSync(bundled, file)
    await assert.rejects(loadConfiguredCloudProvider(), /escapes/)
    assert.deepEqual(await loadConfiguredCloudProvider(pathToFileURL(bundled)), { bundled: true })
    rmSync(join(source, "lib/provider.js"))
    symlinkSync(bundled, join(source, "lib/provider.js"))
    await assert.rejects(installPlugin(source), /ENOENT|escapes|npm install failed/)
  },
)

test("reject non-registry specs and credentials without persisting them", async (t) => {
  const { source, config } = setup(t)
  for (const registry of [
    "file:///tmp",
    "https://user:pass@example.invalid",
    "https://example.invalid/?token=x",
    "invalid",
  ])
    await assert.rejects(installPlugin(source, { registry }), /registry must/)
  for (const spec of [
    "--global",
    "https://example.invalid/a",
    "https://example.invalid/a.tgz",
    "git+ssh://example.invalid/repo",
    "some/repo",
  ])
    await assert.rejects(installPlugin(spec), /plugin spec|package name/)
  assert(!existsSync(config))
})

test(
  "registry updates reuse the exact source and reject a staged link to a sibling dependency",
  { skip: process.platform === "win32" },
  async (t) => {
    const { home, source, dir, read } = setup(t)
    const path = process.env.PATH
    process.env.PATH = `${home}${delimiter}${path}`
    t.after(() => {
      process.env.PATH = path
    })
    // Simulate npm's on-disk result without contacting any registry.
    writeFileSync(
      join(home, "npm"),
      `#!/usr/bin/env node
    const fs = require("node:fs")
    const home = process.env.HOME
    fs.appendFileSync(home + "/calls", JSON.stringify(process.argv.slice(2)) + "\\n")
    fs.writeFileSync("package.json", JSON.stringify({ dependencies: { "${name}": "latest" } }))
    fs.cpSync(home + "/source", "node_modules/${name}", { recursive: true, verbatimSymlinks: true })
    fs.writeFileSync("node_modules/other.js", "throw new Error('never load')")
  `,
      { mode: 0o700 },
    )
    const spec = `${name}@latest`
    const registry = "https://registry.example.org/packages/"
    const { id } = await installPlugin(spec, { registry })
    assert.deepEqual(read().plugins[id].source, { spec, registry })
    await updatePlugins(id)
    const calls = readFileSync(join(home, "calls"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.equal(calls.length, 2)
    for (const args of calls) {
      assert.equal(args[0], "install")
      assert.equal(args.at(-1), spec)
      assert.equal(args[args.indexOf("--registry") + 1], registry)
      for (const flag of [
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-bin-links",
        "--omit=dev",
        "--install-links",
      ])
        assert(args.includes(flag))
    }
    const before = read()
    const file = join(source, "lib/provider.js")
    rmSync(file)
    symlinkSync("../../../other.js", file)
    await assert.rejects(updatePlugins(id), /escapes/)
    assert.deepEqual(read(), before)
    assert.deepEqual(readdirSync(dir), [id])
  },
)
