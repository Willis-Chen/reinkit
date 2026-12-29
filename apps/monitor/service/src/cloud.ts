import { setTimeout as sleep } from "node:timers/promises"
import {
  type CloudConnection,
  type CloudItem,
  type CloudLease,
  type CloudProvider,
  type CloudQuery,
  prepareCloudConnection,
  resolveCloudArtifacts,
} from "@reinkit/host"
import { companionIssue } from "./audio.js"
import type { Command, Preview } from "./preview.js"
import type { Send } from "./video.js"

type Choice = Extract<Command, { type: "select" }>
type Create = (
  send: Send,
  device: CloudConnection,
  signal: AbortSignal,
) => Pick<Preview, "dispatch" | "close" | "disconnected"> & Partial<Pick<Preview, "androidRuntime">>
export type CloudCommand =
  | ({ type: "cloudList"; request: string } & CloudQuery)
  | { type: "cloudLogin"; request: string }
  | { type: "cloudCancel" }
  | { type: "cloudAdd"; request: string; serial: string }
  | { type: "cloudRemove"; serial: string }
  | { type: "cloudRelease"; serial: string }

const notices: Record<string, string> = {
  LOGIN_REQUIRED: "请先登录云真机。",
  LOGIN_EXPIRED: "登录已过期，请重新扫码。",
  ACCESS_DENIED: "当前账号没有访问权限。",
  DEVICE_BUSY: "设备已被占用，请刷新后重新选择。",
  DEVICE_OFFLINE: "设备已离线，请刷新后重新选择。",
  ACQUIRE_UNCONFIRMED: "申请结果未确认，请在「我的占用」中核对。",
  LEASE_LOST: "云真机占用已结束或已转交。",
  TARGET_MISMATCH: "设备身份不匹配，已停止连接。",
  SHELL_DEPLOY_FAILED: "Shell 文件上传不完整，请重连。",
  SHELL_START_FAILED: "Shell 服务未能启动，请检查设备状态。",
  RUNTIME_APK_MISSING: "应用内缺少 Android Runtime 组件，请使用完整发行版或先构建 Android APK。",
  UNSUPPORTED_USER: "当前仅支持 Android 用户 0。",
  "Non-root shell required": "设备需要非 Root 的 Android Shell。",
  UNSUPPORTED_ANDROID: "需要 Android 8.0 或更高版本。",
}

function code(error: unknown) {
  return error instanceof Error ? error.message : ""
}

const prepare = (
  item: CloudItem,
  address: string,
  signal: AbortSignal,
  progress: (stage: "upload" | "start") => void,
) =>
  prepareCloudConnection(
    item,
    address,
    resolveCloudArtifacts(new URL(".", import.meta.url)),
    signal,
    progress,
  )

// A tile outlives a proxy. Each connection owns a fresh preview, stream and
// input queue. Only the selection and display configuration survive a retry.
class CloudTile {
  private selection?: Choice
  private paused = false
  private renewalWarning = false
  private companionAttempted = false
  private currentLink: CloudConnection | undefined
  private repairing = false
  private replaceIncompatible = false
  private verifying = Promise.resolve()
  private attempt: AbortController | undefined
  private preview: ReturnType<Create> | undefined
  private retry: ReturnType<typeof setTimeout> | undefined
  private maintenance: ReturnType<typeof setTimeout> | undefined
  private deadline: ReturnType<typeof setTimeout> | undefined
  private failures = 0
  private stopped = false
  private operations = Promise.resolve()
  private cleaning = Promise.resolve()
  private activeId = -1

  constructor(
    readonly item: CloudItem,
    readonly lease: CloudLease,
    private readonly create: Create,
    private readonly send: Send,
    private readonly lost: () => void,
    private readonly resolve: typeof prepare,
  ) {
    this.schedule()
  }

  private queue(task: () => Promise<void>) {
    this.operations = this.operations.then(async () => {
      if (!this.stopped) await task()
    })
  }

  private schedule() {
    clearTimeout(this.deadline)
    clearTimeout(this.maintenance)
    if (this.stopped) return
    const left = Math.max(0, this.lease.expiresAt - Date.now())
    this.deadline = setTimeout(this.lost, left)
    this.maintenance = setTimeout(
      () => {
        // A slow transport handshake must not postpone renewal.
        this.verifying = this.verifying.then(async () => {
          try {
            if (this.stopped) return
            await this.lease.check()
            this.renewalWarning = false
            if (this.preview?.disconnected) this.reconnect("与设备失去连接。")
            this.schedule()
          } catch (error) {
            if (this.stopped) return
            if (code(error) === "LEASE_LOST") return this.lost()
            this.schedule()
            if (code(error) === "RENEW_UNCONFIRMED") {
              if (!this.renewalWarning)
                await this.send({
                  type: "cloudWarning",
                  message: `${this.item.model} 续期未确认，将继续检查。`,
                })
              this.renewalWarning = true
              return
            }
            this.reconnect("无法确认占用，正在重新核对…")
          }
        })
      },
      Math.min(30_000, Math.max(1000, left / 2)),
    )
  }

