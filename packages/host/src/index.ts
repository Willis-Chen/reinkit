import type {
  Description,
  Intent,
  MediaRequest,
  Observation,
  Receipt,
  SessionEvent,
  SessionOptions,
} from "@reinkit/protocol"

export type Subscription = import("./track.js").MediaSubscription

export interface AgentTools {
  describe(): Promise<Description>
  observe(input: { surfaceId: string; include?: ("nodes" | "image")[] }): Promise<Observation>
  act(input: Intent): Promise<Receipt>
  wait(input: { actionId: string; timeoutMs: number }, signal?: AbortSignal): Promise<Receipt>
  cancel(input: { actionId: string }): Promise<Receipt>
}
export interface DeviceSession extends AgentTools {
  observe(input: {
    surfaceId: string
    /** Check input.text.constraints.editorObservation for editor, imeObservation for ime (with nodes). */
    include?: ("nodes" | "image" | "editor" | "ime")[]
    /** Android nodes only. With ui.observe.constraints.nativeCompact, false requests extra views for this read. */
    compact?: boolean
    maxImageBytes?: number
    /** With input.touch.constraints.streamObservation, bind a coordinate gesture to this video. */
    streamId?: string
  }): Promise<Observation>
  /** Optional process-local identity for the focused editor. Never part of an observation. */
  editorIdentity?(observationId: string, ref: string): string | undefined
  /** Send once and use the subscribed receipt event when supported. */
  actAndWait?(input: Intent, timeoutMs: number): Promise<Receipt>
  /** Local control channel state, without a health check or reconnect. */
  readonly connected?: boolean
  acquireControl(): Promise<{ controlEpoch: number }>
  releaseControl(): Promise<void>
  events(signal?: AbortSignal): AsyncIterable<SessionEvent>
  openMedia(input: MediaRequest): Promise<Subscription>
  readBlob(blobId: string): Promise<Uint8Array>
  close(): Promise<void>
}
export interface Device {
  openSession(options: SessionOptions): Promise<DeviceSession>
}
export type Target = {
  targetId: string
  platform: string
  environment: "mobile" | "browser" | "desktop"
  state: "ready" | "offline" | "unauthorized" | "needsBootstrap"
}
export interface TargetManager {
  list(): Promise<Target[]>
  watch(signal?: AbortSignal): AsyncIterable<Target>
  ensureReady(targetId: string): Promise<Device>
}

export function missingCapabilities(
  capabilities: Description["capabilities"],
  required: readonly string[],
): string[] {
  return required.filter((name) => capabilities[name]?.state !== "ready")
}

export {
  actionSequence as parseActionSequence,
  keyboardKeys as editorKeyNames,
} from "@reinkit/protocol"
export { AdbDiscovery, type AdbSnapshot } from "./adb/discovery.js"
export { startLocalAdbServer } from "./adb/local.js"
export type { AppGrant, AppState, AppWrite } from "./agent-apps.js"
export {
  type AgentAccess,
  type AgentTarget,
  agentCatalog,
  bindAgentTargets,
  isHdcSource,
  mobileDevice,
} from "./agent-targets.js"
export { type AdbDevice, AdbTransport, type EmulatorMicrophone } from "./android-adb.js"
export { installAndroidCompanion, startAndroidShell, stopAndroidShell } from "./android-runtime.js"
export * from "./application.js"
export { audioOffsetUs, mixAudio, recordAudio } from "./audio.js"
export { installWebDependencies, webDependencies } from "./browser/install.js"
export {
  type BrowserCommand,
  type BrowserFrame,
  BrowserInput,
  sharedBrowsers,
  watchBrowser,
} from "./browser/monitor.js"
export { BrowserDevice, BrowserProvider, type BrowserSource } from "./browser/provider.js"
export type { BrowserSession } from "./browser/session.js"
export * from "./cloud.js"
export * from "./device.js"
export * from "./diagnostics.js"
export * from "./files.js"
export {
  defaultHarmonyDriverVersion,
  harmonyDriverStatus,
  harmonyDrivers,
  importHarmonyDriver,
  installHarmonyDriver,
  prepareHarmonyDriver,
} from "./harmony/drivers.js"
export type { Capture as HarmonyCapture, HarmonyStream } from "./harmony/media.js"
export type { HarmonyOptions } from "./harmony/provider.js"
export { HarmonyDevice, HarmonyProvider } from "./harmony/provider.js"
export type { HarmonyInfo } from "./harmony/uitest.js"
export { type HdcDevice, HdcDiscovery, type HdcSnapshot, HdcTransport } from "./hdc/transport.js"
export * from "./input.js"
export { installApk, installHap, installIOSApp } from "./install.js"
export { IOSDevice, type IOSDeviceInfo } from "./ios.js"
export { startReverseTether } from "./network.js"
export * from "./plugins.js"
export { AndroidDevice, AndroidSession, RuntimeSession } from "./session.js"
export { captureView, SnapshotError } from "./snapshot.js"
export type { ConnectionOptions } from "./socket.js"
export { reinkitDirectory } from "./storage.js"
export { TargetError } from "./target-error.js"
export type { MediaSubscription } from "./track.js"
export { RemoteError, RuntimeClient } from "./transport.js"
export * from "./ui.js"
export { decodeVideoFrame, hasVideoDecoder, recordVideo } from "./video.js"
