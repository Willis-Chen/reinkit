import { setTimeout as sleep } from "node:timers/promises"
import {
  type DeviceSession,
  type EmulatorMicrophone,
  installApk,
  installHap,
  installIOSApp,
  isHdcSource,
  type MediaSubscription,
  RemoteError,
  type RuntimeSession,
} from "@reinkit/host"
import { Accessibility } from "./accessibility.js"
import { AndroidIme } from "./android-ime.js"
import { monitorAudio, Notice, type OpenSession } from "./audio.js"
import {
  ButtonBatch,
  IOSGestureController,
  type Navigation,
  type Pointer,
  PointerController,
} from "./input.js"
import { type Keyboard, sendKeyboard } from "./keyboard.js"
import { type Rotation, rotateDevice } from "./rotation.js"
import { renderVideo, type Send, type VideoOptions } from "./video.js"

export type Command = { id: number } & (
  | ({ type: "select"; platform: "ios" | "android" | "harmony"; serial: string } & VideoOptions)
  | ({ type: "configure" } & VideoOptions)
  | {
      type: "install"
      stream: string
      path: string
      package?: string
      replace?: boolean
      testOnly?: boolean
    }
  | { type: "rotate"; stream: string; target: Rotation }
  | { type: "listen"; target: string }
  | { type: "hostMic"; enabled: boolean }
  | { type: "navigate"; stream: string; key: Navigation }
  | { type: "tree"; stream: string }
  | { type: "press"; stream: string; observationId: string; ref: string }
  | Pointer
  | Keyboard
  | { type: "keyboardBlur"; stream: string }
  | { type: "snapshot"; stream: string; treeRequest: string }
  | { type: "mute" | "stop" | "cloudReconnect" | "cloudRepair" }
)

function touchCode(error: unknown) {
  return error instanceof RemoteError
    ? error.detail.data?.code
    : error instanceof Error
      ? error.message
      : undefined
}

function touchMessage(error: unknown) {
  switch (touchCode(error)) {
    case "STALE_OBSERVATION":
    case "UI_CHANGED":
    case "Geometry changed":
      return "画面或前台应用已变化，本次触控未发送。"
    case "Gesture expired":
    case "Contact expired":
      return "手势已过期，本次触控未发送。"
    case "CONTROL_LOST":
    case "CONTROL_BUSY":
      return "设备控制权不可用，请稍后再试。"
    case "INVALID_ACTION":
      return "设备不支持本次手势。"
    default:
      return message(error, "触控未确认，请先查看设备画面，避免重复操作。")
  }
}

function transientTouch(error: unknown) {
  const code = touchCode(error)
  return (
    code === "STALE_OBSERVATION" ||
    code === "INPUT_UNCONFIRMED" ||
    code === "Geometry changed" ||
    code === "Contact expired"
  )
}

