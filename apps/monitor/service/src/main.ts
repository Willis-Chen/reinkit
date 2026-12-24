import { createInterface } from "node:readline"
import {
  AdbDiscovery,
  type AdbSnapshot,
  AdbTransport,
  AndroidDevice,
  type CloudConnection,
  HarmonyDevice,
  HdcDiscovery,
  type HdcSnapshot,
  HdcTransport,
  IOSDevice,
  type IOSDeviceInfo,
  isHdcSource,
  loadCloudProvider,
  sharedBrowsers,
  startLocalAdbServer,
} from "@reinkit/host"
import { BrowserOwner, type CreateBrowser, creationError } from "./browser-owner.js"
import { type CloudCommand, CloudWall } from "./cloud.js"
import { deviceList, Fleet } from "./fleet.js"
import { type Command, Preview } from "./preview.js"
import type { Send } from "./video.js"
import { BrowserWall, type WebRequest } from "./web.js"

// Writes of a single packet must not interleave. Apply backpressure to both readers.
const send: Send = (header, payload) => {
  const json = Buffer.from(JSON.stringify(header))
  const prefix = Buffer.alloc(8)
  prefix.writeUInt32BE(json.length)
  prefix.writeUInt32BE(payload?.length ?? 0, 4)
  // Batch one packet without copying the compressed payload into another large buffer.
  return new Promise((resolve, reject) => {
    process.stdout.cork()
    process.stdout.write(prefix)
    if (payload) process.stdout.write(json)
    process.stdout.write(payload ?? json, (error) => (error ? reject(error) : resolve()))
    process.stdout.uncork()
  })
}

const simulator = process.env.REINKIT_IOS_SIMULATOR_RUNTIME
function createPreview(output: Send, link?: CloudConnection, abort?: AbortSignal) {
  return new Preview(
    // Touch and AX use explicit observations, never the per-frame control event.
    (serial, options) =>
      (link?.android ?? new AndroidDevice(new AdbTransport(serial))).openSession({
        ...options,
        frameObservations: false,
      }),
    output,
    (serial) => (link ? Promise.resolve(undefined) : new AdbTransport(serial).emulatorMicrophone()),
    (serial, signal) =>
      new IOSDevice(serial).openSession(
        {
          permissions: ["display.stream", "ui.observe", "control", "input.text"],
          required: ["display.stream"],
        },
        simulator ? { entry: simulator, signal } : undefined,
      ),
    (serial, options) =>
      new HarmonyDevice(new HdcTransport(serial), abort ? { signal: abort } : {}).openSession({
        ...options,
        frameObservations: false,
      }),
  )
}
const fleet = new Fleet(() => createPreview(send))
let input: ReturnType<typeof createInterface>
// A closed UI must still run lease cleanup, including pending acquisitions.
const pipeClosed = () => input?.close()
process.stdout.on("error", pipeClosed)
process.once("SIGTERM", pipeClosed)
const cloudSend: Send = (event, bytes) => send(event, bytes).catch(pipeClosed)
const snapshots = new Map<string, AdbSnapshot | HdcSnapshot>()
let sources: string[] = []
let ios: IOSDeviceInfo[] | null | undefined
let polling = false
let timer: ReturnType<typeof setInterval> | undefined

const owner = new BrowserOwner()
const browsers = new BrowserWall(send)
let web: Awaited<ReturnType<typeof sharedBrowsers>> = []
let webTimer: ReturnType<typeof setInterval> | undefined
let scanning = Promise.resolve()

let cloud: CloudWall | undefined
try {
  const provider = await loadCloudProvider(new URL("../cloud-provider/index.mjs", import.meta.url))
  if (provider) {
    cloud = new CloudWall(provider, cloudSend, () => publish().catch(pipeClosed), createPreview)
    await cloudSend({ type: "cloudAvailable" })
  }
} catch {
  await cloudSend({ type: "cloudWarning", message: "云真机插件加载失败，请检查安装包。" })
}

function publish() {
  const mobile = deviceList(sources, snapshots, ios)
  return send({
    type: "devices",
    ...mobile,
    devices: [...mobile.devices, ...web, ...(cloud?.devices() ?? [])],
  })
}

