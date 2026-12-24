import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import {
  checkId,
  checkSource,
  configPath,
  type InstalledPlugin,
  inspectPlugin,
  installedEntry,
  type PluginSource,
  pluginFiles,
  readPlugins,
} from "./plugin-config.js"
import { checkPrivateDirectory, reinkitDirectory } from "./storage.js"

export type { InstalledPlugin, PluginSource } from "./plugin-config.js"

export function listPlugins(): InstalledPlugin[] {
  return [...readPlugins().values()]
}

function find(plugins: Map<string, InstalledPlugin>, id: string) {
  checkId(id)
  const plugin = plugins.get(id)
  if (!plugin) throw new Error(`Plugin ${id} is not installed`)
  return plugin
}

function checkConflict(plugins: Map<string, InstalledPlugin>, id: string) {
  for (const other of plugins.values()) {
    if (other.enabled && other.id !== id)
      throw new Error(
        `cloudProvider already enabled. Run reinkit plugin disable ${other.id} first.`,
      )
  }
}

// Only serialize the short read-modify-publish step, never the npm download.
function change<T>(edit: (plugins: Map<string, InstalledPlugin>, save: () => void) => T): T {
  const path = configPath(true)
  const lock = `${path}.lock`
  mkdirSync(lock, { mode: 0o700 })
  const temp = join(lock, "plugins.json")
  try {
    const plugins = readPlugins()
    return edit(plugins, () => {
      const config = { version: 1, plugins: Object.fromEntries(plugins) }
      writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" })
      renameSync(temp, path)
    })
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

export function setPluginEnabled(id: string, enabled: boolean): InstalledPlugin {
  return change((plugins, save) => {
    const plugin = find(plugins, id)
    if (enabled) {
      checkConflict(plugins, id)
      installedEntry(plugin)
    }
    plugin.enabled = enabled
    save()
    return plugin
  })
}

export function removePlugin(id: string): void {
  change((plugins, save) => {
    find(plugins, id)
    const dir = join(reinkitDirectory("plugins"), id)
    const present = checkPrivateDirectory(dir)
    const active = pluginFiles(dir)
    if (active) {
      plugins.delete(id)
      save()
      // Re-check under the writer lock in case the id was installed again before close.
      active.remove = () =>
        change((current) => {
          if (!current.has(id)) rmSync(dir, { recursive: true, force: true })
        })
      return
    }
    const trash = `${dir}.removed-${randomUUID()}`
    if (present) renameSync(dir, trash)
    try {
      plugins.delete(id)
      save()
    } catch (error) {
      if (present) renameSync(trash, dir)
      throw error
    }
    if (present) rmSync(trash, { recursive: true })
  })
}

// A rename cannot overwrite a non-empty directory. Keep each complete npm tree
// inside <id> and atomically switch its node_modules link, including on rollback.
function publish(stage: string, plugin: InstalledPlugin, save: () => void) {
  const dir = join(dirname(stage), plugin.id)
  const fresh = !checkPrivateDirectory(dir)
  const tree = join(dir, basename(stage))
  const link = join(dir, "node_modules")
  const next = join(dir, `.next-${randomUUID()}`)
  const old = lstatSync(link, { throwIfNoEntry: false }) && readlinkSync(link)
  const previous = old && dirname(resolve(dir, old))
  if (
    previous &&
    (dirname(previous) !== dir || !/^\.install-[a-zA-Z0-9]{6}$/.test(basename(previous)))
  )
    throw new Error("Invalid plugin installation link")
  function switchTo(target: string) {
    symlinkSync(target, next, "junction")
    renameSync(next, link)
  }
  if (fresh) mkdirSync(dir, { mode: 0o700 })
  try {
    renameSync(stage, tree)
    switchTo(join(tree, "node_modules"))
    try {
      installedEntry(plugin)
      save()
    } catch (error) {
      if (old) switchTo(old)
      else rmSync(link)
      throw error
    }
  } catch (error) {
    rmSync(next, { force: true })
    rmSync(tree, { recursive: true, force: true })
    if (fresh) rmdirSync(dir)
    throw error
  }
  if (previous) {
    const active = pluginFiles(dir)
    if (active) active.retired.add(previous)
    else rmSync(previous, { recursive: true, force: true })
  }
}

async function stagePackage(stage: string, source: PluginSource) {
  const spec = "local" in source ? source.local : source.spec
  if ("local" in source) {
    const info = statSync(spec)
    if (!info.isDirectory() && !(info.isFile() && spec.endsWith(".tgz")))
      throw new Error("Expected a local plugin directory or .tgz")
  }
  const manifest = join(stage, "package.json")
  writeFileSync(manifest, '{"private":true}')
  const args = [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--no-bin-links",
    "--omit=dev",
    "--install-links",
    "--global=false",
    "--workspaces=false",
    "--save",
    "--save-prod",
    "--prefix",
    stage,
    ...(source.registry ? ["--registry", source.registry] : []),
    "--",
    spec,
  ]
  try {
    await promisify(execFile)("npm", args, { cwd: stage })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error("Plugin installation requires npm on PATH")
    // npm stderr can contain authentication details from the user's registry.
    throw new Error("npm install failed. Check the package, registry and npm access.")
  }
  const names = Object.keys(JSON.parse(readFileSync(manifest, "utf8")).dependencies ?? {})
  if (names.length !== 1 || !names[0]) throw new Error("Expected one installed plugin package")
  return inspectPlugin(stage, names[0])
}

async function install(source: PluginSource, disabled: boolean, updating?: InstalledPlugin) {
  checkSource(source)
  const stage = mkdtempSync(join(reinkitDirectory("plugins", { create: true }), ".install-"))
  try {
    const { id, package: name, version, entry } = await stagePackage(stage, source)
    return change((plugins, save) => {
      const prior = plugins.get(id)
      if (updating && (id !== updating.id || prior?.installedAt !== updating.installedAt))
        throw new Error("Plugin id or installation changed during update")
      const enabled = prior?.enabled ?? !disabled
      if (enabled) checkConflict(plugins, id)
      const plugin: InstalledPlugin = {
        id,
        package: name,
        version,
        apiVersion: 1,
        capabilities: ["cloudProvider"],
        entry,
        enabled,
        source,
        installedAt: new Date().toISOString(),
      }
      plugins.set(id, plugin)
      publish(stage, plugin, save)
      return plugin
    })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

export async function installPlugin(
  spec: string,
  options: { registry?: string; disabled?: boolean } = {},
): Promise<InstalledPlugin> {
  const local = existsSync(spec) || (spec.endsWith(".tgz") && !spec.includes("://"))
  const source: PluginSource = local ? { local: resolve(spec) } : { spec }
  if (options.registry !== undefined) source.registry = options.registry
  return install(source, options.disabled ?? false)
}

export async function updatePlugins(id?: string): Promise<InstalledPlugin[]> {
  const plugins = readPlugins()
  if (id !== undefined) {
    const plugin = find(plugins, id)
    return [await install(plugin.source, false, plugin)]
  }
  const updated: InstalledPlugin[] = []
  const errors: string[] = []
  for (const plugin of plugins.values()) {
    try {
      updated.push(await install(plugin.source, false, plugin))
    } catch (error) {
      errors.push(`${plugin.id}: ${(error as Error).message}`)
    }
  }
  if (errors.length) throw new Error(`Plugin update failed for ${errors.join(", ")}`)
  return updated
}
