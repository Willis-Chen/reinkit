import { acquireDaemon, Unauthorized } from "./adb/daemon.js"
import { localServer, parseSource, serialPattern, serverLists } from "./adb/server.js"
import { consoleCommand, forward, push, reverse, services, shell } from "./adb/services.js"

const endpoint = /^(?:tcp:\d{1,5}|localabstract:[a-zA-Z0-9_.-]{1,100})$/

export type AdbDevice = {
  platform: "android"
  serial: string
  state: "device" | "unauthorized" | "offline"
  model?: string
  targetId: string
}

/** Emulator-wide audio routing, separate from Android Runtime capture permissions. */
export type EmulatorMicrophone = { setEnabled(enabled: boolean): Promise<void> }

function devices(source: string, result: string) {
  const list: AdbDevice[] = []
  for (const line of result.split(/\r?\n/)) {
    const [serial, state, ...fields] = line.trim().split(/\s+/)
    if (!serial || !serialPattern.test(serial)) continue
    if (state !== "device" && state !== "offline" && state !== "unauthorized") continue
    const model = fields.find((field) => field.startsWith("model:"))?.slice(6)
    list.push({
      platform: "android",
      serial,
      state,
      ...(model ? { model } : {}),
      targetId: source === localServer ? serial : `${source}/${serial}`,
    })
  }
  return list
}

/** A bare serial always belongs to the default server. A direct endpoint must be explicit. */
export class AdbTransport {
  static readonly localServer = localServer
  readonly source: string
  readonly serial: string

  constructor(readonly targetId: string) {
    if (typeof targetId !== "string") throw new TypeError("Invalid ADB target")
    const match = /^((?:adb|adbd):\/\/[^/]+)(?:\/(.+))?$/.exec(targetId)
    this.source = match?.[1] ?? localServer
    const { address, direct } = parseSource(this.source)
    this.serial = direct ? address : (match?.[2] ?? targetId)
    if (direct ? !!match?.[2] : !serialPattern.test(this.serial))
      throw new TypeError("Invalid ADB target")
  }

  static async listDevices(source = localServer): Promise<AdbDevice[]> {
    if (!parseSource(source).direct) {
      for await (const list of serverLists(source, false)) return devices(source, list)
      throw new Error("No ADB response")
    }
    for await (const list of AdbTransport.watchDevices(source)) return list
    throw new Error("No adbd response")
  }

  /** Each yield replaces the previous snapshot for this source only. */
  static async *watchDevices(
    source = localServer,
    signal?: AbortSignal,
  ): AsyncGenerator<AdbDevice[]> {
    const { direct, address } = parseSource(source)
    signal?.throwIfAborted()
    if (!direct) {
      for await (const list of serverLists(source, true, signal)) yield devices(source, list)
      return
    }
    const entry = { platform: "android" as const, serial: address, targetId: source }
    const link = await acquireDaemon(source).catch((error) => {
      if (error instanceof Unauthorized) return undefined
      throw error
    })
    if (!link) {
      yield [{ ...entry, state: "unauthorized" }]
      return
    }
    try {
      const model = link.daemon.banner.model
      yield [{ ...entry, state: "device", ...(model ? { model } : {}) }]
      await link.waitForClose(signal)
    } finally {
      link.release()
    }
  }

  private localConsole() {
    if (
      this.source !== localServer ||
      !/^emulator-[1-9]\d{0,4}$/.test(this.serial) ||
      Number(this.serial.slice(9)) > 65535 ||
      process.env.ADB_SERVER_SOCKET ||
      process.env.ANDROID_ADB_SERVER_ADDRESS
    )
      return undefined
    return (value: string) => consoleCommand(Number(this.serial.slice(9)), value)
  }

  async emulatorName() {
    const result = await this.localConsole()?.("avd name")
    return result?.split("\n")[0]
  }

  /** Probe only a local emulator console without opening the microphone. */
  async emulatorMicrophone(): Promise<EmulatorMicrophone | undefined> {
    const command = this.localConsole()
    if (!command) return undefined
    const help = await command("help avd")
    if (!/\bhostmicon\b/.test(help) || !/\bhostmicoff\b/.test(help)) return undefined
    return {
      async setEnabled(enabled) {
        if (typeof enabled !== "boolean") throw new TypeError("Expected a microphone switch")
        await command(enabled ? "avd hostmicon" : "avd hostmicoff")
      },
    }
  }

  private async use<T>(
    run: (link: Awaited<ReturnType<typeof services>>) => Promise<T>,
    retain = false,
  ) {
    const link = await services(this.source, this.serial)
    try {
      const result = await run(link)
      if (!retain) link.release()
      return result
    } catch (error) {
      link.release()
      throw error
    }
  }

  /** Trusted deployment operations. Never exposed through DeviceSession or agent tools. */
  shell(command: string) {
    return this.use((link) => shell(link, command))
  }
  push(path: string, data: Uint8Array) {
    return this.use((link) => push(link, path, data))
  }

  async reverse(device: string, host: string) {
    if (!endpoint.test(device) || !endpoint.test(host) || device === "tcp:0" || host === "tcp:0")
      throw new TypeError("Invalid reverse endpoint")
    const { host: server, direct } = parseSource(this.source)
    if (!direct && !["127.0.0.1", "::1", "localhost"].includes(server))
      throw new Error("Reverse requires a local ADB server or direct connection")
    return this.use((link) => reverse(link, device, host), true)
  }

  async forward(device: string) {
    if (!endpoint.test(device) || device === "tcp:0")
      throw new TypeError("Invalid forward endpoint")
    return this.use((link) => forward(link, device), true)
  }

  async connectRuntime() {
    return this.use(async (link) => {
      if ((await shell(link, "id -u")) !== "2000") throw new Error("Non-root shell required")
      const [pid, name, token] = (await shell(link, "cat /data/local/tmp/reinkit/state")).split(
        /\r?\n/,
      )
      if (
        !pid ||
        !/^\d+$/.test(pid) ||
        !name ||
        !token ||
        !/^dev\.reinkit\.[a-f0-9-]+$/.test(name) ||
        (await shell(link, "pidof reinkit.shell")) !== pid
      )
        throw new Error("Runtime needs bootstrap")
      const tunnel = await forward(link, `localabstract:${name}`)
      return { ...tunnel, token, targetId: this.serial }
    }, true)
  }
}