function refreshWeb() {
  scanning = scanning.then(async () => {
    try {
      const next = await sharedBrowsers()
      if (JSON.stringify(next) !== JSON.stringify(web)) {
        web = next
        await publish()
      }
    } catch {
      web = []
      await publish()
    }
  })
  return scanning
}
async function manageBrowser(command: CreateBrowser | { type: "webClose"; serial: string }) {
  try {
    if (command.type === "webCreate") {
      const serial = await owner.create(command)
      await refreshWeb()
      if (!web.some((d) => d.serial === serial)) {
        await owner.destroy(serial)
        throw new Error("NOT_PUBLISHED")
      }
      await send({ type: "webCreated", serial })
    } else {
      await owner.destroy(command.serial)
      await refreshWeb()
      await send({ type: "webClosed", serial: command.serial })
    }
  } catch (error) {
    await send(
      command.type === "webCreate"
        ? { type: "webCreated", message: creationError(error) }
        : { type: "webClosed", serial: command.serial, message: "只能关闭本窗口创建的浏览器。" },
    )
  }
}
function pollWeb() {
  void refreshWeb().catch(() => input.close())
}

// ADB pushes updates per source. Poll the iOS simulator list and runtime registry independently.
async function refreshIOS() {
  if (polling) return
  polling = true
  try {
    ios = await (simulator ? IOSDevice.discover() : IOSDevice.listDevices())
  } catch {
    ios = null
  } finally {
    polling = false
  }
  await publish()
}
function pollIOS() {
  void refreshIOS().catch(() => input.close())
}

function receive(snapshot: AdbSnapshot | HdcSnapshot) {
  if (!sources.includes(snapshot.source)) return
  snapshots.set(snapshot.source, snapshot)
  void publish().catch(() => input.close())
}
const discovery = new AdbDiscovery(receive)
const harmony = new HdcDiscovery(receive)

async function startAdb() {
  try {
    await startLocalAdbServer()
  } catch (error) {
    const adbMissing = error instanceof Error && error.message === "ADB_NOT_FOUND"
    return send({
      type: "localAdb",
      adbMissing,
      message: adbMissing
        ? "未找到 adb，请安装 Android SDK Platform-Tools。"
        : "ADB 启动失败，请检查本机 5037 端口和 SDK。",
    })
  }
  return send({ type: "localAdb" })
}

// Start consuming stdin after optional provider initialization. The native
// client can send its first discovery command immediately after launch.
input = createInterface({ input: process.stdin })
try {
  for await (const line of input) {
    const command:
      | (Command & { serial: string })
      | CloudCommand
      | WebRequest
      | CreateBrowser
      | { type: "startLocalAdb" }
      | { type: "webClose"; serial: string }
      | { type: "list"; webOnly?: boolean; sources?: string[]; refresh?: boolean } =
      JSON.parse(line)
    if (command.type === "list") {
      if (command.webOnly) {
        ios = []
        webTimer ??= setInterval(pollWeb, 2000)
        await refreshWeb()
        await publish()
        continue
      }
      const next = [...new Set([AdbTransport.localServer, ...(command.sources ?? [])])]
      try {
        discovery.setSources(
          next.slice(1).filter((s) => !isHdcSource(s)),
          command.refresh,
        )
        harmony.setSources(next.filter(isHdcSource), command.refresh)
        sources = next
        for (const source of snapshots.keys())
          if (!sources.includes(source)) snapshots.delete(source)
        timer ??= setInterval(pollIOS, 4000)
        pollIOS()
        webTimer ??= setInterval(pollWeb, 2000)
        pollWeb()
        await publish()
      } catch {
        await send({ type: "devices", message: "设备源地址无效，请检查主机和端口。" })
      }
    } else if (command.type === "startLocalAdb") {
      void startAdb().catch(pipeClosed)
    } else if (command.type === "webCreate" || command.type === "webClose") {
      void manageBrowser(command).catch(() => input.close())
    } else if (
      !("serial" in command) ||
      command.type === "cloudAdd" ||
      command.type === "cloudRemove" ||
      command.type === "cloudRelease" ||
      command.serial.startsWith("cloud://")
    ) {
      void cloud
        ?.dispatch(command as CloudCommand | (Command & { serial: string }))
        .catch(() => input.close())
    } else if (command.serial.startsWith("web:")) {
      void browsers.dispatch(command).catch(() => input.close())
    } else if (
      !command.type.startsWith("web") &&
      !(command.type === "select" && command.platform === "web")
    ) {
      void fleet.dispatch(command as Command & { serial: string }).catch(() => input.close())
    }
  }
} finally {
  clearInterval(webTimer)
  browsers.close()
  harmony.close()
  clearInterval(timer)
  discovery.close()
  await Promise.all([fleet.close(), owner.close(), cloud?.close()])
}
