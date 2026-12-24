import { spawn } from "node:child_process"
import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { MAX_CONTROL_BYTES, payloadLimits } from "@reinkit/protocol"
import { iosDirectory } from "./storage.mjs"
import { readBytes, usbConnector } from "./usb.mjs"

async function connectPhone(device, port, signal) {
  const connect = usbConnector(device, port)
  let delay = 300
  while (true) {
    signal.throwIfAborted()
    try {
      return await connect()
    } catch {
      await sleep(delay, undefined, { signal })
      delay = Math.min(delay * 2, 1500)
    }
  }
}

async function connectRunner(listener, device, port, secret, signal) {
  const socket = listener
    ? (await once(listener, "connection", { signal }))[0]
    : await connectPhone(device, port, signal)
  listener?.close()
  const destroy = () => socket.destroy()
  signal.addEventListener("abort", destroy, { once: true })
  try {
    signal.throwIfAborted()
    socket.on("error", destroy)
    socket.setTimeout(4000, destroy)
    const mac = (bytes) => createHmac("sha256", secret).update(bytes).digest()
    const proof = mac(await readBytes(socket, 36))
    socket.write(proof)
    if (!timingSafeEqual(mac(proof), await readBytes(socket, 32)))
      throw new Error("Invalid XCTest identity")
    signal.throwIfAborted()
    socket.setTimeout(0)
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  } finally {
    signal.removeEventListener("abort", destroy)
  }
}

// One serialized exchange per runner. Check the lease again just before writing.
// A timeout terminates the channel, never retries a possibly dispatched action.
export function observerChannel(socket) {
  let previous = Promise.resolve()
  async function request(command, beforeSend) {
    if (socket.destroyed) throw new Error("OBSERVER_CLOSED")
    const json = Buffer.from(JSON.stringify(command))
    if (json.length > 65536) throw new Error("INVALID_ACTION")
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(json.length)
    beforeSend?.()
    const deadline = setTimeout(() => socket.destroy(), 12000)
    let reply
    try {
      socket.write(Buffer.concat([prefix, json]))
      const header = (await readBytes(socket, 4)).readUInt32BE()
      const binary = Boolean(header & 0x80000000)
      const size = header & 0x7fffffff
      if (!size || size > (binary ? payloadLimits.video + 20 : MAX_CONTROL_BYTES))
        throw new Error("Invalid length")
      const bytes = await readBytes(socket, size)
      if (binary) {
        if (!["screenshot", "video.start", "video.frame"].includes(command.type))
          throw new Error("Unexpected binary reply")
        return bytes
      }
      reply = JSON.parse(bytes.toString())
    } catch {
      socket.destroy()
      throw new Error("OBSERVER_CLOSED")
    } finally {
      clearTimeout(deadline)
    }
    if (reply.error) throw new Error(reply.error)
    return reply
  }
  return (command = { type: "observe" }, beforeSend) => {
    const send = () => request(command, beforeSend)
    const result = previous.then(send, send)
    previous = result
    return result
  }
}

// Keep capture demand bounded to a single sample. XCTest and gestures share the
// main actor, so avoid accumulating a video backlog while an action is running.
export async function runnerVideo(request, { codec, bitrate }, receive, end) {
  const take = async (type) => {
    const packet = await request({ type, codec, bitrate })
    if (
      !Buffer.isBuffer(packet) ||
      packet.length <= 20 ||
      (packet.readUInt32BE(8) & 0x7fffffff) !== packet.length - 20
    )
      throw new Error("FORMAT_UNAVAILABLE")
    return {
      width: packet.readUInt32BE(),
      height: packet.readUInt32BE(4),
      keyframe: !!(packet[8] & 128),
      ptsUs: packet.readBigUInt64BE(12),
      data: packet.subarray(20),
    }
  }
  let first = await take("video.start")
  const { width, height } = first
  let closed = false,
    timer
  async function next() {
    if (closed) return
    const time = performance.now()
    try {
      const frame = await take("video.frame")
      if (closed) return
      if (frame.width !== width || frame.height !== height) return end("geometry_changed")
      receive(frame)
      timer = setTimeout(next, Math.max(0, 1000 / 6 - (performance.now() - time)))
    } catch {
      if (!closed) end("ended")
    }
  }
  return {
    width,
    height,
    // Deliver the probe keyframe only after the subscriber has its header.
    // Do not capture (or lose inter frames) while waiting for the media ticket.
    attached() {
      receive(first)
      first = undefined
      timer = setTimeout(next, 1000 / 6)
    },
    async close() {
      closed = true
      first = undefined
      clearTimeout(timer)
      try {
        await request({ type: "video.stop" })
      } catch (error) {
        // The encoder belongs to the single accepted channel. EOF itself
        // releases it, including a disconnect while awaiting video.stop.
        if (error.message !== "OBSERVER_CLOSED") throw error
      }
    },
  }
}

