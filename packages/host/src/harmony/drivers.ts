import { execFile, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { delimiter, isAbsolute, join } from "node:path"
import { promisify } from "node:util"
import type { EncodedFrame } from "@reinkit/protocol"
import { downloadVerified } from "../download.js"
import { channel, parseHdcSource } from "../hdc/channel.js"
import type { HdcLink } from "../hdc/transport.js"
import { reinkitDirectory } from "../storage.js"
import { reserve } from "./actions.js"
import { pictureSize } from "./cast-codec.js"
import type { Capture } from "./media.js"
import { videoProfile } from "./profile.js"
import type { HarmonyInfo } from "./uitest.js"

export const harmonyDrivers = [
  {
    version: "1.0.18-beta",
    release: "v1.0.16-beta",
    bytes: 18442278,
    sha256: "2ce60b1893cc2be471a8cd7eab7e4127e41921f1f89a32a134c730ba15c8c0fd",
  },
  {
    version: "1.0.20-beta",
    release: "v1.0.18-beta",
    bytes: 18862456,
    sha256: "aec675b7bc0cf2594cea3b02756d07d6199622a18dc4cfdbdab8f9446863064e",
  },
] as const
type Driver = (typeof harmonyDrivers)[number]
const root = (create = false) =>
  process.env.REINKIT_HARMONY_CACHE || reinkitDirectory("cache/harmony", { create })
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")
const pathFor = (driver: Driver) => join(root(), driver.sha256, "hosScrcpy.jar")
async function publish(path: string, bytes: Buffer | string) {
  const temp = `${path}.${randomUUID()}`
  try {
    await writeFile(temp, bytes, { flag: "wx", mode: 0o600 })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}
async function verify(path: string) {
  const meta = await stat(path)
  if (!meta.isFile() || !harmonyDrivers.some((d) => d.bytes === meta.size))
    throw new Error("DRIVER_UNTRUSTED")
  const bytes = await readFile(path)
  const sha = digest(bytes)
  const driver = harmonyDrivers.find((d) => d.sha256 === sha && d.bytes === bytes.length)
  if (!driver) throw new Error("DRIVER_UNTRUSTED")
  return { driver, bytes }
}
export async function harmonyDriverStatus() {
  return Promise.all(
    harmonyDrivers.map(async (d) => {
      let status: "verified" | "missing" | "invalid" = "invalid"
      try {
        if ((await verify(pathFor(d))).driver === d) status = "verified"
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") status = "missing"
      }
      return { version: d.version, release: d.release, status }
    }),
  )
}
async function cacheDriver(driver: Driver, bytes: Buffer) {
  await mkdir(join(root(true), driver.sha256), { recursive: true, mode: 0o700 })
  await publish(pathFor(driver), bytes)
  return driver
}
export async function importHarmonyDriver(path: string) {
  const { driver, bytes } = await verify(path)
  return cacheDriver(driver, bytes)
}

// Release tags on GitCode do not match the enclosed JAR's version.
export const defaultHarmonyDriverVersion = "1.0.20-beta" satisfies Driver["version"]

/** Explicit host-side setup only. Never triggered by discovery or a device session. */
export async function installHarmonyDriver(version: string = defaultHarmonyDriverVersion) {
  const driver = harmonyDrivers.find((d) => d.version === version)
  if (!driver) throw new Error("DRIVER_UNSUPPORTED")
  try {
    if ((await verify(pathFor(driver))).driver === driver) return driver
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" &&
      !(error instanceof Error && error.message === "DRIVER_UNTRUSTED")
    )
      throw error
  }
  if (process.env.REINKIT_OFFLINE === "1") throw new Error("DRIVER_OFFLINE")
  const url = `https://gitcode.com/OpenHarmonyToolkitsPlaza/HOScrcpy/releases/download/${driver.release}/hosScrcpy-${driver.version}.jar`
  const bytes = await downloadVerified(url, driver.bytes, driver.sha256).catch((cause: unknown) => {
    if (cause instanceof Error && ["SIZE_MISMATCH", "CHECKSUM_MISMATCH"].includes(cause.message))
      throw new Error("DRIVER_UNTRUSTED", { cause })
    throw new Error("DRIVER_DOWNLOAD_FAILED", { cause })
  })
  return cacheDriver(driver, bytes)
}

type Target = Pick<HdcLink, "source" | "key">
const configPath = (target: Target) =>
  join(root(), `${digest(`${target.source}/${target.key}`)}.json`)
const fingerprint = (info: HarmonyInfo) =>
  digest(JSON.stringify([info.model, info.api, info.version, info.abi]))
function local(target: Target) {
  const source = parseHdcSource(target.source)
  if (source.direct || source.host !== "127.0.0.1" || target.key.includes(":"))
    throw new Error("DEDICATED_LOCAL_USB_REQUIRED")
}
async function isolated(target: Target, checkDriver = false) {
  local(target)
  const devices = (await channel(target.source, "", "list targets -v"))
    .split(/\r?\n/)
    .map((line) => line.split(/\s+/))
    .filter(([, kind]) => kind !== "UART")
  if (
    devices.length !== 1 ||
    devices[0]?.[0] !== target.key ||
    devices[0]?.[1] !== "USB" ||
    devices[0]?.[2] !== "Connected"
  )
    throw new Error("DEDICATED_LOCAL_USB_REQUIRED")
  const status = await channel(target.source, "", "fport ls")
  if (status !== "[Empty]" && status !== "")
    throw new Error("EXISTING_FORWARD_OR_CLEANUP_UNCONFIRMED")
  if (checkDriver) {
    const clear = await channel(
      target.source,
      target.key,
      "shell if [ ! -e /data/local/tmp/agent.so ] && [ ! -e /data/local/tmp/libscreen_casting.z.so ] && ! pidof uitest >/dev/null; then echo CLEAR; fi",
    )
    if (clear !== "CLEAR") throw new Error("EXISTING_DRIVER")
  }
}
type Prepared = {
  version: string
  java: string
  hdc: string
  device: string
  worker: string
  workerProtocol: number
}
const workerProtocol = 2
export async function prepareHarmonyDriver(
  target: Target,
  info: HarmonyInfo,
  config: {
    version: string
    javaHome: string
    hdc: string
    workerSource: string
    exclusive: boolean
  },
) {
  if (!config.exclusive) throw new Error("DEDICATED_LOCAL_USB_REQUIRED")
  local(target)
  if (!isAbsolute(config.javaHome) || !isAbsolute(config.hdc))
    throw new Error("ABSOLUTE_TOOLS_REQUIRED")
  if (!info.abi.split(",").includes("arm64-v8a") || info.api !== 26)
    throw new Error("UNVERIFIED_DRIVER_TARGET")
  const driver = harmonyDrivers.find((d) => d.version === config.version)
  if (!driver || (await verify(pathFor(driver))).driver !== driver)
    throw new Error("DRIVER_UNTRUSTED")
  const java = join(config.javaHome, "bin", "java")
  await Promise.all([
    promisify(execFile)(java, ["-version"]),
    promisify(execFile)(config.hdc, ["-v"], { timeout: 5000 }),
    isolated(target, true),
  ])
  const dir = join(root(), driver.sha256, randomUUID())
  await mkdir(dir, { mode: 0o700 })
  try {
    await promisify(execFile)(
      join(config.javaHome, "bin", "javac"),
      ["--release", "17", "-proc:none", "-cp", pathFor(driver), "-d", dir, config.workerSource],
      { timeout: 20000 },
    )
    const hash = digest(await readFile(join(dir, "HarmonyCapture.class")))
    const binding = {
      version: driver.version,
      device: fingerprint(info),
      java,
      hdc: config.hdc,
      worker: hash,
      workerProtocol,
    }
    const dest = join(root(), driver.sha256, hash)
    await mkdir(dest, { recursive: true, mode: 0o700 })
    await rename(join(dir, "HarmonyCapture.class"), join(dest, "HarmonyCapture.class"))
    await publish(configPath(target), JSON.stringify(binding))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
export async function preparedCapture(
  target: Target,
  info: HarmonyInfo,
): Promise<Capture | undefined> {
  let config: Prepared
  try {
    config = JSON.parse(await readFile(configPath(target), "utf8"))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return
    throw err
  }
  local(target)
  const driver = harmonyDrivers.find((d) => d.version === config.version)
  if (
    !driver ||
    config.workerProtocol !== workerProtocol ||
    config.device !== fingerprint(info) ||
    !/^[a-f0-9]{64}$/.test(config.worker)
  )
    throw new Error("REPREPARE_DRIVER")
  return async (link, options, signal) => {
    if (target.source !== link.source || target.key !== link.key) throw new Error("TARGET_MISMATCH")
    const { scale, fps, bitrate, repeatMs } = videoProfile(options)
    const mibit = Math.round(bitrate / 1048576)
    if (!mibit) throw new Error("FORMAT_UNAVAILABLE")
    const unlock = await reserve(link.key, "video")
    try {
      const folder = join(root(), driver.sha256, config.worker)
      if (
        (await verify(pathFor(driver))).driver !== driver ||
        digest(await readFile(join(folder, "HarmonyCapture.class"))) !== config.worker
      )
        throw new Error("DRIVER_UNTRUSTED")
      await isolated(link, true)
      signal.throwIfAborted()
      const args = [
        "-cp",
        folder + delimiter + pathFor(driver),
        "HarmonyCapture",
        link.key,
        config.hdc,
        String(parseHdcSource(link.source).port),
        String(scale),
        String(fps),
        String(mibit),
        String(repeatMs),
      ]
      const stream = await launch(config.java, args, signal).catch(async (error) => {
        await isolated(link)
        throw error
      })
      let cleanup: Promise<void> | undefined
      return {
        ...stream,
        close() {
          cleanup ??= stream
            .close()
            .then(() => isolated(link))
            .finally(unlock)
          return cleanup
        },
      }
    } catch (e) {
      await unlock()
      throw e
    }
  }
}

async function launch(java: string, args: string[], signal: AbortSignal) {
  const worker = spawn(java, args, { stdio: ["pipe", "pipe", "ignore"] })
  const exit = new Promise<number | null>((resolve) => {
    worker.once("error", () => resolve(null))
    worker.once("close", resolve)
  })
  worker.stdin.on("error", () => worker.kill())
  const heartbeat = setInterval(() => worker.stdin.write(Buffer.of(2)), 2000)
  const abort = () => {
    clearInterval(heartbeat)
    worker.stdin.end(Buffer.of(0))
  }
  signal.addEventListener("abort", abort, { once: true })
  const close = async () => {
    clearInterval(heartbeat)
    signal.removeEventListener("abort", abort)
    if (!worker.stdin.writableEnded) abort()
    const deadline = setTimeout(() => worker.kill("SIGKILL"), 4000)
    try {
      if ((await exit) !== 0) throw new Error("VIDEO_CLEANUP_UNCONFIRMED")
    } finally {
      clearTimeout(deadline)
    }
  }
  const packets = worker.stdout[Symbol.asyncIterator]()
  let rest = Buffer.alloc(0) as Buffer
  async function read(n: number) {
    const bytes = Buffer.allocUnsafe(n)
    for (let i = 0; i < n; ) {
      if (!rest.length) {
        const chunk = await packets.next()
        if (chunk.done) throw new Error("DRIVER_EXITED")
        rest = chunk.value
      }
      const count = rest.copy(bytes, i)
      rest = rest.subarray(count)
      i += count
    }
    return bytes
  }
  async function* frames(): AsyncGenerator<EncodedFrame> {
    let frameSeq = 0
    let config = Buffer.alloc(0) as Buffer
    while (!signal.aborted) {
      const n = (await read(4)).readUInt32BE()
      if (!n || n > 8 * 1024 * 1024) throw new Error("INVALID_VIDEO")
      const unit = await read(n)
      const types: number[] = []
      for (let i = unit.indexOf(start); i !== -1; i = unit.indexOf(start, i + 3))
        types.push((unit[i + 3] ?? 0) & 31)
      if (!types.length) throw new Error("INVALID_ANNEX_B")
      if (!types.includes(1) && !types.includes(5)) {
        if (config.length + unit.length > 65536) throw new Error("INVALID_VIDEO")
        config = Buffer.concat([config, unit])
        continue
      }
      const keyframe = types.includes(5)
      if (!frameSeq && !keyframe) continue
      const data = Buffer.concat([config, unit])
      config = Buffer.alloc(0)
      yield {
        data,
        frameSeq: ++frameSeq,
        ptsUs: process.hrtime.bigint() / 1000n,
        keyframe,
        discontinuity: false,
      }
    }
  }
  const start = Buffer.from([0, 0, 1])
  const timer = setTimeout(() => worker.kill(), 8000)
  try {
    const stream = frames()
    const first = await stream.next()
    if (first.done) throw new Error("VIDEO_UNAVAILABLE")
    return {
      ...pictureSize(first.value.data),
      frames: (async function* () {
        yield first.value
        yield* stream
      })(),
      requestKeyframe() {
        worker.stdin.write(Buffer.of(1))
      },
      close,
    }
  } catch (e) {
    await close()
    throw e
  } finally {
    clearTimeout(timer)
  }
}
