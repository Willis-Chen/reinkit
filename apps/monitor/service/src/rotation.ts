import { setTimeout as sleep } from "node:timers/promises"
import { AndroidDeviceSettings, type AndroidDisplay } from "@reinkit/host"
import { Notice, type OpenSession } from "./audio.js"

const angles = ["0", "90", "180", "270"] as const
export type Rotation = (typeof angles)[number] | "next" | "auto"

// Only an explicit operator action gets a short-lived management session.
export async function rotateDevice(
  open: OpenSession,
  serial: string,
  runtimeId: string,
  geometry: number,
  request: Rotation,
) {
  const permissions: Parameters<OpenSession>[1]["permissions"] = [
    "device.read",
    "device.manage",
    "control",
  ]
  const session = await open(serial, { permissions, required: permissions })
  try {
    if (session.binding.runtimeId !== runtimeId) throw new Notice("设备已重启，请先重新连接。")
    await session.acquireControl()
    const settings = new AndroidDeviceSettings(
      session.client,
      session.binding,
      session.controlEpoch,
    )
    let target: AndroidDisplay["rotation"] | "auto"
    try {
      const main = (await session.describe()).surfaces.find((s) => s.surfaceId === "main")
      if (main?.geometryVersion !== geometry) throw new Notice("画面方向已变化，请确认当前画面。")
      if (request === "next") {
        const display = (await settings.rotation()).displays.find((d) => d.id === "main")
        if (!display) throw new Notice("无法读取主屏方向。")
        target = ((display.rotation + 1) % 4) as AndroidDisplay["rotation"]
      } else if (request === "auto") {
        target = "auto"
      } else {
        const index = angles.indexOf(request)
        if (index < 0) throw new Notice("无效的屏幕方向。")
        target = index as AndroidDisplay["rotation"]
      }
      await settings.setRotation(target)
    } finally {
      await session.releaseControl()
    }
    // Display metrics can lag the setting. Poll only the readback, never replay a write.
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(100)
      const state = await settings.rotation()
      if (
        target === "auto"
          ? state.auto
          : !state.auto && state.displays.some((d) => d.id === "main" && d.rotation === target)
      )
        return
    }
    throw new Notice(
      target === "auto"
        ? "未能确认自动旋转已开启。"
        : "屏幕未转到指定方向，当前应用或系统可能锁定了方向。",
    )
  } finally {
    await session.close()
  }
}
