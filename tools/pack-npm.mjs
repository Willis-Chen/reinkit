import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"))
const lock = read("package-lock.json").packages
const app = read("apps/cli/package.json")
const output = process.env.REINKIT_PACK_DIR || join(root, "dist")
const release = process.argv.includes("--release")
const monitor = process.argv.includes("--monitor")
  ? JSON.parse(readFileSync(join(output, "monitor.json"), "utf8"))
  : undefined
const stage = mkdtempSync(join(tmpdir(), "reinkit-pack-"))

function pack(cwd, ...args) {
  const stdout = execFileSync("npm", ["pack", "--json", "--ignore-scripts", ...args], {
    cwd,
    encoding: "utf8",
  })
  return JSON.parse(stdout)
}

try {
  // npm never bundles workspace symlinks. Materialize exactly the files npm
  // would ship for each private package, away from the checkout's node_modules.
  const workspaces = pack(root, "--workspaces", "--dry-run")
  function copyWorkspace(name, source, target) {
    const pkg = workspaces.find((p) => p.name === name)
    for (const { path } of pkg.files) {
      if (path.startsWith("dist/")) {
        // Incremental builds can leave output from deleted or renamed sources.
        const input = path.slice(5).replace(/\.(js|d\.ts)$/, ".ts")
        if (!input.endsWith(".ts") || !existsSync(join(root, source, "src", input))) continue
      }
      if (path.startsWith("src/") && !path.endsWith(".mjs")) continue
      cpSync(join(root, source, path), join(target, path))
    }
  }
  const installed = new Set()
  function bundle(name) {
    if (installed.has(name)) return
    installed.add(name)
    const key = `node_modules/${name}`
    const entry = lock[key]
    assert(entry, `Expected a locked dependency at ${key}`)
    const target = join(stage, key)
    const source = entry.link ? entry.resolved : key
    const manifest = read(`${source}/package.json`)
    assert.equal(manifest.version, lock[source].version, `Run make init to refresh ${name}`)
    if (entry.link) {
      copyWorkspace(name, source, target)
    } else {
      cpSync(join(root, source), target, {
        recursive: true,
        filter: (file) => !file.endsWith(".tsbuildinfo"),
      })
    }
    for (const dep of Object.keys(manifest.dependencies ?? {})) bundle(dep)
  }
  for (const name of Object.keys(app.dependencies)) bundle(name)

  const { engines, name } = read("package.json")
  copyWorkspace(app.name, "apps/cli", stage)
  const manifest = {
    ...app,
    name,
    engines,
    private: !process.argv.includes("--publishable"),
    scripts:
      monitor?.repo && process.argv.includes("--auto-monitor")
        ? { postinstall: "node dist/postinstall.js" }
        : undefined,
    reinkitMonitor: monitor,
    bin: { reinkit: "./dist/cli.js" },
    bundleDependencies: true,
  }
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2))
  cpSync(join(root, "web/mcp.mjs"), join(stage, "dist/web.mjs"))
  cpSync(join(root, "harmony/cli.mjs"), join(stage, "dist/harmony.mjs"))
  cpSync(join(root, "harmony/HarmonyCapture.java"), join(stage, "dist/HarmonyCapture.java"))
  for (const module of ["shell", "companion"]) {
    cpSync(
      release
        ? join(output, `${module}.apk`)
        : join(root, "android", module, "build/outputs/apk/debug", `${module}-debug.apk`),
      join(stage, "android", `${module}.apk`),
    )
  }
  mkdirSync(output, { recursive: true })
  const [result] = pack(stage, "--pack-destination", output)
  assert(
    !result.files.some(({ path }) =>
      /(?:^|\/)(?:[^/]*\.app\/|[^/]*monitor[^/]*\.(zip|dmg)$|\.npmrc$|\.env(?:\.|$)|[^/]*\.(keystore|jks|p12|pfx|key|pem)$)/i.test(
        path,
      ),
    ),
    "Desktop bundles and credentials must stay out of the npm package",
  )
  assert.deepEqual(new Set(result.bundled), installed)
  console.log(join(output, result.filename))
} finally {
  rmSync(stage, { recursive: true, force: true })
}
