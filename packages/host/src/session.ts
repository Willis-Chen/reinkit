import type {
  Binding,
  Intent,
  MediaRequest,
  Receipt,
  SessionEvent,
  SessionOptions,
  WireResults,
} from "@reinkit/protocol"
import { orderedActionId } from "@reinkit/protocol"
import type { Device, DeviceSession } from "./index.js"
import { RuntimeClient } from "./transport.js"

type Link = {
  port: number
  token: string
  targetId: string
  mediaOpenTimeoutMs?: number
  close(): Promise<void>
}
type Lease = WireResults["session.open"]
type Provider = {
  bracketSnapshot?: import("./snapshot.js").BracketSnapshot
  connectRuntime(): Promise<Link>
  dispose?(): Promise<void>
}
type RuntimeSessionOptions = SessionOptions & { frameObservations?: boolean }
const eventTypes: SessionEvent["type"][] = [
  "control.revoked",
  "action.changed",
  "capabilities.changed",
  "surface.changed",
  "observation.available",
  "media.ended",
  "device.changed",
  "app.changed",
  "ui.changed",
  "transfer.changed",
  "diagnostics.changed",
]

const subscriptions = (frames: boolean) =>
  frames ? eventTypes : eventTypes.filter((type) => type !== "observation.available")

/** The transport owns the tunnel. Runtime bootstrap stays with the deployer. */
export class AndroidDevice implements Device {
  constructor(private readonly transport: Provider) {}
  async openSession(options: RuntimeSessionOptions) {
    return AndroidSession.open(this.transport, options)
  }
}

async function connect(link: Link, onEvent: (event: SessionEvent) => void) {
  try {
    return await RuntimeClient.connect(
      {
        port: link.port,
        token: link.token,
        onEvent,
        ...(link.mediaOpenTimeoutMs ? { mediaOpenTimeoutMs: link.mediaOpenTimeoutMs } : {}),
      },
      {
        targetId: link.targetId,
        versions: ["0.1"],
        mediaFormats: ["video/avc", "video/hevc", "audio/raw", "audio/mp4a-latm", "audio/opus"],
      },
    )
  } catch (error) {
    await link.close()
    throw error
  }
}

/** Administrative SDK. Only pass the five projected AgentTools to an untrusted caller. */
export class RuntimeSession implements DeviceSession {
  private sequence = 0

  bracketSnapshot(observationId: string) {
    return this.provider.bracketSnapshot?.(observationId)
  }

  /** Allocate once per intent. Retain the returned ID for wait/cancel, including after resume. */
  nextActionId() {
    return orderedActionId(++this.sequence)
  }

  private timer: ReturnType<typeof setTimeout> | undefined
  private epoch: number | undefined
  private ended = false
  private reconnecting = false
  private readonly listeners = new Set<(event?: SessionEvent) => void>()
  private lastSeq = 0
  private readonly replay: SessionEvent[] = []
  private replayOverflow = false

  protected constructor(
    private readonly provider: Provider,
    private link: Link,
    private rpc: RuntimeClient,
    private lease: Lease,
    private readonly types = eventTypes,
  ) {}
  static open(provider: Provider, { frameObservations = true, ...options }: RuntimeSessionOptions) {
    return RuntimeSession.establish(
      provider,
      options,
      (...args) => new RuntimeSession(...args, subscriptions(frameObservations)),
    )
  }
  protected static async establish<T extends RuntimeSession>(
    provider: Provider,
    options: SessionOptions,
    create: (provider: Provider, link: Link, client: RuntimeClient, lease: Lease) => T,
  ) {
    const link = await provider.connectRuntime()
    let session: T | undefined
    const { client, negotiated } = await connect(link, (e) => session?.receive(e))
    try {
      const lease = await client.request("session.open", {
        ...options,
        runtimeId: negotiated.runtimeId,
      })
      session = create(provider, link, client, lease)
      const baseline = await client.request("events.subscribe", {
        ...session.binding,
        types: session.types,
      })
      session.lastSeq = Math.max(session.lastSeq, baseline.seq)
      session.renew()
      return session
    } catch (e) {
      client.close()
      await link.close()
      throw e
    }
  }