function message(error: unknown, fallback: string) {
  if (error instanceof Notice) return error.message
  if (error instanceof RemoteError) {
    switch (error.detail.data?.code) {
      case "HARMONY_VIDEO_NOT_PREPARED":
        return "鸿蒙视频尚未就绪。请检查官方驱动和投屏通道，基础操作仍可通过 SDK 使用。"
      case "CAST_FORWARD_FAILED":
      case "CAST_UNREACHABLE":
        return "鸿蒙视频转发不可达，请检查设备宿主机的转发地址和网络。"
      case "CAST_START_FAILED":
      case "CAST_NO_KEYFRAME":
        return "鸿蒙投屏未收到可解码的首帧，请检查投屏扩展和设备状态。"
      case "ALREADY_INSTALLED":
        return "此应用已安装。需要更新时请勾选「允许覆盖安装」。"
      case "PROTECTED_PACKAGE":
        return "不能替换系统 Shell 或 ReinKit。"
      case "INVALID_APK":
        return "无法解析 APK，请检查安装包。"
      case "NO_FOCUSED_EDITOR":
        return "设备没有报告当前输入焦点。"
      case "EDITOR_UNAVAILABLE":
        return "暂时无法确认设备的输入焦点，请重新点击输入框。"
      case "STALE_EDITOR":
        return "输入框已切换，文字未发送。"
      case "CONTROL_BUSY":
        return "设备控制权正被占用，请稍后再试。"
      case "MEDIA_BUSY":
        return "设备正在使用其他投流配置，请关闭其他订阅后重试。"
      case "CAPABILITY_UNAVAILABLE":
        return "当前设备不支持此配置。"
      case "FORMAT_UNAVAILABLE":
        return "设备不支持此编码，请切换编码或降低画质。"
    }
  }
  if (error instanceof Error) {
    if (error.message === "UITEST_INPUT_FAILED") return "设备拒绝了触控指令，请检查系统调试授权。"
    if (error.message === "HDC_UNREACHABLE" || error.message === "HDC_COMMAND_FAILED")
      return "HDC 设备连接异常，请检查连接。"
    if (error.message === "INVALID_TARGET") return "点击超出画面或滑动参数不受支持。"
    switch (error.message) {
      case "APK_ID_REQUIRED":
        return "未找到 Android SDK，请在安装选项中填写包名。"
      case "INVALID_PACKAGE":
        return "请检查安装包的格式和包名。"
      case "HDC_TOOL_REQUIRED":
        return "未找到 hdc，请安装 DevEco Studio 或设置 HDC_PATH。"
      case "HDC_SIGNATURE_REJECTED":
        return "设备拒绝了 HAP 签名（9568257），请使用为此设备签名的安装包。"
      case "iOS Simulator startup failed: prepare":
        return "无法准备 iOS 控制服务。请检查模拟器是否已开机，Xcode 和模拟器 SDK 是否可用。"
      case "iOS Simulator startup failed: runner":
        return "未能与模拟器中的 XCTest Runner 建立连接。请确认模拟器已就绪后重连。"
      case "iOS Simulator startup failed: publish":
        return "无法发布 iOS 控制服务。请检查本机磁盘空间和用户目录写入权限。"
      case "iOS Simulator startup failed: timeout":
        return "启动 iOS 控制服务超时。请确认 Xcode 和模拟器已就绪后重连。"
      case "iOS Simulator startup failed":
        return "无法启动 iOS 控制服务。请检查 Xcode 和模拟器是否已就绪，然后重连。"
    }
    if (error.message === "TARGET_MISMATCH") return "设备身份不匹配，已停止连接。"
    if (error.message === "Non-root shell required") return "需要非 Root 的 Android Shell。"
    if (error.message === "Runtime needs bootstrap")
      return "设备尚未就绪，请先运行 make runtime-start SERIAL=设备序列号。"
  }
  return fallback
}

type Connection = {
  id: number
  serial: string
  session: DeviceSession
  runtime?: RuntimeSession
  send: Send
  keys?: Navigation[]
  ime?: AndroidIme
  pointer?: PointerController | IOSGestureController
  accessibility?: Accessibility
  video?: MediaSubscription
  options: VideoOptions
  microphone?: EmulatorMicrophone
  micActive?: boolean
  audio?: { controller: AbortController; done: Promise<void> }
}

export class Preview {
  private active: Connection | undefined
  private installation: AbortController | undefined
  private startup: AbortController | undefined
  private queue = Promise.resolve()
  private applying = false
  private closing = false

  get androidRuntime() {
    return this.active?.runtime && !isHdcSource(this.active.serial)
      ? this.active.runtime
      : undefined
  }

  get disconnected() {
    return this.active?.session.connected === false
  }
  private focus = 0
  private typing: (Keyboard & { id: number; text: string }) | undefined
  private buttons: ButtonBatch | undefined
  private gestureEpoch = 0
  private pending: (Pointer & { id: number }) | undefined

  constructor(
    private readonly open: OpenSession,
    private readonly send: Send,
    private readonly findMicrophone: (serial: string) => Promise<EmulatorMicrophone | undefined>,
    private readonly openIOS: (serial: string, signal: AbortSignal) => Promise<DeviceSession>,
    private readonly openHarmony: (...args: Parameters<OpenSession>) => Promise<RuntimeSession>,
  ) {}

