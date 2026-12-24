import { randomUUID } from "node:crypto"
import { EventEmitter, on } from "node:events"
import {
  actionSequence,
  type BrowserObservation,
  browserActionSchemas,
  type Description,
  type Intent,
  keyboardKeys,
  type MediaRequest,
  parseBrowserAction,
  type Receipt,
  type SessionEvent,
  type SessionOptions,
} from "@reinkit/protocol"
import type { Frame, Page } from "playwright-core"
import type { DeviceSession, Subscription } from "../index.js"
import { TargetError } from "../target-error.js"
import { dispatch } from "./dispatch.js"
import { readable, unavailable } from "./policy.js"
import type { BrowserConnection } from "./provider.js"
import { shareBrowser } from "./share.js"
import { digest, lifetime, project, snapshot, type Tab, type View } from "./view.js"

type Entry = { hash: string; receipt: Receipt }
type Pending = { entry: Entry; controller: AbortController; sent: boolean; done: Promise<Receipt> }
type Change =
  | { type: "action.changed"; data: Receipt }
  | { type: "control.revoked"; data: { controlEpoch: number } }
  | { type: "device.changed"; data: { state: "offline"; reason: string } }
  | { type: "surface.changed"; data: { surfaceId: string; geometryVersion: number } }
const reject = (actionId: string, code: string): Receipt => ({ actionId, status: "rejected", code })
export function permissions(options: SessionOptions, tabs: boolean, owned: boolean) {
  const capabilities: Description["capabilities"] = {}
  const can = (key: SessionOptions["permissions"][number]) => options.permissions.includes(key)
  if (!can("ui.observe")) throw new Error("OBSERVATION_REQUIRED")
  const actions = can("control")
    ? browserActionSchemas(can("input.text"), tabs, owned).map((s) => s.type)
    : []
  capabilities["ui.observe"] = { state: "ready" }
  if (can("display.snapshot")) capabilities["display.snapshot"] = { state: "ready" }
  if (can("control")) {
    capabilities.control = { state: "ready" }
    capabilities["input.activate"] = { state: "ready", actions: ["activate"] }
    if (can("input.text"))
      capabilities["input.text"] = { state: "ready", actions: ["typeText", "browser.fill"] }
    for (const action of actions)
      if (action.includes("."))
        capabilities[action] = {
          state: "ready",
          version: "1",
          actions: [action],
          ...(action === "keyboard.press" ? { constraints: { keys: [...keyboardKeys] } } : {}),
        }
  }
  if (options.required.some((k) => capabilities[k]?.state !== "ready"))
    throw new Error("MISSING_CAPABILITY")
  return { actions, capabilities }
}

/** One exclusive lease per context. Observing does not acquire control or change browser focus. */
export class BrowserSession implements DeviceSession {
  private readonly tabs = new Map<string, Tab>()
  private readonly detach = new Map<Page, () => void>()
  private readonly ledger = new Map<string, Entry>()
  private readonly binding = { runtimeId: randomUUID(), sessionId: randomUUID() }
  private readonly bus = new EventEmitter()
  private readonly actions: string[]
  private readonly capabilities: Description["capabilities"]
  private seq = 0
  private serial = 0
  private expired = 0
  private readVersion = 0
  private generation = 0
  private controlling = false
  private human = false
  private publication = Promise.resolve()
  private sharing: Awaited<ReturnType<typeof shareBrowser>> | undefined
  private closed = false
  private closing?: Promise<void>
  private view: View | undefined
  private image: { id: string; bytes: Uint8Array } | undefined
  private busy: Pending | undefined

