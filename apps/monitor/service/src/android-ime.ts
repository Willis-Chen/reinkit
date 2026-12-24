import { AndroidDeviceSettings } from "@reinkit/host"
import { Notice, type OpenSession } from "./audio.js"

// Keep the management grant off the long-lived preview. A manual change wins.
export class AndroidIme {
  private switched = false

  constructor(
    private readonly open: OpenSession,
    private readonly serial: string,
    private readonly runtimeId: string,
    private readonly switching: () => Promise<void>,
  ) {}

  async select(current: () => boolean) {
    if (this.switched) throw new Notice("设备已更换输入法，请手动切回 ReinKit 输入法。")
    const permissions: Parameters<OpenSession>[1]["permissions"] = ["ime.manage", "control"]
    const admin = await this.open(this.serial, { permissions, required: permissions })
    try {
      if (admin.binding.runtimeId !== this.runtimeId) throw new Notice("设备已重启，请重新连接。")
      await admin.acquireControl()
      try {
        const settings = new AndroidDeviceSettings(admin.client, admin.binding, admin.controlEpoch)
        this.switched = await settings.selectReinKitIme(current, this.switching)
      } catch (error) {
        if (error instanceof Error && error.message === "IME_NOT_INSTALLED")
          throw new Notice("设备缺少 ReinKit 输入法，请先安装 Companion。")
        throw new Notice("无法确认输入法切换，请检查设备输入法设置。")
      } finally {
        await admin.releaseControl()
      }
    } finally {
      await admin.close()
    }
  }
}