export async function launch(udid, config, signal, useRunnerVideo = false) {
  const deadline = AbortSignal.timeout(config.usb ? 180000 : 90000)
  const startup = AbortSignal.any([signal, deadline])
  for (let attempt = 0; ; attempt++) {
    const listener = config.usb ? undefined : createServer()
    try {
      startup.throwIfAborted()
      if (listener) {
        // Reserve the actual port throughout XCTest startup, with no probe/bind gap.
        listener.maxConnections = 1
        listener.listen(0, "127.0.0.1")
        await once(listener, "listening")
      }
      return await launchOnce(udid, config, startup, useRunnerVideo, listener)
    } catch (error) {
      if (signal.aborted) throw new Error("已取消 XCTest 启动")
      if (deadline.aborted) {
        if (config.usb)
          throw new Error(
            "等待 iPhone 测试服务超时。请检查 USB、开发者模式及 Xcode 中的设备准备进度。",
          )
        throw deadline.reason
      }
      // Xcode may finish successfully without ever starting the test. Only
      // repeat that case once, before any connection or device command.
      if (attempt || !(error instanceof EmptyRun)) throw error
    } finally {
      if (listener?.listening) listener.close()
    }
  }
}

class EmptyRun extends Error {}

async function launchOnce(udid, config, signal, useRunnerVideo, listener) {
  const { plan, usb } = config
  const port = listener?.address().port ?? randomInt(49152, 65536)
  const secret = randomUUID()
  const dir = await mkdtemp(join(await iosDirectory("run"), "ios-runner-"))
  const runner = spawn(
    "xcodebuild",
    [
      "test-without-building",
      "-xctestrun",
      plan,
      "-destination",
      `id=${udid}`,
      "-parallel-testing-enabled",
      "NO",
      "-test-timeouts-enabled",
      "NO",
      "-collect-test-diagnostics",
      "never",
      "-resultBundlePath",
      join(dir, "Runner.xcresult"),
    ],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        TEST_RUNNER_REINKIT_PORT: String(port),
        TEST_RUNNER_REINKIT_UDID: udid,
        TEST_RUNNER_REINKIT_NONCE: secret,
      },
    },
  )
  const exited = once(runner, "close")
  const stop = new AbortController()
  const startup = AbortSignal.any([signal, stop.signal])
  const progress =
    usb &&
    setTimeout(() => {
      console.log(
        "正在等待 Xcode 启动 iPhone 测试服务。请保持设备解锁，并检查手机上是否有信任提示。",
      )
    }, 8000)
  let socket
  async function close() {
    if (listener?.listening) listener.close()
    stop.abort()
    socket?.end()
    if (!socket) runner.kill()
    const kill = setTimeout(() => runner.kill("SIGKILL"), 5000)
    try {
      await exited
    } finally {
      clearTimeout(kill)
      await rm(dir, { recursive: true, force: true })
    }
  }
  try {
    const fail = ([code]) => {
      if (code === 0 && listener?.listening)
        throw new EmptyRun("XCTest finished without connecting to the simulator runtime")
      throw new Error(
        usb
          ? "无法启动 iPhone Runner，请解锁并检查配对、开发者模式和签名。"
          : "XCTest runner unavailable. Check the simulator and rebuild with make build-ios",
      )
    }
    socket = await Promise.race([
      connectRunner(listener, usb, port, secret, startup),
      exited.then(fail),
    ])
    const request = observerChannel(socket)
    const video = usb || useRunnerVideo
    const buttons = () => request({ type: "buttons" })
    return {
      powerButton: !usb && (await buttons()).power === true ? buttons : undefined,
      codecs: video ? ["avc1", "hvc1"] : config.codecs,
      observe: () => request(),
      touchSurface: () => request({ type: "touchSurface" }),
      screenshot: () => request({ type: "screenshot" }),
      ...(!usb && {
        application: (op, appId, check) => request({ type: `app.${op}`, appId }, check),
      }),
      perform: (command, scene, check) => request({ ...command, scene }, check),
      openVideo: video
        ? (options, receive, end) => runnerVideo(request, options, receive, end)
        : config.openVideo,
      closed: Promise.race([exited, new Promise((resolve) => socket.once("close", resolve))]),
      close,
    }
  } catch (error) {
    await close()
    throw error
  } finally {
    if (progress) clearTimeout(progress)
  }
}
