import { setTimeout as delay } from "node:timers/promises"
import { browserActionSchemas, parseBrowserAction, type SessionOptions } from "@reinkit/protocol"
import type { BrowserContext, Page } from "playwright-core"
import { installWebEncoder } from "../ffmpeg.js"
import type { Device, Target, TargetManager } from "../index.js"
import { TargetError } from "../target-error.js"
import { installEngine } from "./install.js"
import { browserNetwork } from "./network.js"
import { policy, readable, site, unavailable, waitForReadable } from "./policy.js"
import { publicPreview } from "./public.js"
import { BrowserSession, permissions } from "./session.js"

type Viewport = { width: number; height: number }

export type BrowserSource = { monitor?: "watch" | "takeover" } & (
  | {
      url: string
      origins?: readonly string[]
      headed?: boolean
      /** Operator opt-in. No download on discovery, borrowed pages or ordinary SDK sessions. */
      installMissing?: boolean
      /** CSS viewport at context creation, e.g. {width: 1920, height: 1080} or "1920x1080". */
      viewport?: Viewport | string
      engine?: "chromium" | "webkit" | "firefox"
    }
  | { page: Page; origins: readonly string[]; viewport?: never }
  | { context: BrowserContext; origins: readonly string[]; viewport?: never }
)

// Validate before launching a browser, including for lazy stdio bindings.
function initialViewport(source: BrowserSource): Viewport | undefined {
  const value = source.viewport
  if (value === undefined) return undefined
  if (!("url" in source)) throw new Error("BORROWED_VIEWPORT")
  const match = typeof value === "string" ? /^([1-9]\d{0,3})[xX×]([1-9]\d{0,3})$/.exec(value) : null
  const size =
    typeof value === "string" ? { width: Number(match?.[1]), height: Number(match?.[2]) } : value
  if (!size || ![size.width, size.height].every((n) => Number.isInteger(n) && n >= 2 && n <= 8192))
    throw new Error("INVALID_VIEWPORT")
  return { width: size.width, height: size.height }
}

const borrowed = new WeakSet<BrowserContext>()
async function connect(source: BrowserSource, viewport: Viewport | undefined, preview: boolean) {
  const publicOrigin = preview && "url" in source ? site(source.url) : undefined
  const allows = publicOrigin
    ? publicPreview(publicOrigin)
    : policy(source.origins ?? ("url" in source ? [site(source.url)] : []))
  if ("url" in source) {
    if (!allows(source.url)) throw new Error("ORIGIN_DENIED")
    const engine = source.engine ?? "chromium"
    const launcher = (await import("playwright-core"))[engine]
    if (source.installMissing && source.monitor) await installWebEncoder()
    const launch = () =>
      launcher.launch({
        headless: !source.headed,
        ...(engine === "chromium" ? { chromiumSandbox: true } : {}),
      })
    const browser = await launch().catch(async (err: unknown) => {
      if (
        !source.installMissing ||
        !(err instanceof Error) ||
        !err.message.includes("Executable doesn't exist")
      )
        throw err
      await installEngine(engine, engine === "chromium" && !source.headed)
      return launch()
    })
    let network: Awaited<ReturnType<typeof browserNetwork>> | undefined
    const dispose = async () => {
      try {
        await browser.close()
      } finally {
        network?.close()
      }
    }
    try {
      network = await browserNetwork(allows, publicOrigin, engine === "webkit")
      browser.once("disconnected", network.close)
      const context = await browser.newContext({
        proxy: network.proxy,
        acceptDownloads: false,
        serviceWorkers: "block",
        ...(viewport ? { viewport } : {}),
      })
      const page = await network.open(context, source.url)
      await waitForReadable(page, allows)
      return { context, page, allows, tabs: true, owned: true, preview, dispose }
    } catch (error) {
      await dispose()
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" || error.message === "BROWSER_LOAD_TIMEOUT")
      )
        throw new Error("BROWSER_LOAD_TIMEOUT")
      if (network?.denied() || (error instanceof Error && error.message === "ORIGIN_DENIED"))
        throw new Error("ORIGIN_DENIED")
      throw new Error("BROWSER_START_FAILED")
    }
  }
  const single = "page" in source
  const context = single ? source.page.context() : source.context
  const reason = unavailable(context, allows, single ? source.page : undefined)
  if (reason) throw new TargetError(reason)
  const page = single ? source.page : context.pages().find((p) => readable(p, allows))
  if (!page) throw new TargetError("NO_SURFACES")
  if (borrowed.has(context)) throw new TargetError("CONTROL_BUSY")
  borrowed.add(context)
  return {
    context,
    page,
    allows,
    tabs: !single,
    owned: false,
    preview: false,
    dispose: async () => {
      borrowed.delete(context)
    },
  }
}
export type BrowserConnection = Awaited<ReturnType<typeof connect>>

