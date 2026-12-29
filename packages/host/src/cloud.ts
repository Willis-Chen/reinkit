import { existsSync, statSync } from "node:fs"
import { isIPv6 } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { AdbTransport } from "./android-adb.js"
import { installAndroidCompanion, startAndroidShell } from "./android-runtime.js"
import { HdcTransport } from "./hdc/transport.js"
import { holdPluginFiles, installedEntry, readPlugins } from "./plugin-config.js"
import { AndroidDevice } from "./session.js"

export type CloudQuery = {
  platform: "android" | "harmony"
  page: number
  query: string
  mine: boolean
}

export type CloudItem = Pick<CloudQuery, "platform"> & {
  serial: string
  model: string
  version: string
  borrowed: boolean
}

export interface CloudLease {
  readonly owned: boolean
  /** Exact process names supplied only by a trusted provider. */
  readonly androidAutomationProcesses?: readonly string[]
  /** UTC milliseconds. check() maintains the provider lease and updates this deadline. */
  readonly expiresAt: number
  check(): Promise<void>
  /** Revalidate ownership before resolving each transient address. */
  addresses(): Promise<string[]>
  /** Explicitly return this reservation. Never call for connection or app cleanup. */
  release(): Promise<void>
}

export interface CloudProvider {
  list(query: CloudQuery): Promise<{ items: CloudItem[]; pageSize: number; total: number }>
  login(prompt: (url: string) => Promise<void>, signal: AbortSignal): Promise<void>
  acquire(item: CloudItem): Promise<CloudLease>
  close(): Promise<void>
}

// Only the trusted application entry supplies the bundle URL. Never load a module from IPC.
export function hasBundledCloudProvider(entry: URL): boolean {
  return entry.protocol === "file:" && existsSync(entry)
}

export async function loadCloudProvider(entry: URL): Promise<CloudProvider | undefined> {
  if (!hasBundledCloudProvider(entry)) return
  const plugin = await import(entry.href)
  return plugin.createProvider()
}

export async function loadConfiguredCloudProvider(
  bundledEntry?: URL,
  options: { retainFiles?: boolean } = {},
): Promise<CloudProvider | undefined> {
  if (bundledEntry && hasBundledCloudProvider(bundledEntry)) return loadCloudProvider(bundledEntry)
  const enabled = [...readPlugins().values()].filter((plugin) => plugin.enabled)
  if (enabled.length > 1)
    throw new Error("Multiple cloudProvider plugins enabled. Disable all but one.")
  if (!enabled[0]) return
  const provider = await loadCloudProvider(installedEntry(enabled[0]))
  if (
    !provider ||
    typeof provider.list !== "function" ||
    typeof provider.login !== "function" ||
    typeof provider.acquire !== "function" ||
    typeof provider.close !== "function"
  )
    throw new Error("Invalid cloudProvider returned by createProvider()")
  if (!options.retainFiles) return provider
  const release = holdPluginFiles(enabled[0].id)
  return {
    list: (query) => provider.list(query),
    login: (prompt, signal) => provider.login(prompt, signal),
    acquire: (item) => provider.acquire(item),
    async close() {
      try {
        await provider.close()
      } finally {
        release()
      }
    },
  }
}

export function resolveCloudArtifacts(serviceDir: URL): URL {
  const android = new URL("../android/", serviceDir)
  return statSync(new URL("shell.apk", android), { throwIfNoEntry: false })?.isFile()
    ? android
    : new URL("../runtime/", serviceDir)
}

export type CloudConnection = {
  target: string
  android?: AndroidDevice
  stopForUpdate?: (runtimeId: string) => Promise<void>
  recoverAutomation?: (lease: CloudLease, runtimeId: string) => Promise<boolean>
  prepareCompanion?: (replace?: boolean) => Promise<"installed" | "present">
}

function authority(address: string) {
  const i = address.lastIndexOf(":")
  const host = address.slice(0, i)
  return isIPv6(host) ? `[${host}]${address.slice(i)}` : address
}

