import type { Binding } from "@reinkit/protocol"
import type { AppChange } from "./application.js"
import type { RuntimeClient } from "./transport.js"

export type ProcessSample = {
  pid: number
  uid: number
  name: string
  state: string
  rssKiB?: number
  vsizeKiB?: number
  cpuPercent?: number
  elapsedSeconds?: number
}
export type MemorySample = Partial<
  Record<"pssKiB" | "javaHeapKiB" | "nativeHeapKiB" | "graphicsKiB", number>
>
export type FrameSample = Partial<
  Record<"total" | "janky" | "missedVsync" | "p50Ms" | "p90Ms" | "p95Ms" | "p99Ms", number>
>
export type LogLevel = "V" | "D" | "I" | "W" | "E" | "F"
export type AndroidLog = {
  atMs: number
  pid: number
  tid: number
  level: LogLevel
  tag: string
  message?: string
}
export type AndroidLogFilter = { pid?: number; minLevel?: LogLevel } & (
  | { tag?: string; includeMessage?: false }
  | { tag: string; includeMessage: true }
)
export type DiagnosticEvent =
  | {
      kind: "sample"
      package: string
      atMs: number
      process: ProcessSample
      entries: AndroidLog[]
      truncated: boolean
    }
  | { kind: "ended"; package: string; reason: string }

export class AndroidDiagnostics {
  constructor(
    private readonly client: Pick<RuntimeClient, "request">,
    private readonly binding: Binding,
    private readonly controlEpoch?: number,
  ) {}
  private async invoke<T>(
    method: string,
    params: Record<string, unknown>,
    control = false,
  ): Promise<T> {
    if (control && this.controlEpoch === undefined) throw new Error("CONTROL_REQUIRED")
    return (await this.client.request("android.invoke", {
      ...this.binding,
      operation: `diagnostics.${method}`,
      params,
      ...(control ? { controlEpoch: this.controlEpoch } : {}),
    })) as T
  }
  process(pkg: string, pid?: number) {
    return this.invoke<{ processes: ProcessSample[]; pid?: number; memory?: MemorySample }>(
      "process",
      { package: pkg, pid },
    )
  }
  frames(pkg: string, pid?: number) {
    return this.invoke<{ pid: number; frames: FrameSample }>("frames", { package: pkg, pid })
  }
  failures(pkg: string) {
    return this.invoke<{ failures: AppChange[] }>("failures", { package: pkg })
  }
  health(pkg: string) {
    return this.invoke<{
      package: string
      running: boolean
      processes: ProcessSample[]
      failures: AppChange[]
    }>("health", { package: pkg })
  }
  logs(pkg: string, filter: AndroidLogFilter & { limit?: number } = {}) {
    return this.invoke<{ pid: number; entries: AndroidLog[] }>(
      "logs",
      { ...filter, package: pkg },
      filter.includeMessage,
    )
  }
  monitor(
    pkg: string,
    options: AndroidLogFilter & {
      intervalMs?: number
      durationMs?: number
      includeLogs?: boolean
    } = {},
  ) {
    return this.invoke<{ active: true; pid: number; durationMs: number }>(
      "monitor",
      {
        ...options,
        package: pkg,
        enabled: true,
        includeLogs: options.includeLogs ?? options.includeMessage ?? false,
      },
      true,
    )
  }
  stop() {
    return this.invoke<{ active: false }>("monitor", { enabled: false }, true)
  }
}