  // Serialize opens and teardown, never the long-running frame readers or consent wait.
  dispatch(command: Command) {
    if (command.type === "select" || command.type === "stop") {
      this.startup?.abort()
      this.installation?.abort()
    }
    const startup =
      command.type === "select" && command.platform === "ios" ? new AbortController() : undefined
    if (startup) this.startup = startup
    const install = command.type === "install" ? new AbortController() : undefined
    if (install) {
      if (this.installation) return this.queue
      this.installation = install
    }
    if (command.type === "keyboardBlur") {
      if (this.active?.id === command.id && this.active.video?.streamId === command.stream) {
        this.focus++
        this.typing = undefined
      }
      return Promise.resolve()
    }
    if (command.type === "select" || command.type === "stop" || command.type === "configure") {
      this.focus++
      this.gestureEpoch++
    }
    if (command.type === "pointer") command.time = performance.now()
    if (command.type === "tree") {
      const c = this.active
      if (
        !this.applying &&
        c?.id === command.id &&
        !c.pointer?.active &&
        c.accessibility?.stream === command.stream
      )
        return c.accessibility.refresh()
      return Promise.resolve()
    }
    const focus = this.focus
    const time = performance.now()
    const text = this.typing
    this.typing = undefined
    if (command.type === "keyboard" && "text" in command) {
      if (
        text &&
        text.id === command.id &&
        text.stream === command.stream &&
        text.text.length + command.text.length <= 512
      ) {
        text.text += command.text
        this.typing = text
        return this.queue
      }
      this.typing = command
    }
    // Invalidate even batches already waiting for the lease or a previous receipt.
    if (
      command.type === "pointer" &&
      command.phase === "cancel" &&
      command.id === this.active?.id &&
      command.stream === this.active.pointer?.stream
    )
      this.gestureEpoch++
    let buttons: ButtonBatch | undefined
    if (
      command.type === "pointer" &&
      command.id === this.active?.id &&
      this.androidRuntime &&
      (command.phase === "down" || command.phase === "up") &&
      this.active.pointer?.stream === command.stream
    ) {
      if (this.buttons?.append(command)) return this.queue
      if (command.phase === "down") {
        const epoch = this.gestureEpoch
        const pointer = this.active.pointer
        buttons = new ButtonBatch(
          command,
          () => !this.closing && epoch === this.gestureEpoch && this.active?.pointer === pointer,
        )
      }
    }
    this.buttons = buttons
    // A blocked device needs only the latest move. Never merge across a button or stream boundary.
    const pending = this.pending
    if (command.type === "pointer" && (command.phase === "move" || command.phase === "wheel")) {
      if (
        pending &&
        pending.id === command.id &&
        pending.stream === command.stream &&
        pending.phase === command.phase
      ) {
        pending.x = command.x
        pending.y = command.y
        if (command.phase === "wheel") {
          pending.dx = (pending.dx ?? 0) + (command.dx ?? 0)
          pending.dy = (pending.dy ?? 0) + (command.dy ?? 0)
        }
        return this.queue
      }
      this.pending = command
    } else this.pending = undefined
    return this.enqueue(command.id, async () => {
      if (this.closing) return
      if (command === this.typing) this.typing = undefined
      if (command === this.pending) this.pending = undefined
      this.applying = true
      try {
        if (command.type === "keyboard") {
          const c = this.active
          const video = c?.video
          const current = () => this.focus === focus && this.active === c && c?.video === video
          if (
            c?.id !== command.id ||
            video?.format.kind !== "video" ||
            command.stream !== video.streamId ||
            !c.pointer ||
            !current()
          )
            return
          try {
            // Allow time to attach the Android IME only after an input leaves the queue.
            const checkAge = (limit: number) => {
              if (performance.now() - time > limit) throw new Notice("设备响应慢，未发送过期输入。")
            }
            checkAge(3000)
            const maySwitch = c.ime && "text" in command && /[^ -~]/.test(command.text)
            if (c.pointer.active) throw new Notice("请先结束手势。")
            c.accessibility?.invalidate()
            await sendKeyboard(
              c.session,
              !c.runtime ? "ios" : isHdcSource(c.serial) ? "harmony" : "android",
              video.format,
              command,
              () => {
                if (!current()) return false
                checkAge(maySwitch ? 12000 : 3000)
                return true
              },
              c.ime,
            )
            if (current()) await c.send({ type: "inputDone", stream: command.stream })
          } catch (error) {
            if (focus !== this.focus) return
            this.focus++
            this.typing = undefined
            await c.send({
              type: "inputError",
              stream: command.stream,
              message: message(error, "键盘输入未确认，请检查输入框和设备键盘。"),
            })
          }
        } else await this.apply(command, startup?.signal ?? install?.signal, buttons)
      } finally {
        if (install) this.installation = undefined
        this.applying = false
      }
    })
  }