export class BrowserDevice implements Device {
  private active = false
  private readonly viewport: Viewport | undefined
  private link: BrowserConnection | undefined
  constructor(
    readonly targetId: string,
    private readonly source: BrowserSource,
  ) {
    this.viewport = initialViewport(source)
  }
  get platform() {
    return "url" in this.source ? (this.source.engine ?? "chromium") : "playwright"
  }
  unavailable() {
    if (this.link) {
      const { context, allows, tabs, page } = this.link
      return unavailable(context, allows, tabs ? undefined : page)
    }
    if ("url" in this.source) return undefined
    const only = "page" in this.source ? this.source.page : undefined
    const context = "context" in this.source ? this.source.context : this.source.page.context()
    return unavailable(context, policy(this.source.origins), only)
  }
  async openSession(options: SessionOptions) {
    return this.open(options, false)
  }
  /** Interactive Monitor only. Never return a general session or a tool binding. */
  async openMonitorPreview(options: SessionOptions) {
    if (!("url" in this.source) || !this.source.monitor) throw new Error("MONITOR_REQUIRED")
    const session = await this.open(options, true)
    return { monitorId: session.monitorId, close: () => session.close() }
  }
  private async open(options: SessionOptions, preview: boolean) {
    if (this.active) throw new TargetError("CONTROL_BUSY")
    const grants = permissions(options, !("page" in this.source), "url" in this.source)
    this.active = true
    try {
      this.link = await connect(this.source, this.viewport, preview)
      const session = new BrowserSession(this.targetId, this.link, grants, () => {
        this.link = undefined
        this.active = false
      })
      if (this.source.monitor) {
        try {
          await session.share(this.source.monitor)
        } catch (error) {
          await session.close()
          throw error
        }
      }
      return session
    } catch (e) {
      const link = this.link
      this.link = undefined
      this.active = false
      await link?.dispose()
      throw e
    }
  }
  // Static tool descriptions are derived from the same explicit grant as the live session.
  binding(text = false, image = false) {
    const tabs = !("page" in this.source)
    const open = () =>
      this.openSession({
        permissions: [
          "ui.observe",
          "control",
          ...(text ? ["input.text" as const] : []),
          ...(image ? ["display.snapshot" as const] : []),
        ],
        required: ["ui.observe", "control"],
      })
    return Object.assign(open, {
      profile: (allowText: boolean) => {
        const schemas = browserActionSchemas(text && allowText, tabs, "url" in this.source)
        return {
          actions: schemas,
          image,
          parse: (raw: unknown) => {
            const result = parseBrowserAction(raw)
            return result && schemas.some((s) => s.type === result.type) ? result : undefined
          },
        }
      },
    })
  }
}

/** Operator-supplied targets only. Discovery never scans personal profiles or debugging ports. */
export class BrowserProvider implements TargetManager {
  private readonly targets = new Map<string, BrowserDevice>()
  constructor(sources: Readonly<Record<string, BrowserSource>>) {
    for (const [targetId, source] of Object.entries(sources)) {
      if (!/^[a-zA-Z0-9._-]{1,96}$/.test(targetId)) throw new Error("INVALID_TARGET")
      this.targets.set(targetId, new BrowserDevice(targetId, source))
    }
  }
  async list(): Promise<Target[]> {
    return Array.from(this.targets, ([targetId, device]) => {
      const reason = device.unavailable()
      return {
        targetId,
        platform: device.platform,
        environment: "browser",
        state: reason === "ORIGIN_DENIED" ? "unauthorized" : reason ? "offline" : "ready",
      }
    })
  }
  async *watch(signal?: AbortSignal) {
    const states = new Map<string, Target["state"]>()
    while (!signal?.aborted && this.targets.size) {
      for (const target of await this.list()) {
        if (signal?.aborted) return
        if (states.get(target.targetId) === target.state) continue
        states.set(target.targetId, target.state)
        yield target
      }
      // Only inspect local Playwright state while a caller is watching.
      try {
        await delay(250, undefined, { signal })
      } catch (error) {
        if (signal?.aborted) return
        throw error
      }
    }
  }
  async ensureReady(targetId: string) {
    const device = this.targets.get(targetId)
    if (!device) throw new Error("TARGET_NOT_SHARED")
    const reason = device.unavailable()
    if (reason) throw new TargetError(reason)
    return device
  }
  bindings(text = false, image = false) {
    return new Map(Array.from(this.targets, ([id, device]) => [id, device.binding(text, image)]))
  }
}
