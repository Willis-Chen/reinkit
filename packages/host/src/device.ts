import type { Binding } from "@reinkit/protocol"
import type { RuntimeClient } from "./transport.js"

export type AndroidHardware = {
  manufacturer: string
  brand: string
  model: string
  product: string
  device: string
  board: string
  hardware: string
  build: string
  sdk: number
  release: string
  patch: string
  abis: string[]
  abis32?: string[]
  abis64?: string[]
  cores: number
  emulatorHint: boolean
  features: string[]
  rom?: string
}
export type AndroidDisplay = {
  id: string
  name: string
  width: number
  height: number
  appWidth: number
  appHeight: number
  rotation: 0 | 1 | 2 | 3
  densityDpi: number
  refreshHz: number
  state: number
}
export type AndroidSensor = {
  type: number
  name: string
  vendor: string
  kind: string
  resolution?: number
  wakeUp: boolean
}
export type AndroidPower = {
  interactive: boolean
  powerSave: boolean
  locked: boolean
  secure: boolean
  idle: boolean
  thermal?: number
}
type Capacity = { available: number; total: number }
export type AndroidResources = {
  memory: Capacity & { low: boolean }
  battery: {
    percent?: number
    charging: boolean
    temperature?: number
    voltage?: number
    status?: number
    health?: number
  }
  data?: Capacity
  external?: Capacity
  cpu?: { totalTicks: number; idleTicks: number }
  cpuUnavailable?: boolean
}
export type AndroidRotation = {
  auto: boolean
  userRotation?: AndroidDisplay["rotation"]
  displays: AndroidDisplay[]
}
export type AndroidClock = {
  epochMs: number
  elapsedMs: number
  uptimeMs: number
  timeZone: string
  locales: string
}
export type AndroidImeList = {
  installed: string[]
  enabled: string[]
  selected?: string
  visible?: boolean
}
export type AndroidStateSections = {
  displays: AndroidDisplay[]
  power: AndroidPower
  clock: AndroidClock
  resources: AndroidResources
  sim: { state?: number }
  ime: AndroidImeList
  network: {
    connected: boolean
    validated: boolean
    wifi: boolean
    cellular: boolean
    vpn: boolean
    airplane: boolean
    wifiEnabled?: boolean
    metered: boolean
    ethernet: boolean
    internet: boolean
    ssid?: string
    interface?: string
    addresses?: string[]
    dns?: string[]
    proxy?: string
    proxyHost?: string
    proxyPort?: number
  }
}
export type AndroidState = Partial<AndroidStateSections> & {
  startedAtMs: number
  finishedAtMs: number
  errors?: Partial<Record<keyof AndroidStateSections, string>>
}
export type AndroidWindows = {
  multiWindowTasks: number[]
  tasks?: { id: number; mode: string }[]
  windows?: {
    windowId: number
    type: number
    layer: number
    active: boolean
    focused: boolean
    ime: boolean
    bounds: [number, number, number, number]
  }[]
  truncated?: boolean
  windowsUnavailable?: string
}
export type AndroidAudioStream = "call" | "system" | "ring" | "music" | "alarm" | "notification"
export type AndroidVolume = {
  stream: AndroidAudioStream
  value: number
  minimum: number
  maximum: number
}
export type AndroidSettingsPanel =
  | "SETTINGS"
  | "ACCESSIBILITY_SETTINGS"
  | "INPUT_METHOD_SETTINGS"
  | "DISPLAY_SETTINGS"
  | "SOUND_SETTINGS"
  | "WIFI_SETTINGS"
  | "LOCATION_SOURCE_SETTINGS"
  | "DATE_SETTINGS"
  | "LOCALE_SETTINGS"
  | "NOTIFICATION_SETTINGS"
  | "APPLICATION_SETTINGS"
  | "BLUETOOTH_SETTINGS"
type FlagSetting =
  | "system.accelerometer_rotation"
  | "system.screen_brightness_mode"
  | "global.auto_time"
  | "global.auto_time_zone"
  | "secure.lock_to_app_enabled"
  | "secure.odi_captions_enabled"
  | "system.sound_effects_enabled"
  | "system.haptic_feedback_enabled"
  | "system.show_touches"
  | "system.pointer_location"
  | "system.single_hand_screen_zoom"
  | "secure.float_task_state"
type NumericSetting =
  | "system.screen_brightness"
  | "system.screen_off_timeout"
  | "system.user_rotation"
  | "secure.display_color_mode"
  | "global.stay_on_while_plugged_in"
  | "system.font_scale"
  | "global.window_animation_scale"
  | "global.transition_animation_scale"
  | "global.animator_duration_scale"
export type AndroidSetting = FlagSetting | NumericSetting | "system.time_12_24"
type SettingValue<K extends AndroidSetting> = K extends FlagSetting
  ? "0" | "1"
  : K extends "system.time_12_24"
    ? "12" | "24"
    : `${number}`
type Setting<K extends AndroidSetting> = { key: K; value?: string }
type Dispatch = { dispatched: true }