  private detach() {
    clearTimeout(this.retry)
    this.attempt?.abort()
    this.attempt = undefined
    const old = this.preview
    this.preview = undefined
    this.currentLink = undefined
    if (old) {
      this.cleaning = this.cleaning
        .then(() => old.close())
        .catch(async () => {
          await this.send({ type: "cloudWarning", message: "上一次云真机会话的清理未确认。" })
        })
    }
  }

  private reconnect(reason: string) {
    this.detach()
    if (this.stopped || this.paused || !this.selection) return
    const seconds = Math.min(30, 2 ** Math.min(5, this.failures++))
    void this.send({
      type: "cloudRetry",
      id: this.activeId,
      message: `${reason} ${seconds} 秒后重连`,
    })
    this.retry = setTimeout(() => this.connect(), seconds * 1000)
  }

  private async restoreTree(
    link: CloudConnection,
    runtime: NonNullable<Preview["androidRuntime"]>,
    signal: AbortSignal,
    id: number,
  ) {
    if (!this.lease.androidAutomationProcesses?.length || !link.recoverAutomation) return
    try {
      const { capabilities } = await runtime.describe()
      if (
        signal.aborted ||
        capabilities["ui.observe"]?.state !== "unavailable" ||
        capabilities["ui.shell"]?.state !== "unavailable" ||
        this.lease.expiresAt <= Date.now()
      )
        return
      if (await link.recoverAutomation(this.lease, runtime.binding.runtimeId)) {
        if (!signal.aborted) await this.send({ type: "cloudTreeReady", id })
      }
    } catch (error) {
      if (signal.aborted) return
      if (code(error) === "LEASE_LOST") this.lost()
      else
        await this.send({
          type: "cloudWarning",
          message: "未能恢复设备节点树，投屏和基础操作仍可继续。",
        })
    }
  }

  private async prepareCompanion(link: CloudConnection, signal: AbortSignal, id: number) {
    // Never delay video or input, and never repeat an uncertain installation
    // when the transport reconnects or the user changes quality.
    if (!link.prepareCompanion || signal.aborted || this.lease.expiresAt <= Date.now()) return
    const runtime = this.preview?.androidRuntime
    const update = async (message?: string, retryable = false) => {
      if (!signal.aborted) await this.send({ type: "cloudCompanion", id, message, retryable })
    }
    if (!this.companionAttempted) {
      this.companionAttempted = true
      await update("正在后台准备 Companion。如设备提示安装，可在投屏中确认或取消。")
      if (signal.aborted) return
      try {
        const replace = this.replaceIncompatible
        this.replaceIncompatible = false
        await link.prepareCompanion(replace)
      } catch {
        await update("Companion 安装未确认。投屏和基础触控可继续使用。", true)
        return
      }
    }
    if (!runtime || signal.aborted) return
    // The installer result doesn't prove that Binder is attached to this Shell.
    try {
      for (let i = 0; !signal.aborted; i++) {
        const caps = (await runtime.describe()).capabilities
        const app = caps["android.companion"]
        const legacy = caps["input.text"]?.constraints?.directKeyboard !== true
        if (app?.state === "ready")
          return update(
            legacy ? "更新 Runtime 后可直接使用键盘和接收全部应用声音。" : undefined,
            legacy,
          )
        if (
          i >= 12 ||
          [
            "retry_exhausted",
            "app_stopped",
            "version_mismatch",
            "bootstrap_unavailable",
            "signer_unavailable",
            "signer_mismatch",
          ].includes(app?.reason ?? "")
        )
          return update(companionIssue(app?.reason), true)
        await sleep(500, undefined, { signal })
      }
    } catch {
      if (!signal.aborted) await update("无法确认 Companion 状态。", true)
    }
  }

