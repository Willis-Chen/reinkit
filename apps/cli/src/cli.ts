#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs"
import { parseArgs } from "node:util"
import {
  AdbTransport,
  AndroidDevice,
  defaultHarmonyDriverVersion,
  HdcTransport,
  harmonyDrivers,
  IOSDevice,
  installAndroidCompanion,
  installPlugin,
  isHdcSource,
  listPlugins,
  removePlugin,
  setPluginEnabled,
  startAndroidShell,
  stopAndroidShell,
  updatePlugins,
} from "@reinkit/host"
import { runtimeAssets } from "./index.js"
import { installMonitor } from "./monitor.js"
import { doctor, install } from "./setup.js"

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const usage = `ReinKit ${version}

  reinkit doctor
  reinkit monitor
  reinkit install monitor [ZIP] | web [chromium|firefox|webkit] | harmony [VERSION|JAR]
  reinkit plugin list
  reinkit plugin install <spec> [--registry <url>] [--disabled]
  reinkit plugin update [id]
  reinkit plugin enable|disable|remove <id>
  reinkit devices [adb://HOST:PORT | hdc://HOST:PORT | ios]
  reinkit android start|status|stop|restart|recover|companion TARGET
  reinkit mcp --stdio --view|--control|--text [--image] [--sequence] [--cua] TARGET...
  reinkit web --url URL [--engine chromium|firefox|webkit] [--text] [--image]
  reinkit harmony list|doctor|driver-import|prepare

The devices command uses the local ADB server by default. MCP requires explicit targets and access.
Use ios:UDID for a booted iOS simulator. Harmony reads SOURCE and TARGET from the environment.
Install harmony defaults to hosScrcpy ${defaultHarmonyDriverVersion}.`

function invalid(): never {
  throw new Error(usage)
}

async function plugin([action, ...args]: string[]) {
  const [id] = args
  switch (action) {
    case "list":
      if (args.length) invalid()
      return printPlugins(listPlugins())
    case "install": {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { registry: { type: "string" }, disabled: { type: "boolean" } },
      })
      const [spec] = positionals
      if (!spec || positionals.length !== 1) invalid()
      return printPlugins([await installPlugin(spec, values)])
    }
    case "update":
      if (args.length > 1) invalid()
      return printPlugins(await updatePlugins(id))
    case "enable":
    case "disable":
      if (!id || args.length !== 1) invalid()
      return printPlugins([setPluginEnabled(id, action === "enable")])
    case "remove":
      if (!id || args.length !== 1) invalid()
      removePlugin(id)
      return console.log("Removed", id)
    default:
      invalid()
  }
}

function printPlugins(plugins: ReturnType<typeof listPlugins>) {
  console.log("Plugins:", plugins.length)
  for (const p of plugins)
    console.log(
      " ",
      p.id,
      p.enabled ? "enabled" : "disabled",
      `${p.package}@${p.version}`,
      p.capabilities.join(","),
    )
}

async function android(args: string[]) {
  const [action, target] = args
  if (args.length !== 2 || !target || target.startsWith("-")) invalid()
  const adb = new AdbTransport(target)
  const assets = runtimeAssets()
  switch (action) {
    case "companion":
      console.log(await installAndroidCompanion(adb, assets.companionApk))
      return
    case "stop":
      await stopAndroidShell(adb)
      return
    case "restart":
    case "start":
      if (action === "restart") await stopAndroidShell(adb)
      await startAndroidShell(adb, { shellApk: assets.shellApk })
      break
    case "recover":
      await startAndroidShell(adb, { recover: true })
      break
    case "status":
      break
    default:
      invalid()
  }
  const session = await new AndroidDevice(adb).openSession({ permissions: [], required: [] })
  try {
    const { capabilities } = await session.describe()
    console.log(target, "Shell ready", "Companion", capabilities["android.companion"]?.state)
  } finally {
    await session.close()
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  switch (command) {
    case undefined:
    case "-h":
    case "--help":
      return console.log(usage)
    case "-v":
    case "--version":
      return console.log(version)
    case "doctor": {
      if (args.length) invalid()
      console.log(
        `ReinKit ${version} · Node ${process.versions.node} · ${process.platform}/${process.arch}`,
      )
      for (const [asset, file] of Object.entries(runtimeAssets())) {
        const info = statSync(file)
        if (!info.isFile() || !info.size) throw new Error(`Missing asset: ${asset}`)
        console.log(asset, info.size, "bytes")
      }
      console.log("Package OK.")
      try {
        printPlugins(listPlugins())
      } catch (error) {
        console.log("Plugins:", (error as Error).message)
      }
      return doctor()
    }
    case "plugin":
      return plugin(args)
    case "monitor":
      if (args.length) invalid()
      return console.log(await installMonitor(true))
    case "install":
      return install(args)
    case "devices": {
      if (args.length > 1) invalid()
      const [source] = args
      const devices =
        source === "ios"
          ? await IOSDevice.discover()
          : source && isHdcSource(source)
            ? await HdcTransport.listDevices(source)
            : await AdbTransport.listDevices(source)
      for (const device of devices)
        console.log(device.state, "targetId" in device ? device.targetId : device.serial)
      return
    }
    case "android":
      return android(args)
    case "mcp":
      if (args[0] !== "--stdio" || args.length < 3) invalid()
      process.env.REINKIT_IOS_SIMULATOR_RUNTIME ??= runtimeAssets().iosSimulator
      process.argv.splice(2, 1)
      await import("@reinkit/agent/server")
      return
    case "web":
    case "harmony":
      if (
        command === "harmony" &&
        (args.length !== 1 ||
          !["list", "doctor", "driver-import", "prepare"].includes(args[0] ?? ""))
      )
        invalid()
      process.argv.splice(2, 1)
      await import(new URL(command === "web" ? "web.mjs" : "harmony.mjs", import.meta.url).href)
      return
    default:
      invalid()
  }
}

process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error
})
main().catch((error) => {
  const help: Record<string, string> = {
    BROWSER_REQUIRED:
      "Browser unavailable. Check network access and REINKIT_OFFLINE, then retry reinkit install web [engine].",
    FFMPEG_REQUIRED:
      "Web mirroring needs FFmpeg with libx264. Check network access or install it on PATH.",
    DRIVER_UNSUPPORTED: `Supported hosScrcpy versions: ${harmonyDrivers.map((d) => d.version).join(", ")}`,
    DRIVER_OFFLINE:
      "No verified hosScrcpy in cache. Unset REINKIT_OFFLINE or run reinkit install harmony /path/to/hosScrcpy.jar.",
    DRIVER_DOWNLOAD_FAILED:
      "Cannot download hosScrcpy from GitCode. Retry or run reinkit install harmony /path/to/hosScrcpy.jar.",
    DRIVER_UNTRUSTED:
      "Unsupported Harmony driver. Provide an unmodified, compatible hosScrcpy JAR.",
  }
  console.error(help[error.message] ?? error.message)
  process.exitCode = 1
})