  get binding(): Binding {
    return { runtimeId: this.lease.runtimeId, sessionId: this.lease.sessionId }
  }
  get client() {
    return this.rpc
  }
  get controlEpoch() {
    return this.epoch
  }

  private receive(event: SessionEvent) {
    if (event.type === "control.revoked" && event.data.controlEpoch === this.epoch)
      this.epoch = undefined
    if (event.seq <= this.lastSeq) return
    this.lastSeq = event.seq
    if (this.reconnecting && !this.listeners.size) {
      if (this.replay.length >= 128) this.replayOverflow = true
      else this.replay.push(event)
    }
    for (const listener of this.listeners) listener(event)
    // A late event may arrive while session.close is in flight. No further
    // requests are legal then, and a failed ack would abort the close receipt.
    if (!this.ended && event.seq % 32 === 0) {
      const client = this.rpc
      void client
        .request("events.ack", { ...this.binding, seq: event.seq })
        .catch(() => client.close())
    }
  }

  get connected() {
    return !this.ended && !this.reconnecting && !this.rpc.signal.aborted
  }

  private renew() {
    clearTimeout(this.timer)
    const client = this.rpc
    const lost = () => {
      if (client !== this.rpc) return
      clearTimeout(this.timer)
      this.epoch = undefined
      for (const listener of this.listeners) listener()
    }
    client.signal.addEventListener("abort", lost, { once: true })
    const schedule = (ttl: number) => {
      if (this.ended || this.rpc !== client || client.signal.aborted) return
      this.timer = setTimeout(
        async () => {
          try {
            const lease = await client.request("session.renew", this.binding)
            schedule(lease.leaseMs)
          } catch {
            client.close()
          }
        },
        Math.max(1, Math.floor(ttl / 3)),
      )
    }
    schedule(this.lease.leaseMs)
  }

  /** Explicit resume rotates the token and relinquishes control. Never repeat a write. */
  async resume() {
    if (this.ended || this.reconnecting) throw new Error("Session unavailable")
    this.reconnecting = true
    try {
      this.rpc.close()
      await this.link.close()
      const link = await this.provider.connectRuntime()
      let live = false
      const { client } = await connect(link, (e) => {
        if (live) this.receive(e)
      })
      try {
        if (this.ended) throw new Error("Closed")
        const lease = await client.request("session.resume", {
          ...this.binding,
          resumeToken: this.lease.resumeToken,
        })
        if (this.ended) throw new Error("Closed")
        this.link = link
        this.rpc = client
        this.lease = lease
        live = true
        const baseline = await client.request("events.subscribe", {
          ...this.binding,
          types: this.types,
          afterSeq: this.lastSeq,
        })
        this.renew()
        return baseline.snapshot
      } catch (e) {
        client.close()
        await link.close()
        throw e
      }
    } finally {
      this.reconnecting = false
    }
  }