/** Administrative operations. Epoch is a snapshot and is never refreshed or replayed. */
export class AndroidDeviceSettings {
  constructor(
    private readonly client: Pick<RuntimeClient, "request">,
    private readonly binding: Binding,
    private readonly controlEpoch?: number,
  ) {}
  private async invoke<T>(
    operation: string,
    params: Record<string, unknown> = {},
    write = false,
  ): Promise<T> {
    if (write && this.controlEpoch === undefined) throw new Error("CONTROL_REQUIRED")
    const result = await this.client.request("android.invoke", {
      runtimeId: this.binding.runtimeId,
      sessionId: this.binding.sessionId,
      operation,
      params,
      ...(write ? { controlEpoch: this.controlEpoch } : {}),
    })
    return result as T
  }
  private async dispatch(operation: string, params: Record<string, unknown>) {
    const result = await this.invoke<Dispatch>(operation, params, true)
    if (result.dispatched !== true) throw new Error("DISPATCH_NOT_CONFIRMED")
    return result
  }
  info() {
    return this.invoke<AndroidHardware>("device.info")
  }
  state(include?: readonly (keyof AndroidStateSections)[]) {
    return this.invoke<AndroidState>("device.state", include ? { include: [...include] } : {})
  }
  sensors() {
    return this.invoke<{ backendUid: number; sensors: AndroidSensor[] }>("device.sensors")
  }
  sim() {
    return this.invoke<{ state?: number }>("device.sim")
  }
  power() {
    return this.invoke<AndroidPower>("device.power")
  }
  displays() {
    return this.invoke<{ displays: AndroidDisplay[] }>("device.displays")
  }
  resources() {
    return this.invoke<AndroidResources>("device.resources")
  }
  clock() {
    return this.invoke<AndroidClock>("device.clock")
  }
  rotation() {
    return this.invoke<AndroidRotation>("device.rotation")
  }
  windows() {
    return this.invoke<AndroidWindows>("device.windows")
  }
  volume(stream: AndroidAudioStream = "music") {
    return this.invoke<AndroidVolume>("device.volume", { stream })
  }
  getSetting<K extends AndroidSetting>(key: K) {
    return this.invoke<Setting<K>>("device.setting.get", { key })
  }
  setSetting<K extends AndroidSetting>(key: K, value: SettingValue<K>) {
    return this.invoke<Setting<K>>("device.setting.set", { key, value }, true)
  }
  deleteSetting<K extends AndroidSetting>(key: K) {
    return this.invoke<Setting<K>>("device.setting.delete", { key }, true)
  }
  setVolume(stream: AndroidAudioStream, value: number) {
    return this.invoke<AndroidVolume>("device.volume.set", { stream, value }, true)
  }
  setRotation(rotation: AndroidDisplay["rotation"] | "auto") {
    return this.invoke<AndroidRotation>(
      "device.rotation.set",
      rotation === "auto" ? { auto: true } : { auto: false, rotation },
      true,
    )
  }
  setDensity(dpi: number | "reset") {
    return this.dispatch("device.density", dpi === "reset" ? { reset: true } : { dpi })
  }
  setSize(size: { width: number; height: number } | "reset") {
    return this.dispatch(
      "device.size",
      size === "reset" ? { reset: true } : { width: size.width, height: size.height },
    )
  }
  statusBar(panel: "notifications" | "quickSettings" | "closed") {
    return this.dispatch("device.statusBar", { panel })
  }
  unlock() {
    return this.invoke<AndroidPower>("device.unlock", {}, true)
  }
  setLocale(locale: string) {
    return this.dispatch("device.locale", { locales: locale })
  }
  setTimeZone(timeZone: string) {
    return this.dispatch("device.timeZone", { timeZone })
  }
  async setTime(epochMs: number) {
    if (!Number.isSafeInteger(epochMs) || epochMs < 946684800000 || epochMs > 4102444800000)
      throw new RangeError("Invalid epochMs")
    return this.dispatch("device.time", { epochMs: String(epochMs) })
  }
  openSettings(screen: AndroidSettingsPanel) {
    return this.dispatch("device.settings.open", { screen })
  }
  fullscreen(taskId: number) {
    return this.dispatch("device.window.fullscreen", { taskId })
  }
  async reboot(options: { confirm: true }) {
    if (options?.confirm !== true) throw new Error("CONFIRM_REQUIRED")
    return this.dispatch("device.reboot", { confirm: true })
  }
  /** Persistent setup for a dedicated test device. Requires ime.manage and control. */
  async selectReinKitIme(current: () => boolean = () => true, beforeSwitch?: () => Promise<void>) {
    const id = "dev.reinkit.companion/.ui.ReinKitIme"
    const before = await this.listIme()
    if (!current() || before.selected === id) return false
    if (!before.installed.includes(id)) throw new Error("IME_NOT_INSTALLED")
    await beforeSwitch?.()
    if (!current()) return false
    if (!before.enabled.includes(id)) {
      const result = await this.enableIme(id)
      if (!result.enabled.includes(id) || result.selected !== before.selected)
        throw new Error("IME_CHANGED")
    }
    if (!current()) return false
    const result = await this.setIme(id)
    if (result.selected !== id) throw new Error("IME_NOT_SELECTED")
    return true
  }
  listIme() {
    return this.invoke<AndroidImeList>("ime.list")
  }
  enableIme(id: string) {
    return this.invoke<AndroidImeList>("ime.enable", { id }, true)
  }
  setIme(id: string) {
    return this.invoke<AndroidImeList>("ime.set", { id }, true)
  }
  disableIme(id: string) {
    return this.invoke<AndroidImeList>("ime.disable", { id }, true)
  }
}
