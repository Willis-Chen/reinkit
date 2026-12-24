import type { Binding } from "@reinkit/protocol"
import type { RuntimeClient } from "./transport.js"

export type AppSummary = {
  package: string
  versionName?: string
  versionCode: number
  uid: number
  system: boolean
  enabled: boolean
}
export type InstalledApp = AppSummary & {
  label: string
  launcher?: string
  targetSdk: number
  minSdk?: number
  processName?: string
  apkPath?: string
  splitApkPaths?: string[]
  debuggable: boolean
  installedAt: number
  updatedAt: number
}
export type AppChange = {
  kind: "foreground" | "background" | "anr" | "crash" | "exit"
  package: string
  pid?: number
  activity?: string
  atMs: number
}

type Ok = { ok: true }
type ShareSource = { text: string } | { uri: string; mimeType: string }
type WaitState = "foreground" | "background" | "running" | "stopped"

/** Administrative operations only. A revoked epoch is never refreshed or retried automatically. */
export class AndroidApplications {
  constructor(
    private readonly client: Pick<RuntimeClient, "request">,
    private readonly binding: Binding,
    private readonly controlEpoch?: number,
  ) {}
  private async invoke<T>(
    method: string,
    params: Record<string, unknown>,
    write = false,
  ): Promise<T> {
    if (write && this.controlEpoch === undefined) throw new Error("CONTROL_REQUIRED")
    const result = await this.client.request("android.invoke", {
      ...this.binding,
      operation: `app.${method}`,
      params,
      ...(write ? { controlEpoch: this.controlEpoch } : {}),
    })
    return result as T
  }
  current() {
    return this.invoke<{
      package: string
      activity: string
      windowPackage?: string
      windowActivity?: string
    }>("current", {})
  }
  list(params: { filter?: "all" | "system" | "thirdParty"; limit?: number; offset?: number } = {}) {
    return this.invoke<{ total: number; apps: AppSummary[] }>("list", params)
  }
  info(pkg: string) {
    return this.invoke<InstalledApp>("info", { package: pkg })
  }
  launch(pkg: string) {
    return this.invoke<Ok>("launch", { package: pkg }, true)
  }
  stop(pkg: string) {
    return this.invoke<Ok>("stop", { package: pkg }, true)
  }
  restart(pkg: string) {
    return this.invoke<Ok>("restart", { package: pkg }, true)
  }
  start(pkg: string, activity: string, extras: Record<string, string> = {}) {
    return this.invoke<Ok>("start", { package: pkg, activity, extras }, true)
  }
  open(url: string, pkg?: string) {
    return this.invoke<Ok>("open", pkg ? { package: pkg, url } : { url }, true)
  }
  install(pkg: string, path: string, options: { replace?: boolean; testOnly?: boolean } = {}) {
    return this.invoke<InstalledApp>("install", { ...options, package: pkg, path }, true)
  }
  uninstall(pkg: string) {
    return this.invoke<Ok>("uninstall", { package: pkg }, true)
  }
  clear(pkg: string) {
    return this.invoke<Ok>("clear", { package: pkg }, true)
  }
  permissions(pkg: string) {
    return this.invoke<{ permissions: { name: string; granted: boolean }[] }>("permissions", {
      package: pkg,
    })
  }
  grant(pkg: string, permission: string) {
    return this.invoke<Ok & { granted: boolean }>("grant", { package: pkg, permission }, true)
  }
  revoke(pkg: string, permission: string) {
    return this.invoke<Ok & { granted: boolean }>("revoke", { package: pkg, permission }, true)
  }
  processes(pkg: string) {
    return this.invoke<{
      processes: { pid: number; uid: number; state: string; name: string }[]
      services: string[]
    }>("processes", { package: pkg })
  }
  monitor(enabled: boolean, pkg?: string) {
    return this.invoke<Ok & { active: boolean }>(
      "monitor",
      pkg ? { enabled, package: pkg } : { enabled },
      true,
    )
  }
  failures(pkg?: string) {
    return this.invoke<{ failures: AppChange[] }>("failures", pkg ? { package: pkg } : {})
  }
  wait(pkg: string, state: WaitState, params: { activity?: string; timeoutMs?: number } = {}) {
    return this.invoke<Ok & { state: WaitState }>("wait", { ...params, package: pkg, state })
  }
  share(pkg: string, source: ShareSource) {
    return this.invoke<Ok>("share", { ...source, package: pkg }, true)
  }
}