  describe() {
    return this.rpc.request("session.describe", this.binding)
  }
  observe(input: Parameters<DeviceSession["observe"]>[0]) {
    return this.rpc.request("observe", { ...input, ...this.binding })
  }
  async acquireControl() {
    const acquired = await this.rpc.request("control.acquire", this.binding)
    this.epoch = acquired.controlEpoch
    return acquired
  }
  async releaseControl() {
    const controlEpoch = this.epoch
    if (controlEpoch === undefined) return
    this.epoch = undefined
    await this.rpc.request("control.release", { ...this.binding, controlEpoch })
  }
  async act(input: Intent) {
    if (this.epoch === undefined) throw new Error("CONTROL_REQUIRED")
    return this.rpc.request("act", { ...input, ...this.binding, controlEpoch: this.epoch })
  }
  async actAndWait(input: Intent, timeoutMs: number): Promise<Receipt> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30000)
      throw new RangeError("Invalid action timeout")
    const client = this.rpc
    let finish!: (receipt?: Receipt) => void
    const done = new Promise<Receipt | undefined>((resolve) => {
      finish = resolve
    })
    // A fast device can publish the final receipt before replying to act.
    const listen = (event?: SessionEvent) => {
      if (!event) finish()
      else if (
        event.type === "action.changed" &&
        event.data.actionId === input.actionId &&
        event.data.status !== "accepted"
      )
        finish(event.data)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    this.listeners.add(listen)
    try {
      const first = await this.act(input)
      if (first.status !== "accepted") return first
      timer = setTimeout(finish, timeoutMs)
      const receipt = await done
      if (receipt) return receipt
      if (client !== this.rpc || !this.connected)
        return { actionId: input.actionId, status: "unknown", code: "CHECK_RECEIPT" }
      // Missing notification: read the ledger once, never resubmit the action.
      return this.wait({ actionId: input.actionId, timeoutMs: 0 })
    } finally {
      clearTimeout(timer)
      this.listeners.delete(listen)
    }
  }
  async wait(
    input: { actionId: string; timeoutMs: number },
    signal?: AbortSignal,
  ): Promise<Receipt> {
    signal?.throwIfAborted()
    const result = this.rpc.request("wait", { ...input, ...this.binding })
    if (!signal) return result
    let abort: () => void = () => {}
    try {
      return await Promise.race([
        result,
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason)
          signal.addEventListener("abort", abort, { once: true })
        }),
      ])
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }
  cancel(input: { actionId: string }) {
    return this.rpc.request("cancel", { ...input, ...this.binding })
  }
  openMedia(input: MediaRequest, options?: { livePlayback?: boolean }) {
    return this.rpc.openMedia({ ...input, ...this.binding }, options)
  }
  readBlob(blobId: string) {
    return this.rpc.readBlob({ ...this.binding, blobId })
  }
  async *events(signal?: AbortSignal) {
    const queue = this.replay.splice(0)
    let done = this.ended || this.rpc.signal.aborted
    let overflow = this.replayOverflow
    this.replayOverflow = false
    if (overflow) done = true
    let wake: (() => void) | undefined
    const stop = () => {
      done = true
      wake?.()
    }
    const listen = (event?: SessionEvent) => {
      if (!event) return stop()
      if (queue.length >= 128) {
        overflow = true
        stop()
        return
      }
      queue.push(event)
      wake?.()
    }
    this.listeners.add(listen)
    signal?.addEventListener("abort", stop, { once: true })
    try {
      while (!done && !signal?.aborted) {
        const event = queue.shift()
        if (event) yield event
        else
          await new Promise<void>((resolve) => {
            wake = resolve
          })
      }
      if (overflow) throw new Error("RESYNC_REQUIRED")
    } finally {
      signal?.removeEventListener("abort", stop)
      this.listeners.delete(listen)
    }
  }
  async close() {
    if (this.ended) return
    this.ended = true
    clearTimeout(this.timer)
    try {
      if (!this.rpc.signal.aborted) await this.rpc.request("session.close", this.binding)
    } finally {
      this.rpc.close()
      try {
        await this.link.close()
      } finally {
        await this.provider.dispose?.()
      }
    }
  }
}

export class AndroidSession extends RuntimeSession {
  static override open(
    provider: Provider,
    { frameObservations = true, ...options }: RuntimeSessionOptions,
  ) {
    const types = subscriptions(frameObservations)
    return AndroidSession.establish(
      provider,
      options,
      (...args) => new AndroidSession(...args, types),
    )
  }
  async invoke(operation: string, params: Record<string, unknown> = {}) {
    return this.client.request("android.invoke", {
      operation,
      params,
      ...this.binding,
      ...(this.controlEpoch === undefined ? {} : { controlEpoch: this.controlEpoch }),
    })
  }
}
