import { execFile } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import type { Receipt } from "@reinkit/protocol"
import { AndroidApplications } from "./application.js"
import type { DeviceSession } from "./index.js"
import { simulatorId } from "./ios-simulator.js"
import { AndroidSession, RuntimeSession } from "./session.js"
import { RemoteError } from "./transport.js"

export type AppGrant = { targetId: string; appId: string; links?: readonly string[] }
export type AppState = "foreground" | "background" | "running" | "stopped"
export type AppWrite = "launch" | "restart" | "stop" | "open"

export function appPolicy(targetId: string, grants: readonly AppGrant[]) {
  const policy = new Map<string, readonly string[]>()
  for (const { appId, links = [] } of grants) {
    if (
      !/^[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/.test(appId) ||
      appId.length > 200 ||
      policy.has(appId) ||
      policy.size >= 32 ||
      appId === "dev.reinkit.companion" ||
      appId === "com.android.shell" ||
      (targetId.startsWith("ios:") && (!simulatorId.test(targetId.slice(4)) || links.length > 0))
    )
      throw new Error("Invalid app grant")
    for (const url of links) {
      if (
        url.length > 1024 ||
        !/^[a-z][a-z0-9+.-]*:\/\/[a-zA-Z0-9.-]+(?:\/[a-zA-Z0-9_./~-]*)?$/.test(url) ||
        /^(?:http|intent|content|javascript|file|data|blob|about):/.test(url) ||
        !new URL(url).hostname
      )
        throw new Error("Invalid link grant")
    }
    policy.set(appId, [...links])
  }
  return policy
}

async function installed(udid: string, appId: string) {
  try {
    await promisify(execFile)("/usr/bin/xcrun", ["simctl", "appinfo", udid, appId], {
      timeout: 5000,
    })
    return true
  } catch (error) {
    if (
      (error as { code?: number }).code === 3 &&
      /No application record/.test(String((error as { stderr?: string }).stderr))
    )
      return false
    throw error
  }
}

function code(error: unknown) {
  return error instanceof RemoteError ? error.detail.data?.code : undefined
}

/** Constructed by the trusted catalog. No package enumeration or arbitrary command path. */
export function agentApplications(
  session: DeviceSession,
  targetId: string,
  policy: ReadonlyMap<string, readonly string[]>,
  readOnly: boolean,
) {
  if (!(session instanceof RuntimeSession)) throw new Error("Unsupported session")
  const android =
    session instanceof AndroidSession
      ? new AndroidApplications(session.client, session.binding)
      : undefined
  const udid = targetId.slice(4)
  if (!android && (!targetId.startsWith("ios:") || !simulatorId.test(udid)))
    throw new Error("Unsupported platform")
  const ops = [
    "list",
    "current",
    "status",
    "wait",
    ...(!readOnly
      ? [
          "launch",
          "stop",
          "restart",
          ...(android && [...policy.values()].some((links) => links.length) ? ["open"] : []),
        ]
      : []),
  ]
  function allowed(appId: string) {
    if (!policy.has(appId)) throw new Error("App not granted")
  }
  async function info(appId: string) {
    allowed(appId)
    if (!android) return { appId, installed: await installed(udid, appId) }
    try {
      const { enabled, launcher, versionName, label } = await android.info(appId)
      return { appId, installed: true, enabled, launchable: !!launcher, versionName, label }
    } catch (error) {
      if (code(error) === "APP_NOT_INSTALLED") return { appId, installed: false }
      throw error
    }
  }
  const iosState = async (appId: string) => {
    const result = await session.client.request("ios.app", {
      ...session.binding,
      op: "status",
      appId,
    })
    if (!("state" in result)) throw new Error("Invalid state")
    return result.state
  }
  return {
    ops,
    async list() {
      const apps = []
      for (const [appId, urls] of policy) {
        const app = await info(appId)
        apps.push(!readOnly && urls.length ? { ...app, urls } : app)
      }
      return { apps }
    },
    async current() {
      if (android) {
        const { package: appId, activity, windowPackage, windowActivity } = await android.current()
        return {
          ...(policy.has(appId) ? { appId, activity } : { outsideGrant: true }),
          ...(windowPackage && policy.has(windowPackage)
            ? { window: { appId: windowPackage, activity: windowActivity } }
            : {}),
        }
      }
      const current = await session.client.request("ios.app", { ...session.binding, op: "current" })
      if (!("appId" in current)) throw new Error("Invalid current")
      return policy.has(current.appId) ? { appId: current.appId } : { outsideGrant: true }
    },
    async status(appId: string) {
      const app = await info(appId)
      if (!app.installed) return app
      if (!android) return { ...app, state: await iosState(appId) }
      const foreground = (await android.current()).package === appId
      const running = (await android.processes(appId)).processes.length > 0
      return { ...app, state: foreground ? "foreground" : running ? "background" : "stopped" }
    },
    async wait(appId: string, state: AppState, timeoutMs: number) {
      allowed(appId)
      if (android && state !== "background") {
        try {
          await android.wait(appId, state, { timeoutMs })
          return { appId, state, matched: true }
        } catch (error) {
          if (code(error) !== "WAIT_TIMEOUT") throw error
        }
      } else if ((await info(appId)).installed) {
        const deadline = performance.now() + timeoutMs
        for (;;) {
          const actual = android
            ? (await android.current()).package !== appId &&
              (await android.processes(appId)).processes.length > 0
              ? "background"
              : "unknown"
            : await iosState(appId)
          if (
            state === actual ||
            (state === "running" && (actual === "background" || actual === "foreground"))
          )
            return { appId, state, matched: true }
          const left = deadline - performance.now()
          if (left <= 0) break
          await sleep(Math.min(200, left))
        }
      }
      return { appId, state, matched: false, code: "WAIT_TIMEOUT" }
    },
    async write(op: AppWrite, appId: string, actionId: string, url?: string): Promise<Receipt> {
      allowed(appId)
      const controlEpoch = session.controlEpoch
      if (readOnly || controlEpoch === undefined || !ops.includes(op))
        throw new Error("Control required")
      try {
        if (android) {
          const writer = new AndroidApplications(session.client, session.binding, controlEpoch)
          if (op === "open") {
            if (!url || !policy.get(appId)?.includes(url)) throw new Error("Link not granted")
            await writer.open(url, appId)
          } else if (op === "launch" || op === "stop" || op === "restart") await writer[op](appId)
          else throw new Error("Invalid op")
        } else {
          if (op === "open") throw new Error("Unsupported link")
          const result = await session.client.request("ios.app", {
            ...session.binding,
            controlEpoch,
            op,
            appId,
          })
          if (!("dispatched" in result)) throw new Error("Dispatch unavailable")
        }
        return { actionId, status: "dispatched" }
      } catch (error) {
        const reason = code(error)
        if (
          reason &&
          [
            "NO_LAUNCHER",
            "APP_NOT_INSTALLED",
            "PROTECTED_PACKAGE",
            "PERMISSION_DENIED",
            "CONTROL_BUSY",
          ].includes(reason)
        )
          return { actionId, status: "rejected", code: reason }
        return { actionId, status: "unknown", code: "CHECK_APP_STATE" }
      }
    },
  }
}