  private connect() {
    this.detach()
    const selection = this.selection
    if (!selection || this.stopped || this.paused) return
    const attempt = new AbortController()
    this.attempt = attempt
    const signal = attempt.signal
    const id = selection.id
    this.queue(async () => {
      if (signal.aborted) return
      try {
        await this.cleaning
        if (signal.aborted) return
        if (this.lease.expiresAt <= Date.now()) return this.lost()
        await this.send({
          type: "cloudRetry",
          id,
          message: this.failures ? "正在刷新连接地址…" : "正在连接云真机…",
        })
        if (signal.aborted) return
        const addresses = await this.lease.addresses()
        if (signal.aborted) return
        let link: CloudConnection | undefined
        for (const address of addresses) {
          try {
            link = await this.resolve(this.item, address, signal, (stage) => {
              if (!signal.aborted)
                void this.send({
                  type: "cloudStage",
                  id,
                  message: stage === "upload" ? "正在上传 Shell…" : "正在启动 Shell…",
                })
            })
            break
          } catch (error) {
            if (signal.aborted) return
            if (notices[code(error)] || address === addresses.at(-1)) throw error
          }
        }
        if (!link) throw new Error("NO_ADDRESS")
        if (signal.aborted) return
        if (this.lease.expiresAt <= Date.now()) return this.lost()
        const connection = link
        if (this.item.platform === "android")
          await this.send({ type: "cloudStage", id, message: "正在建立投屏…" })
        if (signal.aborted) return
        let firstFrame = true
        const preview = this.create(
          async (event, data) => {
            if (signal.aborted) return
            if (event.type === "error") {
              if (event.retryable === false) {
                this.paused = true
                this.detach()
                return this.send(event)
              }
              this.reconnect("连接中断。")
              return
            }
            if (event.type === "frame") this.failures = 0
            if (event.type === "format") {
              if (event.codec === "avc1" || event.codec === "hvc1") selection.codec = event.codec
              selection.quality = event.quality as Choice["quality"]
            }
            await this.send(event, data)
            if (event.type === "frame" && firstFrame && !signal.aborted) {
              firstFrame = false
              const runtime = this.preview?.androidRuntime
              if (runtime) void this.restoreTree(connection, runtime, signal, id)
              if (connection.prepareCompanion) void this.prepareCompanion(connection, signal, id)
            }
          },
          link,
          signal,
        )
        this.currentLink = connection
        this.preview = preview
        await preview.dispatch({ ...selection, serial: link.target })
      } catch (error) {
        if (signal.aborted) return
        const reason = code(error)
        if (reason === "LEASE_LOST") return this.lost()
        const message = notices[reason]
        if (message && reason !== "DEVICE_OFFLINE") {
          this.paused = true
          this.detach()
          await this.send({ type: "error", id, message })
          return
        }
        this.reconnect("暂时无法连接。")
      }
    })
  }

  private async repair(id: number) {
    const runtime = this.preview?.androidRuntime
    const link = this.currentLink
    const signal = this.attempt?.signal
    if (this.repairing || !runtime || !signal || !link?.stopForUpdate) return
    this.repairing = true
    try {
      await this.lease.check()
      if (signal.aborted || this.lease.expiresAt <= Date.now()) return
      const caps = (await runtime.describe()).capabilities
      if (signal.aborted || this.lease.expiresAt <= Date.now()) return
      await link.stopForUpdate(runtime.binding.runtimeId)
      this.replaceIncompatible =
        caps["android.companion"]?.reason === "version_mismatch" ||
        caps["input.text"]?.constraints?.directKeyboard !== true
      this.companionAttempted = false
      if (!signal.aborted) this.reconnect("正在更新 Runtime。")
    } catch (error) {
      if (signal.aborted) return
      if (code(error) === "LEASE_LOST") this.lost()
      else
        await this.send({
          type: "cloudCompanion",
          id,
          message: "未能确认 Runtime 更新，请检查设备连接。",
          retryable: true,
        })
    } finally {
      this.repairing = false
    }
  }

  async dispatch(command: Command) {
    if (this.stopped) return
    if (this.lease.expiresAt <= Date.now()) return this.lost()
    if (command.type === "select") {
      if (command.id <= this.activeId || command.platform !== this.item.platform) return
      this.paused = false
      this.activeId = command.id
      this.selection = command
      this.connect()
    } else if (command.id === this.activeId) {
      if (command.type === "stop") {
        this.paused = true
        this.detach()
      } else if (command.type === "cloudRepair") {
        await this.repair(command.id)
      } else if (command.type === "cloudReconnect") {
        this.paused = false
        this.connect()
      } else {
        await this.preview?.dispatch(command)
      }
    }
  }

  async close() {
    this.stopped = true
    clearTimeout(this.maintenance)
    clearTimeout(this.deadline)
    this.detach()
    await Promise.all([this.operations, this.cleaning, this.verifying])
  }
}

