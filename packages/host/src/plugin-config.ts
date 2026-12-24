import { lstatSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { isAbsolute, join, posix, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { checkPrivateDirectory, reinkitDirectory } from "./storage.js"

export type PluginSource = ({ spec: string } | { local: string }) & { registry?: string }

export type InstalledPlugin = {
  id: string
  package: string
  version: string
  apiVersion: 1
  capabilities: ["cloudProvider"]
  entry: string
  enabled: boolean
  source: PluginSource
  installedAt: string
}

// A running provider may still lazily import dependencies from its original tree.
// Pin files only in the process managing both the provider and its installation.
const active = new Map<string, { users: number; retired: Set<string>; remove?: () => void }>()

export function pluginFiles(dir: string) {
  return active.get(dir)
}

export function holdPluginFiles(id: string) {
  const dir = join(reinkitDirectory("plugins"), id)
  const files = active.get(dir) ?? { users: 0, retired: new Set<string>() }
  active.set(dir, files)
  files.users++
  let released = false
  return () => {
    if (released) return
    released = true
    if (--files.users) return
    active.delete(dir)
    if (join(reinkitDirectory("plugins"), id) !== dir || !checkPrivateDirectory(dir)) return
    files.remove?.()
    for (const path of files.retired) rmSync(path, { recursive: true, force: true })
  }
}

export function checkId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
    throw new Error("Invalid ReinKit plugin id")
}

function checkApi(version: unknown) {
  if (version !== 1) throw new Error("Unsupported ReinKit plugin apiVersion (expected 1)")
}

function checkName(name: unknown): asserts name is string {
  if (
    typeof name !== "string" ||
    !/^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i.test(name)
  )
    throw new Error("Invalid plugin package name")
}

function checkVersion(version: unknown): asserts version is string {
  const semver =
    /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i
  const match = typeof version === "string" && semver.exec(version)
  if (!match || match[1]?.split(".").some((part) => /^0\d+$/.test(part)))
    throw new Error("Invalid plugin package version")
}

export function checkSource(source: PluginSource) {
  if (!source || typeof source !== "object") throw new Error("Invalid plugin source")
  const { registry } = source
  if (registry !== undefined) {
    const url = typeof registry === "string" && URL.parse(registry)
    if (
      !url ||
      !/^https?:\/\/[^/@]+(?:\/|$)/i.test(registry) ||
      url.username ||
      url.password ||
      /[?#\\\s]/.test(registry)
    )
      throw new Error(
        "Plugin registry must be an HTTP(S) URL without credentials, query or fragment",
      )
  }
  if ("local" in source) {
    if ("spec" in source || typeof source.local !== "string" || !isAbsolute(source.local))
      throw new Error("Invalid local plugin path")
    return
  }
  const { spec } = source
  if (typeof spec !== "string" || spec.startsWith("-")) throw new Error("Invalid plugin spec")
  const at = spec.indexOf("@", 1)
  checkName(at < 0 ? spec : spec.slice(0, at))
  if (at >= 0 && !/^[a-z0-9.*+~^<>=| -]+$/i.test(spec.slice(at + 1)))
    throw new Error("Expected an npm package spec, directory or .tgz")
}

function checkEntry(path: unknown): asserts path is string {
  if (
    typeof path !== "string" ||
    !/\.m?js$/.test(path) ||
    path.startsWith("/") ||
    /[\\:\0]/.test(path) ||
    path.split("/").includes("..")
  )
    throw new Error("Expected a relative cloudProvider .mjs or .js entry inside the plugin package")
}

export function configPath(create = false) {
  return join(reinkitDirectory("config", { create }), "plugins.json")
}

// No mkdir, npm invocation or module evaluation on the list/doctor path.
export function readPlugins(): Map<string, InstalledPlugin> {
  const path = configPath()
  reinkitDirectory("plugins")
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return new Map()
  if (
    !info.isFile() ||
    (process.platform !== "win32" &&
      (info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600))
  )
    throw new Error("Private plugins.json (0600) required")
  const contents = readFileSync(path, "utf8")
  let config: { version: number; plugins: Record<string, InstalledPlugin> }
  try {
    config = JSON.parse(contents)
  } catch {
    throw new Error("Invalid JSON in plugins.json")
  }
  if (
    config?.version !== 1 ||
    !config.plugins ||
    typeof config.plugins !== "object" ||
    Array.isArray(config.plugins)
  )
    throw new Error("Unsupported plugins.json (expected version 1)")
  const plugins = new Map<string, InstalledPlugin>()
  for (const [id, plugin] of Object.entries<InstalledPlugin>(config.plugins)) {
    checkId(id)
    checkApi(plugin?.apiVersion)
    checkName(plugin.package)
    checkVersion(plugin.version)
    checkEntry(plugin.entry)
    checkSource(plugin.source)
    if (
      plugin.id !== id ||
      typeof plugin.enabled !== "boolean" ||
      !Array.isArray(plugin.capabilities) ||
      plugin.capabilities.length !== 1 ||
      plugin.capabilities[0] !== "cloudProvider" ||
      !plugin.entry.startsWith(`node_modules/${plugin.package}/`) ||
      typeof plugin.installedAt !== "string" ||
      !Number.isFinite(Date.parse(plugin.installedAt))
    )
      throw new Error("Invalid plugin record in plugins.json")
    plugins.set(id, plugin)
  }
  return plugins
}

function inside(dir: string, path: string) {
  const real = realpathSync(path)
  if (!real.startsWith(dir + sep))
    throw new Error("Plugin path escapes its package or installation")
  return real
}

// Resolve from the validated package name, never directly from the config's entry.
export function inspectPlugin(dir: string, name: string) {
  checkName(name)
  checkPrivateDirectory(dir)
  const root = realpathSync(dir)
  const modules = inside(root, join(root, "node_modules"))
  const pkg = join(modules, name)
  if (realpathSync(pkg) !== pkg) throw new Error("Plugin package must not be redirected")
  const manifest = JSON.parse(readFileSync(inside(pkg, join(pkg, "package.json")), "utf8"))
  if (manifest?.name !== name || manifest.type !== "module" || !manifest.reinkit)
    throw new Error("Expected an ESM plugin package with a reinkit manifest")
  const { apiVersion, id, cloudProvider } = manifest.reinkit
  checkApi(apiVersion)
  checkId(id)
  checkVersion(manifest.version)
  checkEntry(cloudProvider)
  const relative = posix.normalize(cloudProvider)
  const file = inside(pkg, join(pkg, relative))
  checkEntry(
    file
      .slice(pkg.length + 1)
      .split(sep)
      .join("/"),
  )
  if (!statSync(file).isFile()) throw new Error("Plugin entry must be a file")
  return {
    id,
    package: name,
    version: manifest.version,
    entry: `node_modules/${name}/${relative}`,
    url: pathToFileURL(file),
  }
}

export function installedEntry(plugin: InstalledPlugin) {
  const dir = join(reinkitDirectory("plugins"), plugin.id)
  const actual = inspectPlugin(dir, plugin.package)
  if (actual.id !== plugin.id || actual.version !== plugin.version || actual.entry !== plugin.entry)
    throw new Error("Installed plugin does not match plugins.json")
  return actual.url
}
