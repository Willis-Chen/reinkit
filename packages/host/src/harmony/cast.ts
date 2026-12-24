import { randomInt } from "node:crypto"
import { type ClientHttp2Session, connect } from "node:http2"
import { isIP } from "node:net"
import { channel, parseHdcSource } from "../hdc/channel.js"
import type { HdcLink } from "../hdc/transport.js"
import { reserve } from "./actions.js"
import { accessUnits, pictureSize } from "./cast-codec.js"
import type { Capture, HarmonyStream } from "./media.js"
import { type VideoProfile, videoProfile } from "./profile.js"
import type { HarmonyInfo } from "./uitest.js"

// hosScrcpy 1.0.18-beta / libscrcpy_server_unix_6.6-20260418.z.so
export const castingExtension = {
  name: "libscreen_casting.z.so",
  sha256: "98bbc964fef1c4d17b446ec717102b855d09224b23fc1872bf70e1f928d010dd",
} as const
const destination = "localabstract:scrcpy_grpc_socket"
const launch = `uitest start-daemon singleness --extension-name ${castingExtension.name}`
const check = `[ "$(sha256sum /data/local/tmp/${castingExtension.name} 2>/dev/null | cut -d' ' -f1)" = "${castingExtension.sha256}" ]`
type Device = Pick<HdcLink, "source" | "key">
const list = async (source: string) =>
  (await channel(source, "", "fport ls")).split(/\r?\n/).map((row) => row.trim().split(/\s+/))

export async function installedCapture(
  device: Device,
  info: HarmonyInfo,
): Promise<Capture | undefined> {
  if (info.api !== 26 || !info.abi.split(",").includes("arm64-v8a")) return
  const { source, key } = device
  if ((await channel(source, key, `shell if ${check}; then echo VERIFIED; fi`)) !== "VERIFIED")
    return
  return async (link, options, signal) => {
    if (link.source !== source || link.key !== key) throw new Error("TARGET_MISMATCH")
    return openCast(device, videoProfile(options), signal)
  }
}

async function startExtension({ source, key }: Device, profile: VideoProfile) {
  const { scale, fps, bitrate, repeatMs } = profile
  const command = `${launch} -scale ${scale} -frameRate ${fps} -bitRate ${bitrate} -p 5000 -iFrameInterval 1000 -repeatInterval ${repeatMs}`
  // UITest daemonizes. $! is the launcher, not the video process. Identify the
  // new daemon by its exact argv, PID and kernel start time before cleanup.
  const socket = "grep -q 'scrcpy_grpc_socket' /proc/net/unix"
  const match = (pid: string) => `ps -A -o PID,ARGS | grep '^ *${pid} [^ ]*${command} *$'`
  const script = [
    `if ! ${check}; then echo CHANGED; exit; fi`,
    `if [ ! -r /proc/net/unix ] || ${socket} || ps -A -o ARGS | grep -q '^[^ ]*${launch} '; then echo BUSY; exit; fi`,
    `/system/bin/${command} </dev/null >/dev/null 2>&1 &`,
    `for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.1; if ${socket}; then break; fi; done`,
    `set -- $(${match("[0-9]*")})`,
    `if [ -n "$1" ]; then echo STARTED "$1" "$(cut -d' ' -f22 /proc/$1/stat)"; fi`,
    `if ${socket}; then echo READY; fi`,
  ].join("\n")
  const result = await channel(source, key, `shell ${script}`)
  if (result === "BUSY") throw new Error("MEDIA_BUSY")
  const created = /^STARTED ([1-9]\d{0,8}) ([1-9]\d*)\r?\n?/.exec(result)
  if (!created?.[1] || !created[2]) throw new Error("CAST_START_FAILED")
  const [, pid, stamp] = created
  const stop = async () => {
    const guard = `[ "$(cut -d' ' -f22 /proc/${pid}/stat 2>/dev/null)" = "${stamp}" ] && ${match(pid)} >/dev/null`
    const cmd = `if ${guard}; then kill -9 ${pid} >/dev/null 2>&1; sleep 0.15; fi; if ! ( ${guard} ); then echo RELEASED; fi`
    if ((await channel(source, key, `shell ${cmd}`)) !== "RELEASED")
      throw new Error("VIDEO_CLEANUP_UNCONFIRMED")
  }
  if (!result.endsWith("READY")) {
    await stop()
    throw new Error("CAST_START_FAILED")
  }
  return stop
}