export class CloudWall {
  private readonly tiles = new Map<string, CloudTile>()
  private readonly jobs = new Set<Promise<void>>()
  private readonly busy = new Set<string>()
  private page: { request: string; items: CloudItem[] } | undefined
  private reading: AbortController | undefined
  private closed = false
  private next = 0

  constructor(
    private readonly provider: CloudProvider,
    private readonly send: Send,
    private readonly publish: () => Promise<void>,
    private readonly create: Create,
    private readonly resolve = prepare,
  ) {}

  get idle() {
    // A lease can be pending before its tile exists or still returning after removal.
    return !this.tiles.size && !this.jobs.size
  }

  devices() {
    return [...this.tiles].map(([targetId, tile]) => ({
      targetId,
      serial: tile.item.serial,
      model: tile.item.model,
      platform: tile.item.platform,
      state: "device",
      cloudOwned: tile.lease.owned,
    }))
  }

  private async remove(serial: string, reason: "disconnect" | "release" | "lost") {
    const tile = this.tiles.get(serial)
    if (!tile) return
    this.tiles.delete(serial)
    const cleanup = tile.close()
    if (!this.closed) void this.publish()
    if (reason === "lost")
      void this.send({
        type: "cloudLost",
        serial,
        message: `${tile.item.model} 的占用已结束或已转交。`,
      })
    try {
      await cleanup.catch(() =>
        this.send({ type: "cloudWarning", message: "云真机会话的清理未确认。" }),
      )
      if (reason === "release") await tile.lease.release()
    } catch {
      await this.send({
        type: "cloudWarning",
        message: `${tile.item.model} 归还未确认，请检查「我的占用」。`,
      })
    } finally {
      this.busy.delete(tile.item.serial)
    }
  }

  private track(job: Promise<void>) {
    this.jobs.add(job)
    return job.finally(() => this.jobs.delete(job))
  }

  private async add(request: string, serial: string) {
    const item = this.page?.request === request && this.page.items.find((d) => d.serial === serial)
    const existing = this.devices().find((d) => d.serial === serial)
    if (item && existing) return this.send({ type: "cloudAdded", serial: existing.targetId })
    if (!item || this.busy.has(serial))
      return this.send({ type: "cloudAdded", message: "列表已变化或正在归还设备，请刷新。" })
    this.busy.add(serial)
    const key = `cloud://${++this.next}`
    try {
      const lease = await this.provider.acquire(item)
      if (this.closed) {
        this.busy.delete(serial)
        return
      }
      if (!Number.isFinite(lease.expiresAt) || lease.expiresAt <= Date.now())
        throw new Error("LEASE_LOST")
      this.tiles.set(
        key,
        new CloudTile(
          item,
          lease,
          this.create,
          this.send,
          () => {
            void this.track(this.remove(key, "lost"))
          },
          this.resolve,
        ),
      )
      await this.publish()
      await this.send({ type: "cloudAdded", serial: key })
    } catch (error) {
      if (!this.tiles.has(key)) this.busy.delete(serial)
      await this.send({
        type: "cloudAdded",
        message: notices[code(error)] ?? "无法添加设备，请刷新后重试。",
      })
    }
  }

  async dispatch(command: CloudCommand | (Command & { serial: string })) {
    if (this.closed) return
    if (command.type === "cloudRemove") return this.track(this.remove(command.serial, "disconnect"))
    if (command.type === "cloudRelease") return this.track(this.remove(command.serial, "release"))
    if (command.type === "cloudAdd") return this.track(this.add(command.request, command.serial))
    if ("serial" in command) return this.tiles.get(command.serial)?.dispatch(command)
    this.reading?.abort()
    this.page = undefined
    if (command.type === "cloudCancel") return
    const controller = new AbortController()
    this.reading = controller
    const request = command.request
    try {
      if (command.type === "cloudLogin") {
        await this.provider.login(async (url) => {
          if (!controller.signal.aborted) await this.send({ type: "cloudLogin", url, request })
        }, controller.signal)
        if (!controller.signal.aborted) await this.send({ type: "cloudSignedIn", request })
      } else {
        const result = await this.provider.list(command)
        if (controller.signal.aborted) return
        this.page = { request, items: result.items }
        await this.send({ type: "cloudPage", request, ...result })
      }
    } catch (error) {
      if (!controller.signal.aborted)
        await this.send({
          type: "cloudPage",
          request,
          message: notices[code(error)] ?? "无法连接云真机服务，请检查网络或重新登录。",
        })
    }
  }

  async close() {
    this.closed = true
    this.reading?.abort()
    await Promise.all([
      ...this.jobs,
      ...[...this.tiles.keys()].map((key) => this.remove(key, "disconnect")),
    ])
    await this.provider.close()
  }
}
