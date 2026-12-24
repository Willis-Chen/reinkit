import { execFile, fork } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import type { IOSDeviceInfo } from "./ios.js"

export const simulatorId = /^[A-F\d]{8}-(?:[A-F\d]{4}-){3}[A-F\d]{12}$/i

type Simulator = { udid: string; name: string; state: string; isAvailable?: boolean }

export function mergeSimulators(registered: IOSDeviceInfo[], json: string) {
  const { devices }: { devices: Record<string, Simulator[]> } = JSON.parse(json)
  const all = new Map(registered.map((device) => [device.serial, device]))
  for (const [runtime, list] of Object.entries(devices)) {
    if (!runtime.includes(".SimRuntime.iOS-")) continue
    for (const { udid, state, name, isAvailable } of list) {
      if (state !== "Booted" || isAvailable === false || !simulatorId.test(udid)) continue
      const serial = `ios:${udid.toUpperCase()}`
      all.set(serial, {
        serial,
        platform: "ios",
        state: "device",
        model: name,
        ...(!registered.some((device) => device.serial === serial) && { needsRuntime: true }),
      })
    }
  }
  return [...all.values()]
}

export async function bootedSimulators() {
  const { stdout } = await promisify(execFile)(
    "/usr/bin/xcrun",
    ["simctl", "list", "devices", "available", "-j"],
    { timeout: 3500, maxBuffer: 4 * 1024 * 1024 },
  )
  return stdout
}

export type SimulatorLaunch = { entry: string; signal: AbortSignal }

// The exclusive per-UDID registration also coordinates other processes. A live
// pid without a published endpoint belongs to a startup already in progress.
export async function prepareSimulator<T>(
  udid: string,
  { entry, signal }: SimulatorLaunch,
  read: () => Promise<T | "starting" | undefined>,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(210_000)])
  let child: ReturnType<typeof fork> | undefined
  let failed = false
  let reason = ""
  try {
    while (true) {
      deadline.throwIfAborted()
      const current = await read()
      deadline.throwIfAborted()
      if (current && current !== "starting") return current
      if (!current) {
        if (failed) throw new Error(`iOS Simulator startup failed${reason}`)
        if (!child) {
          child = fork(entry, [udid, "--managed"], {
            execArgv: [],
            stdio: ["ignore", "ignore", "ignore", "ipc"],
          })
          child.once("message", (stage) => {
            if (
              stage === "prepare" ||
              stage === "runner" ||
              stage === "publish" ||
              stage === "timeout"
            )
              reason = `: ${stage}`
          })
          child.once("error", () => {
            failed = true
          })
          child.once("close", () => {
            failed = true
          })
        }
      }
      await sleep(200, undefined, { signal: deadline })
    }
  } catch (error) {
    if (deadline.aborted && !signal.aborted)
      throw new Error("iOS Simulator startup failed: timeout", { cause: error })
    throw error
  } finally {
    // The child cancels unfinished setup on disconnect. Once ready it follows
    // the authenticated clients, including viewers in other processes.
    if (child?.connected) child.disconnect()
    child?.unref()
  }
}
