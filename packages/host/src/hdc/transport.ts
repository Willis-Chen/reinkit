import { setTimeout as sleep } from "node:timers/promises"
import { channel, localHdc, parseHdcSource, validKey } from "./channel.js"

export type HdcDevice = {
  platform: "harmony"
  targetId: string
  serial: string
  state: "device" | "offline" | "unauthorized"
  model?: string
}
export type HdcSnapshot = { source: string; devices: HdcDevice[]; failed: boolean }
export type HdcLink = { source: string; key: string; targetId: string; close(): Promise<void> }

async function list(source: string, signal?: AbortSignal) {
  const lines = await channel(source, "", "list targets -v", signal)
  const entries = new Map<string, HdcDevice>()
  for (const line of lines.split(/\r?\n/)) {
    if (!line || line === "[Empty]") continue
    const [serial, kind, status] = line.trim().split(/\s+/)
    if (kind === "UART") continue
    if (!serial || !validKey(serial) || !kind || !status || entries.has(serial))
      throw new Error("HDC_INVALID_LIST")
    const state = /^connected$/i.test(status)
      ? "device"
      : /unauthori[zs]ed/i.test(status)
        ? "unauthorized"
        : "offline"
    entries.set(serial, {
      platform: "harmony",
      serial,
      state,
      targetId: `${source}/${encodeURIComponent(serial)}`,
    })
  }
  return [...entries.values()]
}

const connections = new Map<string, { users: number; owned: boolean }>()
// Serialize creation and final release. Never remove a connection borrowed from the operator.
const pending = new Map<string, Promise<void>>()
async function exclusive<T>(id: string, task: () => Promise<T>) {
  const next = (pending.get(id) ?? Promise.resolve()).then(task)
  const end = next.then(
    () => {},
    () => {},
  )
  pending.set(id, end)
  try {
    return await next
  } finally {
    if (pending.get(id) === end) pending.delete(id)
  }
}
async function acquire(address: string, server: string) {
  const id = `${server}/${address}`
  await exclusive(id, async () => {
    const existing = connections.get(id)
    if (existing) {
      existing.users++
      return
    }
    const before = (await list(server)).find((d) => d.serial === address)
    let owned = false
    if (!before) {
      const reply = await channel(server, "", `tconn ${address}`)
      // Another client may have connected between the snapshot and tconn.
      owned = /^(?:\[Info\]\s*)?Connect OK\.?$/i.test(reply)
      if (!owned && !/^(?:\[Info\]\s*)?Target is connected, repeat operation\.?$/i.test(reply))
        throw new Error("HDC_CONNECT_FAILED")
    }
    connections.set(id, { users: 1, owned })
  })
  let released = false
  return () =>
    exclusive(id, async () => {
      if (released) return
      released = true
      const entry = connections.get(id)
      if (!entry || --entry.users > 0) return
      connections.delete(id)
      if (entry.owned) await channel(server, "", `tconn ${address} -remove`)
    })
}

export class HdcTransport {
  static readonly localServer = localHdc
  readonly source: string
  readonly serial: string
  constructor(
    readonly targetId: string,
    private readonly connectServer = localHdc,
  ) {
    const local = parseHdcSource(connectServer)
    if (local.direct || !["127.0.0.1", "::1"].includes(local.host))
      throw new TypeError("Expected local HDC Server")
    const match = /^(hdcd?:\/\/[^/]+)(?:\/([^/]+))?$/.exec(targetId)
    if (!match?.[1]) throw new TypeError("Invalid HDC target")
    this.source = match[1]
    const { direct, address } = parseHdcSource(this.source)
    if (direct === !!match[2]) throw new TypeError("Expected explicit HDC target")
    this.serial = direct ? address : decodeURIComponent(match[2] ?? "")
    if (!validKey(this.serial)) throw new TypeError("Invalid HDC target key")
  }
  static async listDevices(source = localHdc, signal?: AbortSignal): Promise<HdcDevice[]> {
    const { direct, address } = parseHdcSource(source)
    if (!direct) return list(source, signal)
    const target = (await list(localHdc, signal)).find((d) => d.serial === address)
    return [
      { platform: "harmony", targetId: source, serial: address, state: target?.state ?? "offline" },
    ]
  }
  static async *watchDevices(source = localHdc, signal?: AbortSignal): AsyncGenerator<HdcDevice[]> {
    const { direct, address } = parseHdcSource(source)
    signal?.throwIfAborted()
    const release = direct ? await acquire(address, localHdc) : undefined
    let last: string | undefined
    try {
      while (!signal?.aborted) {
        const devices = await HdcTransport.listDevices(source, signal)
        const state = JSON.stringify(devices)
        if (state !== last) {
          last = state
          yield devices
        }
        await sleep(2000, undefined, { signal })
      }
    } catch (err) {
      if (!signal?.aborted) throw err
    } finally {
      await release?.()
    }
  }
  async connect(): Promise<HdcLink> {
    const { direct } = parseHdcSource(this.source)
    const server = direct ? this.connectServer : this.source
    const close =
      direct || connections.has(`${server}/${this.serial}`)
        ? await acquire(this.serial, server)
        : async () => {}
    try {
      const device = (await list(server)).find((d) => d.serial === this.serial)
      if (device?.state !== "device")
        throw new Error(device?.state === "unauthorized" ? "HDC_UNAUTHORIZED" : "HDC_OFFLINE")
      return {
        source: server,
        key: this.serial,
        targetId: this.targetId,
        close,
      }
    } catch (e) {
      await close()
      throw e
    }
  }
}

export class HdcDiscovery {
  private readonly sources = new Map<string, AbortController>()
  constructor(private readonly publish: (value: HdcSnapshot) => void) {}
  setSources(sources: readonly string[] = [localHdc], refresh = false) {
    const next = new Set(sources)
    for (const s of next) parseHdcSource(s)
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
        for await (const devices of HdcTransport.watchDevices(source, signal)) {
          if (signal.aborted) return
          this.publish({ source, devices, failed: false })
        }
      } catch {
        if (signal.aborted) return
        this.publish({ source, devices: [], failed: true })
        if (parseHdcSource(source).direct) return
        await sleep(4000, undefined, { signal }).catch(() => {})
      }
    }
  }
  close() {
    this.setSources([])
  }
}
