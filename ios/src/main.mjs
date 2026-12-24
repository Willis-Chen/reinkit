import { link, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { provision, selectPhone } from "./physical.mjs"
import { launch } from "./runner.mjs"
import { serve } from "./runtime.mjs"
import { simulator } from "./simulator.mjs"
import { iosDirectory } from "./storage.mjs"

// A discoverer must see either the complete reservation or a complete endpoint.
async function publish(file, state, exclusive = false) {
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify({ pid: process.pid, ...state }), { mode: 0o600, flag: "wx" })
  try {
    if (exclusive) await link(temp, file)
    else await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

async function claim(file) {
  try {
    const { pid } = JSON.parse(await readFile(file, "utf8"))
    process.kill(pid, 0)
    throw new Error("iOS Runtime already running")
  } catch (error) {
    if (error.code === "ESRCH") await rm(file)
    else if (error.code !== "ENOENT") throw error
  }
  await publish(file, {}, true)
}

async function main() {
  const physical = process.argv[2] === "--usb"
  const phone = physical
    ? await selectPhone(process.argv[3]?.toUpperCase(), process.argv[4]?.toUpperCase())
    : undefined
  const udid = phone?.usb.udid ?? process.argv[2]?.toUpperCase()
  if (!physical && !/^[A-F\d]{8}-(?:[A-F\d]{4}-){3}[A-F\d]{12}$/.test(udid))
    throw new Error("An explicit iOS Simulator UDID is required")
  const model = phone ? `${phone.usb.model} · USB` : "iOS Simulator"
  const folder = await iosDirectory("ios")
  const file = join(folder, `${udid}.json`)

  const managed = !phone && process.argv[3] === "--managed"
  const stop = new AbortController()
  const stopped = new Promise((resolve) => stop.signal.addEventListener("abort", resolve))
  process.once("SIGINT", () => stop.abort())
  process.once("SIGTERM", () => stop.abort())
  let runtime
  let device
  if (managed) {
    process.once("disconnect", () => {
      if (!runtime) stop.abort()
    })
    if (!process.connected) return
  }
  await claim(file)
  let stage = "prepare"
  try {
    stop.signal.throwIfAborted()
    console.log("Starting ReinKit XCTest on", model, udid.slice(-6))
    const config = phone
      ? await provision(phone, stop.signal)
      : await simulator(udid, managed, stop.signal)
    stop.signal.throwIfAborted()
    stage = "runner"
    device = await launch(udid, config, stop.signal, process.env.REINKIT_RUNNER_VIDEO === "1")
    stop.signal.throwIfAborted()
    stage = "publish"
    runtime = await serve(device, `ios:${udid}`, managed ? () => stop.abort() : undefined)
    await publish(file, { model, port: runtime.port, token: runtime.token })
    console.log("ReinKit ready", model, udid.slice(-6), "(Ctrl-C to stop)")
    await Promise.race([stopped, device.closed])
    if (!stop.signal.aborted)
      throw new Error(
        phone
          ? "iPhone 连接已断开。请检查 USB 并解锁手机，重新启动后再操作。"
          : "XCTest observer disconnected",
      )
  } catch (error) {
    // Only report a fixed startup phase. Xcode diagnostics can contain user data.
    if (managed && process.connected && !stop.signal.aborted)
      process.send(error.name === "TimeoutError" ? "timeout" : stage, () => {})
    throw error
  } finally {
    try {
      if (runtime) await publish(file, {})
    } finally {
      try {
        await runtime?.close()
      } finally {
        try {
          await device?.close()
        } finally {
          await rm(file, { force: true })
        }
      }
    }
  }
}

main().catch((error) => {
  if (process.connected) process.disconnect()
  console.error(error.message)
  process.exitCode = 1
})
