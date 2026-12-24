import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import type { Page } from "playwright-core"
import { ffmpegExecutable } from "../ffmpeg.js"

export type Picture = { width: number; height: number; data: Buffer }
type Raw = { data: Buffer; viewportWidth: number; viewportHeight: number }

// One persistent encoder per *watched* page. The driver's compressed frames stay
// inside the local encoder pipeline. Only independently decodable AVC leaves it.
function encoder(output: (data: Buffer) => void, failed: () => void) {
  const proc = spawn(
    ffmpegExecutable(),
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "mpjpeg",
      "-fflags",
      "+noparse+nofillin",
      "-probesize",
      "32",
      "-analyzeduration",
      "1",
      "-threads",
      "1",
      "-i",
      "pipe:0",
      "-map",
      "0:v",
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-tune",
      "zerolatency",
      "-g",
      "1",
      "-threads",
      "2",
      "-flush_packets",
      "1",
      "-f",
      "tee",
      "[f=h264]pipe:1|[f=framecrc]pipe:3",
    ],
    { stdio: ["pipe", "pipe", "ignore", "pipe"] },
  )
  const { stdin, stdout } = proc
  if (!stdin || !stdout) throw new Error("ENCODER_UNAVAILABLE")
  let closed = false
  let length = 0
  let total = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const chunks: Buffer[] = []
  const close = () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    proc.kill("SIGKILL")
  }
  const fail = () => {
    if (closed) return
    close()
    failed()
  }
  proc.on("error", fail).on("close", fail)
  stdin.on("error", fail)
  // framecrc supplies exact access unit sizes, including the last frame
  // of a static page. Never wait for the *next* picture to delimit this one.
  function drain() {
    if (total > 8 * 1024 * 1024 || (length && total > length)) return fail()
    if (!length || length !== total || closed) return
    clearTimeout(timer)
    const bytes = Buffer.concat(chunks)
    chunks.length = total = length = 0
    output(bytes)
  }
  stdout.on("error", fail).on("data", (chunk: Buffer) => {
    chunks.push(chunk)
    total += chunk.length
    drain()
  })
  const sizes = proc.stdio[3]
  if (!sizes || !("readable" in sizes)) throw new Error("ENCODER_UNAVAILABLE")
  createInterface({ input: sizes })
    .on("error", fail)
    .on("line", (line) => {
      if (line.startsWith("#")) return
      length = Number(line.split(",")[4])
      if (!Number.isSafeInteger(length) || length <= 0) return fail()
      drain()
    })
  timer = setTimeout(fail, 10000)
  stdin.write("--frame\r\n")
  return {
    close,
    write(data: Buffer) {
      clearTimeout(timer)
      timer = setTimeout(fail, 5000)
      stdin.write(`Content-Type: image/jpeg\r\nContent-Length: ${data.length}\r\n\r\n`)
      stdin.write(data)
      stdin.write("\r\n--frame\r\n")
    },
  }
}

export function capture(page: Page, output: (frame: Picture) => void, failed: () => void) {
  let stopped = false
  let pending: Raw | undefined
  let active: Raw | undefined
  const codec = encoder((data) => {
    if (stopped || !active) return
    output({ width: active.viewportWidth, height: active.viewportHeight, data })
    active = undefined
    pump()
  }, failed)
  function pump() {
    if (stopped || active || !pending) return
    active = pending
    pending = undefined
    codec.write(active.data)
  }
  // Round the capture bounds up so odd CSS dimensions do not force
  // Playwright to downscale the entire page before encoding.
  const { width, height } = page.viewportSize() ?? { width: 1280, height: 800 }
  const recording = page.screencast
    .start({
      size: { width: width + (width % 2), height: height + (height % 2) },
      fps: 12,
      quality: 80,
      onFrame(frame) {
        if (stopped) return
        pending = frame
        pump()
      },
    })
    .catch(() => {
      if (!stopped) failed()
    })
  return async () => {
    stopped = true
    codec.close()
    const own = await recording
    await own?.dispose().catch(() => {})
  }
}
