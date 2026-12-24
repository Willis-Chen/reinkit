import type { SessionOptions } from "@reinkit/protocol"
import { type AppGrant, agentApplications, appPolicy } from "./agent-apps.js"
import { agentRotation, agentWindows } from "./agent-display.js"
import { AdbTransport } from "./android-adb.js"
import { HarmonyDevice } from "./harmony/provider.js"
import { acceptsInputText } from "./harmony/uitest.js"
import { HdcTransport } from "./hdc/transport.js"
import type { DeviceSession } from "./index.js"
import { IOSDevice } from "./ios.js"
import type { SimulatorLaunch } from "./ios-simulator.js"
import { AndroidDevice } from "./session.js"
import { RemoteError } from "./transport.js"

export function isHdcSource(value: string) {
  return /^hdcd?:\/\//.test(value)
}
export function mobileDevice(targetId: string) {
  return isHdcSource(targetId)
    ? new HarmonyDevice(new HdcTransport(targetId))
    : new AndroidDevice(new AdbTransport(targetId))
}

export type AgentAccess = {
  text?: boolean
  image?: boolean
  readOnly?: boolean
  apps?: readonly AppGrant[]
  rotationTargets?: readonly string[]
}
export type AgentTarget = (() => Promise<DeviceSession>) & {
  platform: "android" | "ios" | "harmony"
  hasLinks?: boolean
  rotation?: (session: DeviceSession) => ReturnType<typeof agentRotation>
  windows?: typeof agentWindows
  allowsApp?: (appId: string, url?: string) => boolean
  applications?: (session: DeviceSession) => ReturnType<typeof agentApplications>
  acceptsText?: (text: string) => boolean
  probe: () => Promise<"device" | "offline" | "unauthorized" | "unknown">
}

/** A host-owned allowlist. A missing device may come online after the server starts.
 * Discovery never broadens the selection or starts a simulator/Connect session. */
export function agentCatalog(
  selection: readonly string[],
  access: AgentAccess = {},
  simulator?: SimulatorLaunch,
) {
  if (access.text && access.readOnly) throw new Error("Invalid grant")
  if (
    access.apps?.some(
      (g) => !selection.includes(g.targetId) || (isHdcSource(g.targetId) && g.links?.length),
    )
  )
    throw new Error("Invalid app target")
  const rotations = new Set(access.rotationTargets)
  if (
    rotations.size !== (access.rotationTargets?.length ?? 0) ||
    [...rotations].some((t) => !selection.includes(t) || t.startsWith("ios:") || isHdcSource(t))
  )
    throw new Error("Invalid rotation target")
  const base: SessionOptions = {
    permissions: access.readOnly ? ["ui.observe"] : ["control", "ui.observe"],
    required: access.readOnly ? ["ui.observe"] : ["control", "ui.observe"],
  }
  if (access.text) base.permissions.push("input.text")
  if (access.image) base.permissions.push("display.snapshot")
  const targets = new Map<string, AgentTarget>()
  let harmony = 0
  // Share only concurrent directory reads. Never cache an online result across refreshes.
  type Entry = { serial: string; state: "device" | "offline" | "unauthorized" }
  const reading = new Map<string, Promise<Entry[]>>()
  function list(source: string) {
    const pending = reading.get(source)
    if (pending) return pending
    const next = (
      source === "ios"
        ? simulator
          ? IOSDevice.discover()
          : IOSDevice.listDevices()
        : (isHdcSource(source) ? HdcTransport : AdbTransport).listDevices(source)
    ).finally(() => reading.delete(source))
    reading.set(source, next)
    return next
  }
  for (const id of new Set(selection)) {
    if (!id || (id.length > 160 && !isHdcSource(id))) throw new Error("Invalid target")
    const grants = access.apps?.filter((g) => g.targetId === id) ?? []
    const policy = appPolicy(id, grants)
    const readOnly = !!access.readOnly
    const options: SessionOptions = { ...base, permissions: [...base.permissions] }
    if (policy.size && !isHdcSource(id)) options.permissions.push("app.manage")
    if (rotations.has(id)) {
      options.permissions.push("device.read")
      if (!readOnly) options.permissions.push("device.manage")
    }
    const ios = id.startsWith("ios:")
    const transport = ios
      ? undefined
      : isHdcSource(id)
        ? new HdcTransport(id)
        : new AdbTransport(id)
    const device = !transport
      ? new IOSDevice(id)
      : transport instanceof HdcTransport
        ? new HarmonyDevice(transport)
        : new AndroidDevice(transport)
    const source = transport?.source ?? "ios"
    const serial = transport?.serial ?? id
    let label = id
    if (transport instanceof HdcTransport) {
      do {
        label = `harmony-${++harmony}`
      } while (selection.includes(label))
    }
    const platform: AgentTarget["platform"] = ios
      ? "ios"
      : transport instanceof HdcTransport
        ? "harmony"
        : "android"
    const probe: AgentTarget["probe"] = async () => {
      if (source.startsWith("hdcd://")) return "unknown"
      return (await list(source)).find((d) => d.serial === serial)?.state ?? "offline"
    }
    const open = async () => {
      const state = await probe()
      if (state === "offline" || state === "unauthorized") throw new Error("Target unavailable")
      if (device instanceof IOSDevice) return device.openSession(options, simulator)
      try {
        return await device.openSession(options)
      } catch (error) {
        // Older Android runtimes rejected even an optional snapshot grant.
        // Keep reads available without requesting any video permission.
        if (
          !(device instanceof AndroidDevice) ||
          !access.image ||
          !(error instanceof RemoteError) ||
          error.detail.data?.code !== "CAPABILITY_UNAVAILABLE"
        )
          throw error
        return device.openSession({
          ...options,
          permissions: options.permissions.filter((p) => p !== "display.snapshot"),
        })
      }
    }
    targets.set(
      label,
      Object.assign(open, {
        platform,
        probe,
        ...(platform === "android" ? { windows: agentWindows } : {}),
        ...(rotations.has(id)
          ? { rotation: (session: DeviceSession) => agentRotation(session, readOnly) }
          : {}),
        ...(policy.size
          ? {
              hasLinks: !readOnly && [...policy.values()].some((links) => links.length > 0),
              allowsApp: (appId: string, url?: string) =>
                policy.has(appId) && (url === undefined || !!policy.get(appId)?.includes(url)),
              ...(platform !== "harmony"
                ? {
                    applications: (session: DeviceSession) =>
                      agentApplications(session, id, policy, readOnly),
                  }
                : {}),
            }
          : {}),
        ...(platform === "harmony" ? { acceptsText: acceptsInputText } : {}),
      }),
    )
  }
  if (!targets.size) throw new Error("No devices selected")
  return targets
}

/** SDK callers can still require all selected transports to be online at bind time. */
export async function bindAgentTargets(
  selection: readonly string[],
  allowText = false,
  simulator?: SimulatorLaunch,
) {
  const targets = agentCatalog(selection, { text: allowText }, simulator)
  await Promise.all(
    [...targets.values()].map(async ({ probe }) => {
      const state = await probe()
      if (state !== "device" && state !== "unknown") throw new Error("Target unavailable")
    }),
  )
  return targets
}