  private enqueue(id: number, task: () => Promise<void>) {
    this.queue = this.queue.then(task).catch(async (error) => {
      let reason = message(error, "无法投屏。请检查设备连接、Runtime 和视频配置。")
      try {
        await this.disconnect()
      } catch {
        // A physically disconnected device may reject both media.close and tunnel removal.
        reason = "与设备失去连接，未能确认会话清理。请刷新设备列表后重连。"
      }
      const permanent = [
        "TARGET_MISMATCH",
        "HARMONY_VIDEO_NOT_PREPARED",
        "CAPABILITY_UNAVAILABLE",
        "FORMAT_UNAVAILABLE",
        "Non-root shell required",
        "Runtime needs bootstrap",
      ]
      await this.send({
        id,
        type: "error",
        message: reason,
        ...(permanent.includes(touchCode(error) ?? "") && { retryable: false }),
      })
    })
    return this.queue
  }

  private async apply(command: Command, signal?: AbortSignal, buttons?: ButtonBatch) {
    const { id } = command
    if (command.type === "select") {
      await this.disconnect()
      const { serial, quality, codec } = command
      const harmony = isHdcSource(serial)
      const probe =
        signal || harmony ? undefined : this.findMicrophone(serial).catch(() => undefined)
      let session: DeviceSession
      let runtime: RuntimeSession | undefined
      if (signal) {
        if (signal.aborted) return
        try {
          session = await this.openIOS(serial, signal)
        } catch (error) {
          if (signal.aborted) return
          throw error
        } finally {
          if (this.startup?.signal === signal) this.startup = undefined
        }
        if (signal.aborted) return session.close()
      } else {
        runtime = await (harmony ? this.openHarmony : this.open)(serial, {
          permissions: ["display.stream", "control", "ui.observe", "input.text"],
          required: ["display.stream"],
        })
        session = runtime
      }
      const connection: Connection = {
        id,
        session,
        ...(runtime ? { runtime } : {}),
        serial,
        options: { quality, codec },
        send: (header, bytes) => this.send({ ...header, id }, bytes),
      }
      this.active = connection
      await this.startVideo(connection, connection.options)
      const microphone = await probe
      if (microphone) {
        connection.microphone = microphone
        await connection.send({ type: "hostMicAvailable" })
      }
      return
    }
    const current = this.active
    if (!current || current.id !== id) return
    switch (command.type) {
      case "install": {
        if (!signal || signal.aborted || command.stream !== current.video?.streamId) return
        let warning: string | undefined
        try {
          await current.pointer?.cancel()
          current.accessibility?.invalidate()
          const { serial, runtime, session } = current
          if (runtime && !isHdcSource(serial)) {
            const permissions: Parameters<OpenSession>[1]["permissions"] = [
              "files",
              "app.manage",
              "control",
            ]
            const admin = await this.open(serial, { permissions, required: permissions })
            try {
              if (admin.binding.runtimeId !== runtime.binding.runtimeId)
                throw new Notice("设备已重启，请先重新连接。")
              await installApk(admin, command.path, { ...command, signal })
            } finally {
              await admin.close()
            }
          } else {
            await session.acquireControl()
            try {
              signal.throwIfAborted()
              if (runtime) await installHap(serial, command.path, command.replace)
              else await installIOSApp(serial, command.path)
            } finally {
              await session.releaseControl()
            }
          }
        } catch (error) {
          warning = message(error, "安装未确认，请检查设备、包名、签名和系统版本。")
        }
        await current.send({ type: "installation", stream: command.stream, message: warning })
        break
      }
      case "snapshot": {
        const controls = current.accessibility
        if (!controls || controls.stream !== command.stream || !command.treeRequest) return
        if (current.pointer?.active) {
          await current.send({
            type: "snapshot",
            stream: command.stream,
            treeRequest: command.treeRequest,
            message: "请先结束手势再读取。",
          })
          return
        }
        await controls.refresh(command.treeRequest)
        break
      }
      case "press": {
        const controls = current.accessibility
        if (!current.pointer || !controls || controls.stream !== command.stream) return
        try {
          if (current.pointer?.active) throw new Notice("请先结束手势。")
          await controls.press(command.observationId, command.ref)
          await current.send({ type: "inputDone", stream: command.stream })
        } catch (error) {
          await current.send({
            type: "inputError",
            stream: command.stream,
            message: message(error, "控件操作未确认，请重新读取界面。"),
          })
        }
        break
      }
      case "navigate":
      case "pointer": {
        if (!current.pointer || current.pointer.stream !== command.stream) return
        if (command.type === "navigate" && !current.keys?.includes(command.key)) return
        if (command.type === "navigate" || command.phase === "down" || command.phase === "wheel")
          current.accessibility?.invalidate()
        try {
          const confirmed = async () => {
            current.accessibility?.invalidate()
            await current.send({ type: "inputDone", stream: command.stream })
          }
          const result =
            command.type === "navigate"
              ? await current.pointer.navigate(command.key)
              : await current.pointer.handle(command, buttons, confirmed)
          if (
            result &&
            (command.type === "navigate" || command.phase === "up" || command.phase === "wheel")
          )
            await confirmed()
        } catch (error) {
          // A superseded frame or missing acknowledgement is not a confirmed
          // device fault. Keep the receipt, never retry or report success.
          if (command.type === "pointer" && isHdcSource(current.serial) && transientTouch(error)) {
            current.accessibility?.invalidate()
            return
          }
          await current.send({
            type: "inputError",
            stream: command.stream,
            message: touchMessage(error),
          })
        }
        break
      }
      case "rotate": {
        const video = current.video
        if (
          !current.runtime ||
          isHdcSource(current.serial) ||
          video?.streamId !== command.stream ||
          video.format.kind !== "video"
        )
          return
        let warning: string | undefined
        try {
          await current.pointer?.cancel()
          current.accessibility?.invalidate()
          await rotateDevice(
            this.open,
            current.serial,
            current.runtime.binding.runtimeId,
            video.format.geometryVersion,
            command.target,
          )
        } catch (error) {
          warning = message(error, "未能确认设备旋转结果，请检查画面和控制权。")
        }
        await current.send({ type: "rotation", stream: command.stream, message: warning })
        break
      }
      case "configure": {
        const previous = current.options
        await this.stopVideo(current)
        try {
          await this.startVideo(current, { quality: command.quality, codec: command.codec })
        } catch (error) {
          await this.startVideo(
            current,
            previous,
            `${message(error, "新配置不可用。")}已恢复原配置。`,
          )
        }
        break
      }
      case "hostMic": {
        const mic = current.microphone
        if (!mic || typeof command.enabled !== "boolean") {
          await current.send({
            type: "hostMic",
            enabled: false,
            message: "当前设备不支持宿主机麦克风。",
          })
          break
        }
        let warning: string | undefined
        if (command.enabled && !current.micActive) {
          // Even if the acknowledgement is lost, try to turn it back off.
          current.micActive = true
          try {
            await mic.setEnabled(true)
          } catch {
            warning =
              (await this.stopMicrophone(current)) ??
              "未能开启麦克风，请检查模拟器和 Mac 录音权限。"
          }
        } else if (!command.enabled) {
          warning = await this.stopMicrophone(current)
        }
        await current.send({
          type: "hostMic",
          enabled: Boolean(current.micActive),
          message: warning,
        })
        break
      }
      case "listen": {
        if (!current.runtime || isHdcSource(current.serial) || current.audio) return
        const controller = new AbortController()
        const done = monitorAudio(
          this.open,
          current.serial,
          current.runtime.binding.runtimeId,
          command.target,
          controller.signal,
          current.send,
        )
          .catch(async (error) => {
            if (!controller.signal.aborted)
              await current.send({
                type: "audioError",
                message: message(error, "无法开启音频。请检查应用、UID 或设备授权。"),
              })
          })
          .finally(() => {
            delete current.audio
          })
        current.audio = { controller, done }
        break
      }
      case "mute":
        await this.stopAudio(current)
        await current.send({ type: "muted" })
        break
      case "stop":
        await this.disconnect()
    }
  }