export async function prepareCloudConnection(
  item: CloudItem,
  address: string,
  artifacts: URL,
  signal: AbortSignal,
  progress?: (stage: "upload" | "start") => void,
): Promise<CloudConnection> {
  signal.throwIfAborted()
  if (item.platform === "harmony") {
    const source = `hdc://${authority(address)}`
    const candidates = await HdcTransport.listDevices(source, signal)
    const device = candidates.find((d) => d.serial === item.serial)
    if (!device && candidates.length) throw new Error("TARGET_MISMATCH")
    if (device?.state !== "device") throw new Error("HDC_UNREACHABLE")
    return { target: device.targetId }
  }
  const target = `adbd://${authority(address)}`
  const adb = new AdbTransport(target)
  const options = { hardwareSerial: item.serial, signal }
  await startAndroidShell(adb, {
    ...options,
    shellApk: new URL("shell.apk", artifacts),
    ...(progress && { progress }),
  })
  const android = new AndroidDevice({
    async connectRuntime() {
      signal.throwIfAborted()
      if ((await adb.shell("getprop ro.serialno")) !== item.serial)
        throw new Error("TARGET_MISMATCH")
      signal.throwIfAborted()
      const link = await adb.connectRuntime()
      if (signal.aborted) {
        await link.close()
        signal.throwIfAborted()
      }
      return { ...link, targetId: item.serial }
    },
  })
  return {
    target,
    android,
    stopForUpdate: async (runtimeId) => {
      if (!/^[a-f0-9-]{36}$/.test(runtimeId) || !/^[A-Za-z0-9_.-]+$/.test(item.serial))
        throw new Error("TARGET_MISMATCH")
      signal.throwIfAborted()
      const state = "/data/local/tmp/reinkit/state"
      // User-requested refresh only. The pid and unique socket must still
      // belong to the exact Shell instance that served this preview.
      const stopped = await adb.shell(
        `test "$(id -u)" = 2000 && test "$(getprop ro.serialno)" = '${item.serial}' && test "$(am get-current-user)" = 0 && p=$(pidof reinkit.shell) && test "$p" = "$(head -1 ${state})" && test "$(sed -n 2p ${state})" = 'dev.reinkit.${runtimeId}' && kill -TERM "$p" && echo stopped || true`,
      )
      if (stopped !== "stopped") throw new Error("TARGET_MISMATCH")
    },
    recoverAutomation: async (lease, runtimeId) => {
      if (!(await freeAutomation(adb, item.serial, runtimeId, lease, signal))) return false
      // The active Shell is shared by all sessions. A short observation session reconnects its backend.
      await sleep(300, undefined, { signal })
      const probe = await android.openSession({
        permissions: ["ui.observe"],
        required: [],
        frameObservations: false,
      })
      try {
        if (probe.binding.runtimeId !== runtimeId) throw new Error("TARGET_MISMATCH")
        return (await probe.describe()).capabilities["ui.observe"]?.state === "ready"
      } finally {
        await probe.close()
      }
    },
    prepareCompanion: (replace = false) =>
      installAndroidCompanion(adb, new URL("companion.apk", artifacts), { ...options, replace }),
  }
}

// Only after the active session failed to attach. Never use a wildcard, an
// unmanaged process name or a PID carried over from a previous connection.
async function freeAutomation(
  adb: AdbTransport,
  serial: string,
  runtimeId: string,
  lease: CloudLease,
  signal: AbortSignal,
) {
  const allowed = lease.androidAutomationProcesses?.filter(
    (name) => name === "uiautomator" || /^[a-zA-Z][a-zA-Z0-9_.]*:[a-zA-Z0-9_]+$/.test(name),
  )
  if (!allowed?.length || !/^[a-zA-Z0-9_.-]+$/.test(serial) || !/^[a-f0-9-]{36}$/.test(runtimeId))
    return false
  signal.throwIfAborted()
  if (lease.expiresAt <= Date.now()) return false
  const owned = `test "$(id -u)" = 2000 && test "$(am get-current-user)" = 0 && test "$(getprop ro.serialno)" = '${serial}' && test "$(sed -n 2p /data/local/tmp/reinkit/state)" = 'dev.reinkit.${runtimeId}'`
  const busy = "dumpsys accessibility | grep -qiE '^[[:space:]]*Ui ?Automation\\['"
  const ps = "ps -A -o UID,PID,PPID,NAME"
  const listing = await adb.shell(
    `${owned} && ${busy} && ${ps} | awk '$1==2000 && $3==1 {print $2,$4}' || true`,
  )
  const matches = listing
    .split(/\r?\n/)
    .map((row) => row.split(" "))
    .filter(([pid, name]) => pid && /^[1-9][0-9]+$/.test(pid) && name && allowed.includes(name))
  if (matches.length !== 1 || !matches[0]) return false
  const [pid, name] = matches[0]
  signal.throwIfAborted()
  await lease.check()
  signal.throwIfAborted()
  if (lease.expiresAt <= Date.now()) return false
  // Recheck identity, parent and UID in the very same shell invocation as TERM.
  const result = await adb.shell(
    `${owned} && ${busy} && test "$(${ps} | awk '$2==${pid} {print $1,$3,$4}')" = '2000 1 ${name}' && kill -TERM ${pid} && echo released || true`,
  )
  return result === "released"
}
