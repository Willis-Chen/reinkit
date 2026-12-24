import {
  type BrowserCommand,
  type BrowserFrame,
  BrowserInput,
  isKeyboardKey,
  KeyboardInput,
  watchBrowser,
} from "@reinkit/host"
import type { Pointer } from "./input.js"
import type { Command } from "./preview.js"
import { type Send, sample } from "./video.js"

export type WebRequest = { serial: string; id: number } & (
  | { type: "select"; platform: "web" }
  | {
      type: "webNavigate"
      stream: string
      operation: "back" | "forward" | "reload" | "navigate"
      url?: string
    }
  | { type: "webTab"; surfaceId: string; stream: string }
  | { type: "webControl"; enabled: boolean; stream: string }
  | { type: "webText"; text: string; stream: string }
  | { type: "webKey"; key: string; stream: string }
)
type Request = WebRequest | (Command & { serial: string })

class WebPreview {
  private view: Awaited<ReturnType<typeof watchBrowser>> | undefined
  private stream = ""
  private state = ""
  private height = 0
  private width = 0
  private stopped = false
  private down: Pointer | undefined
  private queue = Promise.resolve()
  private queued = 0
  private generation = 0
  private focus = 0

  constructor(
    readonly id: number,
    private readonly send: Send,
  ) {}
  async start(serial: string) {
    try {
      const view = await watchBrowser(serial, (frame) => this.render(frame))
      this.view = view
      if (this.stopped) view.close()
      await view.closed
    } catch {
      // Do not expose the local endpoint or driver error.
    }
    if (!this.stopped) {
      this.stop()
      await this.send({
        type: "error",
        id: this.id,
        message: "Web 共享已断开。请检查共享进程、投屏占用和 FFmpeg 编码器。",
      })
    }
  }
  private async render(frame: BrowserFrame) {
    if (this.stopped) return
    const { stream, width, height, surfaces, surfaceId, access, text, data } = frame
    const id = this.id
    const format = this.stream !== stream || this.width !== width || this.height !== height
    if (format) {
      this.down = undefined
      this.stream = stream
      this.width = width
      this.height = height
      if (data.length)
        await this.send({
          type: "format",
          id,
          stream,
          width,
          height,
          codec: "avc1",
          quality: "medium",
          touch: access === "held",
        })
    }
    const state = {
      type: "web",
      id,
      stream,
      surfaces,
      surfaceId,
      access,
      text,
      width,
      address: frame.address,
    }
    const key = JSON.stringify(state)
    if (key !== this.state) {
      this.state = key
      await this.send(state)
    }
    if (!data.length) return
    const { parameters, payload } = sample(data, "avc1", true)
    await this.send(
      { type: "frame", id, stream, parameters, pts: Math.round(performance.now() * 1000) },
      payload,
    )
  }
  private pointer(event: Pointer) {
    if (event.phase === "down") {
      this.down = event
      return
    }
    if (event.phase === "move") return
    const down = this.down
    this.down = undefined
    if (event.phase === "wheel") {
      return BrowserInput.scroll(-(event.dx ?? 0) * 48, -(event.dy ?? 0) * 48)
    }
    if (
      !down ||
      event.phase !== "up" ||
      down.stream !== event.stream ||
      Math.hypot((event.x - down.x) * this.width, (event.y - down.y) * this.height) > 12
    )
      return
    return BrowserInput.click(
      Math.min(this.width - 1, Math.floor(event.x * this.width)),
      Math.min(this.height - 1, Math.floor(event.y * this.height)),
    )
  }
  dispatch(request: Request) {
    if (this.stopped || !("stream" in request) || request.stream !== this.stream) return
    const { stream } = request
    let cmd: BrowserCommand
    switch (request.type) {
      case "keyboardBlur":
        this.focus++
        return
      case "webNavigate":
        if (!["back", "forward", "reload", "navigate"].includes(request.operation)) return
        cmd = {
          type: "input",
          stream,
          action: BrowserInput.navigation(request.operation, request.url),
        }
        break
      case "webControl":
        cmd = { type: request.enabled ? "take" : "release", stream }
        break
      case "webTab":
        cmd = { type: "tab", surfaceId: request.surfaceId, stream }
        break
      case "pointer": {
        const action = this.pointer(request)
        if (!action) return
        cmd = { type: "input", stream, action }
        break
      }
      case "webText":
        cmd = { type: "input", stream, action: KeyboardInput.text(request.text) }
        break
      case "webKey":
        if (!isKeyboardKey(request.key)) return
        cmd = {
          type: "input",
          stream,
          action: KeyboardInput.press(request.key),
        }
        break
      default:
        return
    }
    if (cmd.type === "input" && this.queued >= 16) {
      return this.send({
        type: "inputError",
        id: this.id,
        stream,
        message: "输入过快，部分操作未发送。",
      })
    }
    if (cmd.type === "release" || cmd.type === "tab") this.generation++
    const generation = this.generation
    const focus = this.focus
    const typing = request.type === "webText" || request.type === "webKey"
    this.queued++
    this.queue = this.queue.then(async () => {
      this.queued--
      if (
        this.stopped ||
        stream !== this.stream ||
        (typing && focus !== this.focus) ||
        (cmd.type === "input" && generation !== this.generation)
      )
        return
      const ok = await this.view?.command(cmd)
      if (!ok)
        await this.send({
          type: "inputError",
          id: this.id,
          stream,
          message:
            request.type === "webNavigate"
              ? "无法导航，请检查网址、授权来源和控制权。"
              : "操作未确认，请检查页面和控制权。",
        })
      else if (cmd.type === "input") await this.send({ type: "inputDone", id: this.id, stream })
    })
    return this.queue
  }
  stop() {
    this.stopped = true
    this.view?.close()
  }
}

export class BrowserWall {
  private readonly active = new Map<string, WebPreview>()
  constructor(private readonly send: Send) {}
  async dispatch(request: Request) {
    const { id, serial } = request
    const old = this.active.get(serial)
    if (request.type === "select") {
      if (request.platform !== "web" || (old && old.id >= id)) return
      old?.stop()
      const preview = new WebPreview(id, this.send)
      this.active.set(serial, preview)
      await preview.start(serial)
      if (this.active.get(serial) === preview) this.active.delete(serial)
    } else if (old?.id === id) {
      if (request.type === "stop") old.stop()
      else await old.dispatch(request)
    }
  }
  close() {
    for (const view of this.active.values()) view.stop()
    this.active.clear()
  }
}