  private async startVideo(c: Connection, options: VideoOptions, warning?: string) {
    const open = () =>
      c.session.openMedia({ capability: "display.stream", surfaceId: "main", options })
    let track: MediaSubscription
    try {
      track = await open()
    } catch (error) {
      // Runtime tears down the old encoder asynchronously after media.close.
      if (!(error instanceof RemoteError && error.detail.data?.code === "MEDIA_BUSY")) throw error
      await sleep(180)
      track = await open()
    }
    c.video = track
    c.options = options
    const format = track.format
    if (format.kind !== "video") throw new Error("Expected video")
    c.accessibility = new Accessibility(
      c.session,
      track.streamId,
      format.geometryVersion,
      c.send,
      c.runtime ? undefined : format,
    )
    const { capabilities } = await c.session.describe()
    const keys = capabilities["input.key"]
    const navigation: Navigation[] = ["back", "home", "recents", "power"]
    c.keys = []
    // Android coordinate gestures use a geometry-only observation. A missing
    // UiAutomation tree must not take away Shell touch or navigation.
    const nodes = capabilities["ui.observe"]?.state === "ready"
    const pointerReady =
      c.runtime && !isHdcSource(c.serial) ? capabilities["input.touch"]?.state === "ready" : nodes
    if (capabilities.control?.state === "ready" && pointerReady) {
      c.pointer = c.runtime
        ? new PointerController(
            c.runtime,
            track.streamId,
            format.geometryVersion,
            isHdcSource(c.serial),
          )
        : new IOSGestureController(
            c.session,
            track.streamId,
            format,
            capabilities["input.touch"]?.constraints?.streamObservation === true,
          )
      c.keys = navigation.filter((key) => {
        // iOS Back is an edge gesture. Older writable Runners predate input.key and support Home.
        if (!c.runtime && (key === "back" || (!keys && key === "home"))) return true
        const action =
          key === "power" && c.runtime && !isHdcSource(c.serial) ? "input.key" : `input.${key}`
        return keys?.state === "ready" && keys.version === "1" && keys.actions?.includes(action)
      })
    }
    const input = capabilities["input.text"]
    const android = Boolean(c.runtime && !isHdcSource(c.serial))
    // Android keyboard readiness is independent of accessibility. A legacy
    // instance can also recover its observer after video has already started.
    const text = Boolean(c.pointer) && input?.state === "ready" && (android || nodes)
    if (text && c.runtime && !isHdcSource(c.serial) && !c.ime) {
      c.ime = new AndroidIme(this.open, c.serial, c.runtime.binding.runtimeId, () =>
        c.send({ type: "imeSwitch", stream: c.video?.streamId }),
      )
    }
    await c.send({
      type: "format",
      touch: Boolean(c.pointer),
      text,
      keys: c.keys,
      stream: track.streamId,
      width: format.width,
      height: format.height,
      ...options,
      message: warning,
    })
    const ended = () => {
      if (c.video !== track) return
      void this.enqueue(c.id, async () => {
        if (this.closing || c.video !== track || this.active !== c) return
        const { surfaces } = await c.session.describe()
        const main = surfaces.find((surface) => surface.surfaceId === "main")
        if (!main || main.geometryVersion === format.geometryVersion)
          throw new Notice("视频流已结束，请重新连接。")
        await this.stopVideo(c)
        await this.startVideo(c, options)
      })
    }
    void renderVideo(track, c.send).then(ended, ended)
  }

