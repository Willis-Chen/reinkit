import type { SessionOptions } from "@reinkit/protocol"
import { HdcTransport } from "../hdc/transport.js"
import type { Device, Target, TargetManager } from "../index.js"
import { RuntimeSession } from "../session.js"
import { installedCapture } from "./cast.js"
import { preparedCapture } from "./drivers.js"
import type { Capture } from "./media.js"
import { HarmonyRuntime } from "./runtime.js"
import { inspect } from "./uitest.js"

export type HarmonyOptions = { capture?: Capture; signal?: AbortSignal }
export class HarmonyDevice implements Device {
  constructor(
    readonly transport: HdcTransport,
    private readonly options: HarmonyOptions = {},
  ) {}
  async probe() {
    this.options.signal?.throwIfAborted()
    const link = await this.transport.connect()
    try {
      this.options.signal?.throwIfAborted()
      const info = await inspect(link)
      this.options.signal?.throwIfAborted()
      return info
    } finally {
      await link.close()
    }
  }
  async openSession(input: SessionOptions & { frameObservations?: boolean }) {
    const { signal, capture } = this.options
    signal?.throwIfAborted()
    const link = await this.transport.connect()
    let runtime: HarmonyRuntime | undefined
    try {
      signal?.throwIfAborted()
      const info = await inspect(link)
      signal?.throwIfAborted()
      const video =
        capture ??
        (input.permissions.includes("display.stream")
          ? ((await preparedCapture(link, info)) ?? (await installedCapture(link, info)))
          : undefined)
      signal?.throwIfAborted()
      runtime = new HarmonyRuntime(link, info, video, signal)
      const session = await RuntimeSession.open(runtime, input)
      signal?.throwIfAborted()
      return session
    } catch (e) {
      if (runtime) await runtime.dispose()
      else await link.close()
      throw e
    }
  }
}

export class HarmonyProvider implements TargetManager {
  constructor(
    private readonly source = HdcTransport.localServer,
    private readonly options: HarmonyOptions = {},
  ) {}
  private snapshot(devices: Awaited<ReturnType<typeof HdcTransport.listDevices>>): Target[] {
    return devices.map((d) => ({
      targetId: d.targetId,
      platform: "harmony",
      environment: "mobile",
      state: d.state === "device" ? "ready" : d.state,
    }))
  }
  async list() {
    return this.snapshot(await HdcTransport.listDevices(this.source))
  }
  async *watch(signal?: AbortSignal) {
    let last: Target[] = []
    for await (const devices of HdcTransport.watchDevices(this.source, signal)) {
      const next = this.snapshot(devices)
      for (const t of last)
        if (!next.some((n) => n.targetId === t.targetId)) yield { ...t, state: "offline" as const }
      yield* next
      last = next
    }
  }
  async ensureReady(targetId: string) {
    const transport = new HdcTransport(targetId)
    if (transport.source !== this.source) throw new Error("TARGET_MISMATCH")
    const device = new HarmonyDevice(transport, this.options)
    await device.probe()
    return device
  }
}
