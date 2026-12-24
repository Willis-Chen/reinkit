import {
  type CloudProvider,
  hasBundledCloudProvider,
  type InstalledPlugin,
  installPlugin,
  listPlugins,
  loadConfiguredCloudProvider,
  removePlugin,
  setPluginEnabled,
  updatePlugins,
} from "@reinkit/host"
import type { CloudWall } from "./cloud.js"
import type { Send } from "./video.js"

export type PluginCommand = { request?: string } & (
  | { type: "pluginList" }
  | { type: "pluginInstall"; spec: string; registry?: string; disabled?: boolean }
  | { type: "pluginUpdate"; id?: string }
  | { type: "pluginSetEnabled"; id: string; enabled: boolean }
  | { type: "pluginRemove"; id: string }
)

export function isPluginCommand(command: { type: string }): command is PluginCommand {
  return command.type.startsWith("plugin")
}

// Never forward raw npm, filesystem or module errors to the desktop.
function issue(error: unknown) {
  const reason = error instanceof Error ? error.message : ""
  if (reason.includes("cloudProvider already enabled"))
    return "一次只能启用一个云真机插件，请先禁用原插件。"
  if (reason.includes("registry must"))
    return "仓库地址需为 HTTP 或 HTTPS，不能包含凭据、查询参数或片段。"
  if (reason.includes("npm on PATH")) return "未找到 npm，请安装并确保 Monitor 能访问 npm。"
  if (reason.includes("npm install failed"))
    return "安装失败，请检查插件来源、网络和 npm 访问权限。"
  if (reason.includes("apiVersion")) return "插件版本不兼容，请使用支持 API v1 的插件。"
  if (reason.includes("Private")) return "请检查 ReinKit 插件目录和配置文件的所有者及权限。"
  if (reason.includes("not installed")) return "插件未安装，请刷新列表。"
  return "插件操作失败，请检查来源、插件清单和本机配置。"
}

async function change(command: Exclude<PluginCommand, { type: "pluginList" }>) {
  switch (command.type) {
    case "pluginInstall": {
      const { spec, registry, disabled } = command
      if (
        typeof spec !== "string" ||
        !spec.trim() ||
        (registry !== undefined && typeof registry !== "string") ||
        (disabled !== undefined && typeof disabled !== "boolean")
      )
        break
      await installPlugin(spec, {
        ...(registry !== undefined && { registry }),
        ...(disabled !== undefined && { disabled }),
      })
      return
    }
    case "pluginUpdate":
      await updatePlugins(command.id)
      return
    case "pluginSetEnabled":
      if (typeof command.enabled !== "boolean") break
      setPluginEnabled(command.id, command.enabled)
      return
    case "pluginRemove":
      removePlugin(command.id)
      return
  }
  throw new Error("Invalid plugin command")
}

const bundledEntry = new URL("../cloud-provider/index.mjs", import.meta.url)

export class MonitorPlugins {
  private readonly bundledCloud = hasBundledCloudProvider(bundledEntry)
  private restartRequired = false
  private queue = Promise.resolve()
  private switching: Promise<string | undefined> | undefined
  private wall: CloudWall | undefined

  constructor(
    private readonly send: Send,
    private readonly makeWall: (provider: CloudProvider) => CloudWall,
  ) {}

  private async load() {
    const provider = await loadConfiguredCloudProvider(bundledEntry, { retainFiles: true })
    this.wall = provider && this.makeWall(provider)
  }

  async start() {
    try {
      await this.load()
      if (this.wall) await this.send({ type: "cloudAvailable" })
    } catch {
      await this.send({
        type: "cloudWarning",
        message: "云真机插件加载失败，请检查应用安装包和「设置 → 插件」。",
      })
    }
  }

  devices() {
    return this.wall?.devices() ?? []
  }

  async dispatchCloud(command: Parameters<CloudWall["dispatch"]>[0]) {
    if (this.switching) await this.switching
    return this.wall?.dispatch(command)
  }

  private async replace() {
    const previous = this.wall
    this.wall = undefined
    try {
      await previous?.close()
      await this.load()
      return undefined
    } catch {
      return "配置已保存，但云真机插件加载失败。请检查插件或将其禁用。"
    } finally {
      await this.send({ type: "cloudAvailable", available: Boolean(this.wall) })
    }
  }

  private async apply() {
    if (this.bundledCloud) return
    this.restartRequired = !!this.wall && !this.wall.idle
    if (this.restartRequired) return
    this.switching = this.replace()
    const message = await this.switching
    this.switching = undefined
    return message
  }

  private async execute(command: PluginCommand) {
    let plugins: InstalledPlugin[] = []
    let message: string | undefined
    try {
      plugins = listPlugins()
      if (command.type !== "pluginList") {
        const before = plugins
        try {
          await change(command)
        } catch (error) {
          message = issue(error)
        }
        plugins = listPlugins()
        // A batch update may succeed for some installations before reporting failures.
        if (!message || JSON.stringify(before) !== JSON.stringify(plugins)) {
          message = (await this.apply()) || message
        }
      }
    } catch (error) {
      message = issue(error)
    }
    await this.send({
      type: "plugins",
      plugins,
      bundledCloud: this.bundledCloud,
      restartRequired: this.restartRequired,
      message,
      ...(typeof command.request === "string" && { request: command.request }),
    })
  }

  dispatch(command: PluginCommand) {
    // npm must not stall device input or lease management.
    this.queue = this.queue.then(() => this.execute(command))
  }

  async close() {
    await this.queue
    await this.wall?.close()
  }
}
