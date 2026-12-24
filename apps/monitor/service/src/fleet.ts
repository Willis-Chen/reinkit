import type { AdbSnapshot, HdcSnapshot, IOSDeviceInfo } from "@reinkit/host"
import type { Command, Preview } from "./preview.js"

// A failed iOS scan is distinct from an empty list. The native client keeps
// the last known devices on that platform while ADB updates independently.
export function deviceList(
  sources: readonly string[],
  snapshots: ReadonlyMap<string, AdbSnapshot | HdcSnapshot>,
  ios: IOSDeviceInfo[] | null | undefined,
) {
  const current = sources.flatMap((source) => snapshots.get(source) ?? [])
  const stopped = current.find((s) => "localAdbStopped" in s && s.localAdbStopped)
  const failed = current.filter((s) => s.failed).map((s) => s.source)
  const unavailable = failed.filter((source) => source !== stopped?.source)
  const connected = current.flatMap(({ source, devices }) => devices.map((d) => ({ ...d, source })))
  return {
    devices: [...connected, ...(ios ?? [])],
    pending: current.length < sources.length || ios === undefined,
    failed,
    ...(stopped ? { localAdbStopped: true } : {}),
    unavailable: ios === null ? ["ios"] : [],
    message: unavailable.length
      ? `无法连接设备源 ${unavailable.join("、")}`
      : stopped
        ? "本机 ADB 未启动，可在「添加设备 → Android」中启动。"
        : ios === null && !connected.length
          ? "无法读取 iOS 设备，请检查 Xcode 和模拟器。"
          : undefined,
  }
}

// Each transport owns a FIFO. A stop and an immediate re-open of the same serial
// must share that FIFO, even when another transport is waiting for its first frame.
export class Fleet {
  private readonly devices = new Map<string, { preview: Preview; id: number }>()

  constructor(private readonly create: () => Preview) {}

  async dispatch(command: Command & { serial: string }) {
    const { serial, id } = command
    let entry = this.devices.get(serial)
    if (command.type === "select") {
      if (entry && id <= entry.id) return
      entry ??= { preview: this.create(), id }
      entry.id = id
      this.devices.set(serial, entry)
    }
    if (!entry || entry.id !== id) return
    await entry.preview.dispatch(command)
    if (command.type === "stop" && entry.id === id && this.devices.get(serial) === entry)
      this.devices.delete(serial)
  }

  async close() {
    const all = [...this.devices.values()]
    this.devices.clear()
    await Promise.all(all.map(({ preview }) => preview.close()))
  }
}
