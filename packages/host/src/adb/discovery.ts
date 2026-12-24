import { setTimeout as sleep } from "node:timers/promises"
import { type AdbDevice, AdbTransport } from "../android-adb.js"
import { localServer, parseSource } from "./server.js"

export type AdbSnapshot = {
  source: string
  devices: AdbDevice[]
  failed: boolean
  localAdbStopped?: boolean
}

/** One subscription per source. A slow or unavailable server never blocks a healthy one. */
export class AdbDiscovery {
  private readonly sources = new Map<string, AbortController>()

  constructor(
    private readonly publish: (snapshot: AdbSnapshot) => void,
    private readonly primary = localServer,
  ) {}

  setSources(additional: readonly string[] = [], refresh = false) {
    const next = new Set([this.primary, ...additional])
    for (const source of next) parseSource(source)
    for (const [source, controller] of this.sources) {
      if (!next.has(source) || refresh) {
        controller.abort()
        this.sources.delete(source)
        if (!next.has(source)) this.publish({ source, devices: [], failed: false })
      }
    }
    for (const source of next) {
      if (this.sources.has(source)) continue
      const controller = new AbortController()
      this.sources.set(source, controller)
      void this.watch(source, controller.signal)
    }
  }

  private async watch(source: string, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        for await (const devices of AdbTransport.watchDevices(source, signal)) {
          if (signal.aborted) return
          this.publish({ source, devices, failed: false })
        }
      } catch (error) {
        if (signal.aborted) return
        const { direct, address } = parseSource(source)
        this.publish({
          source,
          devices: direct
            ? [{ platform: "android", targetId: source, serial: address, state: "offline" }]
            : [],
          failed: true,
          ...(source === localServer && (error as NodeJS.ErrnoException).code === "ECONNREFUSED"
            ? { localAdbStopped: true }
            : {}),
        })
      }
      // Only discovery retries. Session ownership and writes are never replayed.
      if (!signal.aborted) await sleep(4000, undefined, { signal }).catch(() => {})
    }
  }

  close() {
    for (const controller of this.sources.values()) controller.abort()
    this.sources.clear()
  }
}
