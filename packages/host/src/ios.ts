import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import type { SessionOptions } from "@reinkit/protocol"
import type { Device, DeviceSession } from "./index.js"
import {
  bootedSimulators,
  mergeSimulators,
  prepareSimulator,
  type SimulatorLaunch,
  simulatorId,
} from "./ios-simulator.js"
import { RuntimeSession } from "./session.js"
import { reinkitDirectory } from "./storage.js"

const identifier = (udid: string) =>
  simulatorId.test(udid) || /^(?:[A-F\d]{8}-[A-F\d]{16}|[A-F\d]{40})$/i.test(udid)

async function endpoint(folder: string, udid: string) {
  const file = join(folder, `${udid}.json`)
  try {
    const meta = await stat(file)
    if (meta.mode & 0o077 || meta.uid !== process.getuid?.() || meta.size > 4096)
      throw new Error("Invalid iOS state")
    const { pid, model, token, port } = JSON.parse(await readFile(file, "utf8"))
    if (!Number.isInteger(pid) || pid <= 0) throw new Error("Invalid iOS pid")
    process.kill(pid, 0)
    if (port === undefined && token === undefined) return "starting" as const
    if (
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      typeof model !== "string" ||
      typeof token !== "string" ||
      !token
    )
      throw new Error("Invalid iOS endpoint")
    return { model: String(model), token: String(token), port: Number(port) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ESRCH") return undefined
    throw error
  }
}

export type IOSDeviceInfo = {
  platform: "ios"
  serial: string
  state: "device"
  model: string
  needsRuntime?: boolean
}

export class IOSDevice implements Device {
  private readonly udid: string
  constructor(
    serial: string,
    private readonly folder = reinkitDirectory("ios"),
  ) {
    const udid = serial.replace(/^ios:/, "")
    if (!identifier(udid)) throw new TypeError("An explicit iOS UDID is required")
    this.udid = udid.toUpperCase()
  }
  /** Only ready runtimes. No simulator or USB probes. */
  static async listDevices(folder = reinkitDirectory("ios")): Promise<IOSDeviceInfo[]> {
    const names = await readdir(folder).catch((error) => {
      if (error.code === "ENOENT") return []
      throw error
    })
    const devices: IOSDeviceInfo[] = []
    for (const name of names) {
      const udid = name.slice(0, -5)
      if (!name.endsWith(".json") || !identifier(udid)) continue
      try {
        const ready = await endpoint(folder, udid)
        if (ready && ready !== "starting")
          devices.push({
            platform: "ios",
            serial: `ios:${udid}`,
            state: "device",
            model: ready.model,
          })
      } catch {
        // Unpublished, stale, or inaccessible descriptors cannot grant a connection.
      }
    }
    return devices
  }
  /** Also include booted simulators for a trusted host with a local Runner. */
  static async discover(): Promise<IOSDeviceInfo[]> {
    if (process.platform !== "darwin" || process.arch !== "arm64") return IOSDevice.listDevices()
    const registered = await IOSDevice.listDevices()
    try {
      return mergeSimulators(registered, await bootedSimulators())
    } catch (error) {
      // Xcode discovery is optional for already running targets, including USB.
      if (registered.length) return registered
      throw error
    }
  }
  openSession(options: SessionOptions, launch?: SimulatorLaunch): Promise<DeviceSession> {
    const folder = this.folder
    const udid = this.udid
    return RuntimeSession.open(
      {
        async connectRuntime() {
          const read = () => endpoint(folder, udid)
          const ready =
            launch && folder === reinkitDirectory("ios") && simulatorId.test(udid)
              ? await prepareSimulator(udid, launch, read)
              : await read()
          if (!ready || ready === "starting") throw new Error("iOS Runtime unavailable")
          return { targetId: `ios:${udid}`, port: ready.port, token: ready.token, async close() {} }
        },
      },
      options,
    )
  }
}
