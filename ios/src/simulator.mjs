import { execFileSync, spawn } from "node:child_process"
import { dirname, join } from "node:path"
import { payloadLimits } from "@reinkit/protocol"

import { cachedBuild } from "./build.mjs"

const build = join(import.meta.dirname, "../build")
const xcrun = (...args) => execFileSync("xcrun", args, { encoding: "utf8", timeout: 15000 }).trim()

// Inputs are the native helper's size header and length-prefixed Annex B packets.
// Keep partial packets across pipe reads. Never parse video as JSON or base64.
export class DisplayReader {
  constructor(ready, receive) {
    this.ready = ready
    this.receive = receive
    this.buffer = Buffer.alloc(0)
  }
  push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    if (this.ready) {
      if (this.buffer.length < 8) return
      const width = this.buffer.readUInt32BE()
      const height = this.buffer.readUInt32BE(4)
      if (!width || !height || width > 16384 || height > 16384) throw new Error("Invalid display")
      this.ready({ width, height })
      this.ready = undefined
      this.buffer = this.buffer.subarray(8)
    }
    while (this.buffer.length >= 12) {
      const size = this.buffer.readUInt32BE() & 0x7fffffff
      if (!size || size > payloadLimits.video) throw new Error("Invalid video packet")
      if (this.buffer.length < 12 + size) return
      this.receive({
        keyframe: Boolean(this.buffer[0] & 128),
        ptsUs: this.buffer.readBigUInt64BE(4),
        data: this.buffer.subarray(12, 12 + size),
      })
      this.buffer = this.buffer.subarray(12 + size)
    }
  }
}

function startVideo(display, args, receive, end) {
  const child = spawn(display, [...args, "stream"], { stdio: ["ignore", "pipe", "inherit"] })
  const opened = Promise.withResolvers()
  const exited = new Promise((resolve) => child.once("close", resolve))
  const timeout = setTimeout(() => child.kill("SIGKILL"), 7000)
  const reader = new DisplayReader((size) => {
    clearTimeout(timeout)
    opened.resolve({
      ...size,
      async close() {
        child.kill()
        await exited
      },
    })
  }, receive)
  child.stdout.on("data", (data) => {
    try {
      reader.push(data)
    } catch {
      child.kill()
    }
  })
  child.once("error", opened.reject)
  child.stdout.once("error", () => child.kill())
  child.once("close", (code) => {
    clearTimeout(timeout)
    opened.reject(new Error("FORMAT_UNAVAILABLE"))
    end(code === 5 ? "geometry_changed" : "ended")
  })
  return opened.promise
}

export async function simulator(udid, managed, signal) {
  const { devices } = JSON.parse(xcrun("simctl", "list", "devices", "available", "-j"))
  const target = Object.entries(devices)
    .filter(([key]) => key.includes(".SimRuntime.iOS-"))
    .flatMap(([, list]) => list)
    .find((device) => device.udid === udid && device.state === "Booted")
  if (!target) throw new Error("Select a booted iOS Simulator with its UDID")
  const developer = dirname(dirname(dirname(xcrun("--find", "simctl"))))
  const version = xcrun("--sdk", "iphonesimulator", "--show-sdk-version")
  const products = managed
    ? await cachedBuild([developer, version, xcrun("xcodebuild", "-version")].join("\n"), signal)
    : join(build, "Derived/Build/Products")
  const display = join(managed ? products : build, "display")
  const plan = join(products, `ReinKit_iphonesimulator${version}-arm64.xctestrun`)
  const codecs = ["avc1", "hvc1"].filter((codec) => {
    try {
      execFileSync(display, [developer, udid, codec, "30", "4000000", "probe"], { timeout: 5000 })
      return true
    } catch {
      console.warn("Simulator display unavailable for", codec)
      return false
    }
  })
  return {
    codecs,
    plan,
    openVideo: ({ codec, fps, bitrate }, receive, end) =>
      startVideo(display, [developer, udid, codec, String(fps), String(bitrate)], receive, end),
  }
}