async function forward(device: Device, profile: VideoProfile, signal: AbortSignal) {
  const { source, key } = device
  const rows = await list(source)
  const video = (row: string[]) => row[0] === key && row[2] === destination
  if (rows.some(video)) throw new Error("MEDIA_BUSY")
  const used = new Set(rows.map((row) => row[1]))
  signal.throwIfAborted()
  const stop = await startExtension(device, profile)
  let local: string | undefined
  const ours = (row: string[]) => video(row) && row[1] === local && row[3] === "[Forward]"
  async function remove() {
    if (!local) return stop()
    let current = await list(source)
    if (current.some(ours)) {
      await channel(source, "", `fport rm ${local} ${destination}`)
      current = await list(source)
    }
    if (current.some(video)) throw new Error("VIDEO_CLEANUP_UNCONFIRMED")
    await stop()
  }
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      signal.throwIfAborted()
      const port = randomInt(40000, 60000)
      if (used.has(`tcp:${port}`)) continue
      local = `tcp:${port}`
      used.add(local)
      let reply: string
      try {
        reply = await channel(source, key, `fport ${local} ${destination}`)
      } catch (err) {
        // Only an explicit bind failure proves no rule was created.
        if (!(err instanceof Error && err.message === "HDC_PORT_BUSY")) throw err
        local = undefined
        if ((await list(source)).some(video)) throw new Error("MEDIA_BUSY")
        continue
      }
      if (!/^Forwardport result:\s*OK\.?$/i.test(reply) || !(await list(source)).some(ours))
        throw new Error("CAST_FORWARD_FAILED")
      signal.throwIfAborted()
      return { port, remove }
    }
    throw new Error("CAST_FORWARD_FAILED")
  } catch (err) {
    await remove()
    throw err
  }
}
function rpc(session: ClientHttp2Session, method: "onStart" | "onRequestIDRFrame" | "onEnd") {
  const call = session.request({
    ":method": "POST",
    ":path": `/ScrcpyService/${method}`,
    "content-type": "application/grpc",
    te: "trailers",
  })
  call.on("error", () => {})
  call.on("response", (h) => {
    if (h[":status"] !== 200 || !String(h["content-type"]).startsWith("application/grpc"))
      call.destroy(new Error("INVALID_CAST_RESPONSE"))
  })
  call.end(Buffer.alloc(5))
  return call
}

async function openCast(
  device: Device,
  profile: VideoProfile,
  signal: AbortSignal,
): Promise<HarmonyStream> {
  const unlock = await reserve(device.key, "video")
  let remove: (() => Promise<void>) | undefined
  let client: ClientHttp2Session | undefined
  let stop: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const close = () => {
    stop ??= cleanup()
    return stop
  }
  const abort = () => {
    void close().catch(() => {})
  }
  async function cleanup() {
    clearTimeout(timer)
    signal.removeEventListener("abort", abort)
    try {
      if (client && !client.destroyed && !client.closed && !client.connecting) {
        const call = rpc(client, "onEnd")
        await new Promise<void>((resolve) => {
          const deadline = setTimeout(resolve, 1200)
          call.on("close", () => {
            clearTimeout(deadline)
            resolve()
          })
          call.resume()
        })
      }
    } finally {
      client?.destroy()
      try {
        await remove?.()
      } finally {
        await unlock()
      }
    }
  }
  try {
    const rule = await forward(device, profile, signal)
    remove = rule.remove
    signal.throwIfAborted()
    const { host } = parseHdcSource(device.source)
    const authority = isIP(host) === 6 ? `[${host}]` : host
    // Cover the bandwidth-delay product of a remote 16 Mbps stream. Both
    // HTTP/2 windows otherwise stall large IDRs after the first 64 KiB.
    const window = 2 * 1024 * 1024
    const session = connect(`http://${authority}:${rule.port}`, {
      settings: { initialWindowSize: window },
    })
    session.once("connect", () => {
      if (!session.closed && !session.destroyed) session.setLocalWindowSize(window)
    })
    client = session
    session.on("error", () => session.destroy())
    signal.addEventListener("abort", abort, { once: true })
    const stream = rpc(session, "onStart")
    timer = setTimeout(() => session.destroy(), 10000)
    const units = accessUnits(stream)
    // A stationary launcher may not produce an IDR until requested explicitly.
    const keyframe = setTimeout(() => {
      if (!session.closed && !session.destroyed && !signal.aborted)
        rpc(session, "onRequestIDRFrame").resume()
    }, 800)
    const first = await units.next().finally(() => clearTimeout(keyframe))
    clearTimeout(timer)
    if (first.done) throw new Error("CAST_NO_KEYFRAME")
    const size = pictureSize(first.value.data)
    signal.throwIfAborted()
    return {
      ...size,
      frames: (async function* () {
        yield first.value
        yield* units
      })(),
      requestKeyframe() {
        if (!session.closed && !session.destroyed) rpc(session, "onRequestIDRFrame").resume()
      },
      async confirmIdle() {
        if (session.closed || session.destroyed || stream.closed || stream.destroyed) return false
        return new Promise<boolean>((resolve) => {
          const call = rpc(session, "onRequestIDRFrame")
          const deadline = setTimeout(() => call.destroy(), 1200)
          call.on("trailers", (headers) => resolve(headers["grpc-status"] === "0"))
          call.on("close", () => {
            clearTimeout(deadline)
            resolve(false)
          })
          call.resume()
        })
      },
      close,
    }
  } catch (err) {
    await close()
    if (err instanceof Error && /^[A-Z_]+$/.test(err.message)) throw err
    throw new Error("CAST_UNREACHABLE")
  }
}
