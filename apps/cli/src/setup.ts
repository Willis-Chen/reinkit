import { existsSync } from "node:fs"
import { delimiter, join } from "node:path"
import {
  harmonyDriverStatus,
  importHarmonyDriver,
  installHarmonyDriver,
  installWebDependencies,
  webDependencies,
} from "@reinkit/host"
import { findMonitor, installMonitor } from "./monitor.js"

function available(name: string) {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .some(
      (dir) => dir && existsSync(join(dir, process.platform === "win32" ? `${name}.exe` : name)),
    )
}

export async function doctor() {
  if (process.platform === "darwin") {
    try {
      console.log("Monitor:", findMonitor() ?? "not installed · reinkit install monitor [ZIP]")
    } catch (error) {
      console.log("Monitor:", (error as Error).message)
    }
    console.log(
      "iOS: Xcode",
      existsSync("/Applications/Xcode.app") || process.env.DEVELOPER_DIR
        ? "detected"
        : "check Xcode location",
    )
  }
  console.log(
    "Android: ADB client",
    available("adb") ? "detected" : "not on PATH",
    "· external ADB Server supported",
  )
  console.log(
    "Harmony: HDC client",
    available("hdc") ? "detected" : "not on PATH",
    "· external HDC Server supported",
  )
  for (const driver of await harmonyDriverStatus())
    console.log("  hosScrcpy", driver.version, driver.status, "(optional local USB)")
  const { browsers, libx264 } = await webDependencies()
  console.log("Web: FFmpeg + libx264", libx264 ? "ready" : "missing · reinkit install web")
  for (const { engine, installed } of browsers)
    console.log(
      " ",
      engine,
      "(full)",
      installed ? "installed" : `optional · reinkit install web ${engine}`,
    )
  console.log("No device, server or simulator connections tested.")
}

export async function install(args: string[]) {
  const [kind, value] = args
  if (args.length <= 2 && kind === "monitor") return console.log(await installMonitor(false, value))
  if (args.length <= 2 && kind === "web") {
    const engine = value ?? "chromium"
    if (engine !== "chromium" && engine !== "firefox" && engine !== "webkit")
      throw new Error("Unknown browser")
    await installWebDependencies(engine)
    return console.log(engine, "and FFmpeg + libx264 ready")
  }
  if (args.length <= 2 && kind === "harmony") {
    const requested = value ?? process.env.PACKAGE
    const driver =
      requested && (requested.endsWith(".jar") || existsSync(requested))
        ? await importHarmonyDriver(requested)
        : await installHarmonyDriver(requested)
    console.log("Verified hosScrcpy", driver.version, "· cached locally, no device modified")
    if (!available("hdc"))
      console.log("For a local server install HDC from DevEco Studio / HarmonyOS SDK.")
    return
  }
  throw new Error(
    "Usage: reinkit install monitor [ZIP] | web [chromium|firefox|webkit] | harmony [VERSION|JAR]",
  )
}
