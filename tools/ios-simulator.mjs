import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { IOSDevice } from "@reinkit/host"

export const simctl = (...args) =>
  execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", timeout: 30000 })

export function requireBootedSimulator(udid) {
  const { devices } = JSON.parse(simctl("list", "devices", "available", "-j"))
  const target = Object.entries(devices)
    .filter(([runtime]) => runtime.includes(".SimRuntime.iOS-"))
    .flatMap(([, list]) => list)
    .find(
      (device) =>
        device.udid === udid && device.state === "Booted" && /^ReinKit_[\w-]+$/.test(device.name),
    )
  assert(target, "Select a running ReinKit_ iOS simulator by explicit UDID")

  return `ios:${udid}`
}

export async function requireSimulator(udid) {
  requireBootedSimulator(udid)
  const listed = (await IOSDevice.listDevices()).find((entry) => entry.serial === `ios:${udid}`)
  assert(listed, "Run make ios-start UDID=... and wait for ReinKit ready")
  return listed.serial
}