  constructor(
    private readonly targetId: string,
    private readonly link: BrowserConnection,
    grants: ReturnType<typeof permissions>,
    private readonly release: () => void,
  ) {
    this.actions = grants.actions
    this.capabilities = grants.capabilities
    link.context.on("close", this.disconnected)
    link.context.browser()?.on("disconnected", this.disconnected)
    this.add(link.page)
    if (link.tabs) {
      for (const page of link.context.pages()) this.add(page)
      link.context.on("page", this.add)
    }
  }
  get monitorId() {
    return this.sharing?.id
  }
  // Serialize publication and withdrawal, including close during bind.
  share(mode: "watch" | "takeover") {
    const started = this.publication.then(() => this.publish(mode))
    this.publication = started.catch(() => {})
    return started
  }
  unshare() {
    this.publication = this.publication.then(async () => {
      const current = this.sharing
      this.sharing = undefined
      await current?.close()
    })
    return this.publication
  }
  private async publish(mode: "watch" | "takeover") {
    this.checkReady()
    if (this.sharing || !(mode === "watch" || (mode === "takeover" && this.actions.length)))
      throw new Error("PERMISSION_DENIED")
    this.sharing = await shareBrowser(
      {
        tabs: this.tabs,
        allows: this.link.allows,
        takeover: mode === "takeover",
        text: this.actions.includes("typeText"),
        take: async () => {
          this.human = true
          this.revoke()
          await this.busy?.done
        },
        release: () => {
          this.revoke()
          this.human = false
        },
      },
      this.link.context.browser()?.browserType().name() ?? "playwright",
    )
  }
  private check() {
    if (this.closed) throw new Error("SESSION_CLOSED")
  }
  private unavailable() {
    const { context, allows, tabs, page } = this.link
    return unavailable(context, allows, tabs ? undefined : page)
  }
  private checkReady() {
    this.check()
    if (this.human) throw new TargetError("HUMAN_CONTROL")
    const reason = this.unavailable()
    if (reason) throw new TargetError(reason)
  }
  private revoke() {
    this.view = undefined
    this.image = undefined
    this.readVersion++
    if (this.busy && !this.busy.sent) this.busy.controller.abort()
    if (!this.controlling) return
    this.controlling = false
    this.emit({ type: "control.revoked", data: { controlEpoch: this.generation } })
  }
  private readonly disconnected = () => {
    void this.unshare()
    this.revoke()
    const reason = this.unavailable()
    if (reason) this.emit({ type: "device.changed", data: { state: "offline", reason } })
  }
  private emit(change: Change) {
    if (!this.closed) this.bus.emit("event", { ...this.binding, seq: ++this.seq, ...change })
  }
  private readonly add = (page: Page) => {
    if (this.closed || page.isClosed() || this.detach.has(page)) return
    const surfaceId = ++this.serial === 1 ? "main" : `tab${this.serial}`
    const tab: Tab = { page, surfaceId, version: 1 }
    this.tabs.set(surfaceId, tab)
    let visible = readable(page, this.link.allows)
    let pending: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      clearTimeout(pending)
      pending = undefined
      const wasVisible = visible
      visible = readable(page, this.link.allows)
      if (visible || wasVisible)
        this.emit({ type: "surface.changed", data: { surfaceId, geometryVersion: tab.version } })
      if (!visible && this.unavailable()) this.revoke()
      this.sharing?.refresh(tab)
    }
    const changed = (frame?: Frame) => {
      tab.version++
      if (this.view?.tab === tab) {
        this.view = undefined
        this.image = undefined
      }
      // Sibling frames often commit at different times. Keep the operator's
      // selection while waiting. Video and input still require readable().
      if (
        this.link.preview &&
        visible &&
        frame &&
        frame !== page.mainFrame() &&
        page.frames().some((child) => child.url() === "")
      ) {
        pending ??= setTimeout(refresh, 5000)
        return
      }
      refresh()
    }
    const remove = () => {
      changed()
      this.tabs.delete(surfaceId)
      if (!this.link.tabs) void this.unshare()
      this.detach.get(page)?.()
    }
    page.on("framenavigated", changed).on("framedetached", changed).on("close", remove)
    this.detach.set(page, () => {
      clearTimeout(pending)
      page.off("framenavigated", changed).off("framedetached", changed).off("close", remove)
      this.detach.delete(page)
    })
    if (visible) {
      this.sharing?.refresh()
      this.emit({ type: "surface.changed", data: { surfaceId, geometryVersion: tab.version } })
    }
  }
  async describe(): Promise<Description> {
    this.check()
    const reason = this.human ? "HUMAN_CONTROL" : this.unavailable()
    const capabilities = structuredClone(this.capabilities)
    if (reason) {
      for (const name of Object.keys(capabilities))
        capabilities[name] = { state: "unavailable", reason }
    }
    const surfaces = reason
      ? []
      : [...this.tabs.values()]
          .filter((t) => readable(t.page, this.link.allows))
          .map((t) => ({ surfaceId: t.surfaceId, geometryVersion: t.version }))
    return {
      ...this.binding,
      targetId: this.targetId,
      surfaces,
      capabilities,
      ...(this.controlling && !reason ? { controlEpoch: this.generation } : {}),
    }
  }
  async acquireControl() {
    this.checkReady()
    if (!this.actions.length) throw new Error("PERMISSION_DENIED")
    if (!this.controlling) {
      this.controlling = true
      this.generation++
    }
    return { controlEpoch: this.generation }
  }
  async releaseControl() {
    this.controlling = false
    this.readVersion++
    this.view = undefined
    const job = this.busy
    if (job && !job.sent) job.controller.abort()
    await job?.done
  }
  async observe({
    surfaceId,
    include = ["nodes"],
  }: {
    surfaceId: string
    include?: ("nodes" | "image")[]
  }): Promise<BrowserObservation> {
    this.checkReady()
    if (this.busy) throw new TargetError("CONTROL_BUSY")
    const serial = ++this.readVersion
    this.view = undefined
    this.image = undefined
    const tab = this.tabs.get(surfaceId)
    if (!tab || !readable(tab.page, this.link.allows)) throw new TargetError("INVALID_SURFACE")
    const version = tab.version
    const image = include.includes("image")
    if (image && !this.capabilities["display.snapshot"]) throw new Error("PERMISSION_DENIED")
    const data = await snapshot(tab.page)
    const bytes = image
      ? await tab.page.screenshot({
          type: "png",
          scale: "css",
          timeout: 3000,
          mask: [tab.page.locator("input,textarea,[contenteditable],iframe")],
        })
      : undefined
    if (bytes && data.document !== (await snapshot(tab.page)).document)
      throw new TargetError("STALE_OBSERVATION")
    if (
      this.closed ||
      this.busy ||
      serial !== this.readVersion ||
      version !== tab.version ||
      !readable(tab.page, this.link.allows)
    )
      throw new TargetError("STALE_OBSERVATION")
    const view = project(tab, data)
    const result = structuredClone(view.observation)
    if (!include.includes("nodes")) {
      delete result.nodes
      view.targets.clear()
    }
    if (bytes) {
      const blobId = randomUUID()
      this.image = { id: blobId, bytes }
      result.image = { blobId, mimeType: "image/png" }
    }
    this.view = view
    return result
  }
  editorIdentity(observationId: string, ref: string) {
    const view = this.view
    if (!view || view.observation.observationId !== observationId) return
    const target = view.targets.get(ref)
    const node = target ? view.data.refs.get(target)?.node : undefined
    // The public ref rotates per observation. The underlying ARIA ref follows
    // the DOM element. Do not include its changing text value or expose the ref.
    if (node?.focused && node.editable)
      return digest([view.observation.surfaceId, target, node.role, node.name])
    return undefined
  }
  async readBlob(blobId: string) {
    this.check()
    if (!this.image || blobId !== this.image.id) throw new Error("BLOB_UNAVAILABLE")
    return Uint8Array.from(this.image.bytes)
  }
  async openMedia(_input: MediaRequest): Promise<Subscription> {
    throw new Error("UNSUPPORTED_CAPABILITY")
  }
  async *events(signal?: AbortSignal): AsyncIterable<SessionEvent> {
    this.check()
    for await (const [event] of on(this.bus, "event", { signal, close: ["close"] }))
      yield structuredClone(event)
  }
  private finish(entry: Entry, result: Receipt) {
    entry.receipt = result
    this.emit({ type: "action.changed", data: result })
    return { ...result }
  }
  async act(input: Intent): Promise<Receipt> {
    this.check()
    const { actionId, observationId } = input
    const hash = digest(input)
    const prior = this.ledger.get(actionId)
    if (prior)
      return prior.hash === hash ? { ...prior.receipt } : reject(actionId, "ACTION_ID_CONFLICT")
    if (this.ledger.size >= 4096) {
      const old = [...this.ledger].find(
        ([id, r]) => actionSequence(id) && !["accepted", "unknown"].includes(r.receipt.status),
      )
      if (!old) return reject(actionId, "ACTION_LIMIT")
      this.expired = Math.max(this.expired, actionSequence(old[0]) ?? 0)
      this.ledger.delete(old[0])
    }
    if ((actionSequence(actionId) ?? Infinity) <= this.expired)
      return reject(actionId, "ACTION_EXPIRED")
    const entry: Entry = { hash, receipt: { actionId, status: "accepted" } }
    this.ledger.set(actionId, entry)
    const deny = (code: string) => this.finish(entry, reject(actionId, code))
    const reason = this.unavailable()
    if (this.human) return deny("HUMAN_CONTROL")
    if (reason) return deny(reason)
    if (!this.controlling) return deny("CONTROL_REQUIRED")
    if (this.busy) return deny("CONTROL_BUSY")
    const view = this.view
    if (
      !view ||
      observationId !== view.observation.observationId ||
      performance.now() - view.time > lifetime
    )
      return deny("STALE_OBSERVATION")
    this.view = undefined
    if (input.expect) return deny("UNSUPPORTED_EXPECTATION")
    const action = parseBrowserAction(input.action)
    if (!action) return deny("UNSUPPORTED_ACTION")
    if (!this.actions.includes(action.type)) return deny("PERMISSION_DENIED")
    const job: Pending = {
      entry,
      controller: new AbortController(),
      sent: false,
      done: Promise.resolve(entry.receipt),
    }
    this.busy = job
    const { signal } = job.controller
    job.done = dispatch({
      action,
      view,
      tabs: this.tabs,
      allows: this.link.allows,
      signal,
      markSent: () => {
        job.sent = true
      },
    })
      .then((error) =>
        error ? deny(error) : this.finish(entry, { actionId, status: "dispatched" }),
      )
      .catch(() => {
        if (job.sent)
          return this.finish(entry, { actionId, status: "unknown", code: "CHECK_RECEIPT" })
        if (signal.aborted) return this.finish(entry, { actionId, status: "cancelled" })
        return deny("STALE_OBSERVATION")
      })
      .finally(() => {
        this.busy = undefined
      })
    return job.done
  }
  async wait(
    { actionId, timeoutMs }: { actionId: string; timeoutMs: number },
    signal?: AbortSignal,
  ): Promise<Receipt> {
    this.check()
    signal?.throwIfAborted()
    const job = this.busy
    if (job?.entry.receipt.actionId === actionId) {
      let timer: ReturnType<typeof setTimeout> | undefined
      let abort: () => void = () => {}
      try {
        const timeout = new Promise<void>((resolve, reject) => {
          timer = setTimeout(resolve, timeoutMs)
          abort = () => reject(signal?.reason)
          signal?.addEventListener("abort", abort, { once: true })
        })
        await Promise.race([job.done, timeout])
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
      }
    }
    const item = this.ledger.get(actionId)
    if (!item)
      return reject(
        actionId,
        (actionSequence(actionId) ?? Infinity) <= this.expired
          ? "ACTION_EXPIRED"
          : "ACTION_UNKNOWN",
      )
    return {
      ...item.receipt,
      ...(item.receipt.status === "accepted" ? { code: "WAIT_TIMEOUT" } : {}),
    }
  }
  async cancel({ actionId }: { actionId: string }): Promise<Receipt> {
    const job = this.busy
    if (job?.entry.receipt.actionId === actionId) {
      if (!job.sent) job.controller.abort()
      return { ...(await job.done) }
    }
    return this.wait({ actionId, timeoutMs: 0 })
  }
  close() {
    this.closing ??= this.dispose()
    return this.closing
  }
  private async dispose() {
    this.closed = true
    this.revoke()
    this.bus.emit("close")
    this.link.context.off("page", this.add)
    this.link.context.off("close", this.disconnected)
    this.link.context.browser()?.off("disconnected", this.disconnected)
    for (const remove of this.detach.values()) remove()
    this.image = undefined
    try {
      await this.unshare()
      await this.releaseControl()
      await this.link.dispose()
    } finally {
      this.release()
    }
  }
}