  private async stopVideo(c: Connection) {
    c.accessibility?.stop()
    delete c.accessibility
    const old = c.video
    delete c.video
    const pointer = c.pointer
    delete c.pointer
    try {
      await pointer?.cancel()
    } finally {
      await old?.close()
    }
  }

  private async stopAudio(c: Connection) {
    const audio = c.audio
    audio?.controller.abort()
    await audio?.done
  }

  private async stopMicrophone(c: Connection) {
    if (!c.micActive || !c.microphone) return
    try {
      await c.microphone.setEnabled(false)
      c.micActive = false
      return undefined
    } catch {
      return `无法确认 ${c.serial} 的麦克风已关闭，请在模拟器的 Microphone 面板检查。`
    }
  }

  private async disconnect() {
    const c = this.active
    this.active = undefined
    if (!c) return
    const warning = await this.stopMicrophone(c)
    try {
      try {
        await this.stopVideo(c)
      } finally {
        await this.stopAudio(c)
      }
    } finally {
      try {
        await c.session.close()
      } finally {
        // Report a failed shutdown even after the UI has moved on to another device.
        if (warning) await this.send({ type: "hostMicWarning", message: warning })
      }
    }
  }

  async close() {
    this.closing = true
    this.focus++
    this.installation?.abort()
    this.startup?.abort()
    await this.queue
    await this.disconnect()
  }
}
