# 08　Android 设备状态、设置与输入法

[总览](README.md) · [Host 管理接口](../packages/host/src/device.ts) · [Runtime 实现](../android/shell/src/main/kotlin/dev/reinkit/shell/system/DeviceOps.kt) · [设置白名单](../android/core/src/main/kotlin/dev/reinkit/core/SystemPolicy.kt)

`AndroidDeviceSettings` 面向受信任的 Host 管理代码。方法通过已有控制连接发送 `android.invoke`，不开放任意 shell 命令。读取设备信息需要 `device.read`，修改设备需要 `device.manage`。输入法管理方法均需 `ime.manage`。所有写操作另外要求 `control` 和有效的 `controlEpoch`。

```ts
import { AndroidDeviceSettings } from "@reinkit/host"

const device = new AndroidDeviceSettings(client, { runtimeId, sessionId }, controlEpoch)
const { sdk, brand, rom } = await device.info()
const { displays, power, errors } = await device.state(["displays", "power"])
const { installed, enabled, selected } = await device.listIme()
const before = await device.getSetting("system.show_touches")
try {
  await device.setSetting("system.show_touches", "1")
} finally {
  if (before.value === undefined) await device.deleteSetting("system.show_touches")
  else if (before.value === "0" || before.value === "1") {
    await device.setSetting("system.show_touches", before.value)
  }
}
```

只读实例可以省略构造函数第三个参数。控制权变更、重连或会话恢复后，用新绑定和当前控制权重新构造实例。SDK 不自动重试写入。收到 `device.changed` 事件或 `{dispatched:true}` 后，如需判断最终状态应重新读取。设备切换、UI 更新和进程重启都可能晚于命令回执。

## 1. 查询

首次连接读 `device.info` 获取硬件及系统特征。后续用 `device.state` 查询运行状态。原有单项查询继续可用。

```json
{ "operation": "device.state", "params": { "include": ["power", "sim"] } }
```

省略 `include` 时读取 `displays`、`power`、`clock`、`resources`。也可以明确选择 `sim`、`ime`、`network`。数组必须非空、无重复且只包含已知分组。所有请求都要求 `device.read`，选择 `ime` 和 `network` 分别额外要求 `ime.manage` 和 `network`。Runtime 在采集前检查整组权限。

每个分组沿用单项查询的字段，`displays` 直接返回显示屏数组。`ime` 和 `network` 对应 `ime.list` 和 `network.status`。分组依次采样，`startedAtMs` 和 `finishedAtMs` 使用设备开机后的单调时钟。部分数据源不可用时保留成功分组，并在 `errors` 中按分组返回原因。例如 Companion 暂不可用时可能得到以下结果。

```json
{
  "startedAtMs": 1200,
  "power": { "interactive": true, "locked": false, "powerSave": false, "secure": false, "idle": false },
  "errors": { "sim": "COMPANION_UNAVAILABLE" },
  "finishedAtMs": 1204
}
```

| Host 方法 | 对应操作 | 数据与边界 |
|---|---|---|
| `info()` | `device.info` | 硬件、系统、ABI 及 32/64 位分组、SDK、声明特性、可选 ROM 版本。emulatorHint 只是提示 |
| `sensors()`、`sim()` | `device.sensors`、`device.sim` | Companion 返回最多 512 个传感器和 SIM 状态。无 SIM 标识符或电话号码 |
| `power()` | `device.power` | 屏幕交互、省电、空闲、锁屏和安全锁状态。热状态取决于系统版本和权限 |
| `displays()`、`rotation()` | `device.displays`、`device.rotation` | 主副屏几何、应用可用尺寸、DPI、刷新率和方向。过滤 Runtime 镜像。动作仍须使用当前观察的几何版本 |
| `resources()` | `device.resources` | 内存、存储、电池信息。允许读取 /proc/stat 时提供 CPU 累计计数，受限时报告 cpuUnavailable。电池温度为十分之一摄氏度，电压为 mV |
| `clock()` | `device.clock` | epochMs、uptimeMs、elapsedMs、时区与语言。墙钟调整不应用来计算媒体时间 |
| `windows()` | `device.windows` | 保留 multiWindowTasks，tasks 提供任务 ID 和模式，排除隐藏、空任务与未定义容器。受系统输出格式影响。另有 ui.observe 权限时返回主屏无障碍窗口 windows，含焦点、活动状态、层级、IME 标记、像素边界和集合裁剪标记 truncated。无法读取时见 windowsUnavailable。窗口 ID 与任务 ID 相互独立 |
| `volume(stream)` | `device.volume` | 读取实际值及可用上下界，默认 music。还支持 call、system、ring、alarm、notification |
| `listIme()` | `ime.list` | 已安装、已启用、默认输入法和可选软键盘可见状态 |

部分读取依赖 Companion 或厂商服务。Companion 不可用、系统拒绝权限或字段缺失时，不把缺失值推断为零、关闭或健康。

## 2. 受控变更

| Host 方法 | 对应操作 | 限制 |
|---|---|---|
| `setRotation(0..3 或 "auto")` | `device.rotation.set` | 0、1、2、3 表示自然方向的 0°、90°、180°、270°。系统或应用仍可能固定方向。实际变化通过 [surface.changed](07-media.md) 观察 |
| `setDensity(dpi)`、`setSize({width,height})` | `device.density`、`device.size` | DPI 100–1000，宽高 320–8192 像素。两者各自接受 `"reset"` 清除覆盖值 |
| `statusBar(panel)` | `device.statusBar` | notifications、quickSettings 或 closed |
| `unlock()` | `device.unlock` | 仅尝试关闭无安全凭据的锁屏。安全锁返回 USER_UNLOCK_REQUIRED |
| `setVolume(stream,value)` | `device.volume.set` | 先读取设备范围，设置后回读。系统策略可能拒绝写入 |
| `setLocale(tag)` | `device.locale` | API 37 起仅支持单个规范语言标签，通过 cmd locale 设置并回读。旧版返回 USE_LOCALE_SETTINGS，可显式调用 `openSettings("LOCALE_SETTINGS")` |
| `setTimeZone(zone)`、`setTime(epochMs)` | `device.timeZone`、`device.time` | 使用设备认识的时区和 2000-01-01 至 2100-01-01 UTC 范围内的 Unix 毫秒。对应自动设置开启时拒绝修改，不自动关闭 |
| `openSettings(screen)` | `device.settings.open` | 只允许设置主页及无障碍、输入法、显示、声音、Wi-Fi、位置、日期、语言、通知、应用、蓝牙设置页 |
| `fullscreen(taskId)` | `device.window.fullscreen` | 只处理 windows 返回的多窗口任务。系统不支持退出时可能返回 MULTI_WINDOW_UNSUPPORTED |
| `enableIme(id)`、`setIme(id)`、`disableIme(id)` | `ime.enable`、`ime.set`、`ime.disable` | ID 必须来自已安装列表，完成后回读。测试前记录默认和启用状态，结束时恢复 |
| `reboot({confirm:true})` | `device.reboot` | 必须明确确认，重启会中断控制和媒体连接。无回执时不得自动再次重启 |

## 3. 设置白名单与 ROM

`getSetting(key)`、`setSetting(key,value)` 和 `deleteSetting(key)` 对应 `device.setting.get`、`device.setting.set`、`device.setting.delete`。命名空间和键名以点连接，值为字符串。不存在的键省略 value。写入或删除后，Runtime 回读校验。精确允许列表和数值范围由 SystemPolicy 决定。

- 屏幕亮度 0–255，亮屏超时至少 1000 ms，旋转和色彩模式 0–3，充电常亮掩码 0–15。字体缩放 0.5–2，三个动画倍率 0–10。
- 时间格式接受 12 或 24。自动时间、自动时区、自动旋转、自动亮度、触摸提示、指针位置、声音反馈、触觉反馈等开关接受 0 或 1。
- 华为和荣耀的 `secure.float_task_state` 与 `system.single_hand_screen_zoom` 还要求设备确实已有对应键。其他品牌返回 ROM_UNSUPPORTED。华为、荣耀、小米、Redmi、POCO、vivo、iQOO、OPPO、realme、一加的 ROM 版本通过品牌属性尽力识别，读取到属性不代表写操作一定可用。
- 不开放任意 secure 键、账户、调试开关、无障碍授权或安全凭据。设备策略和厂商授权限制始终有效。

## 4. 验证范围

`packages/host/test/device.test.mjs` 用模拟传输逐项检查操作名、参数、读写权限、重启确认和错误传播。专用模拟器的 `node tools/device-regression.mjs SERIAL` 测试读取、设置回读、权限、IME 列表与恢复。`node tools/video-geometry.mjs SERIAL` 通过管理接口验证旋转、多屏枚举和媒体重订阅。Host 单元测试中的重启与时钟调用均为模拟请求，不能据此推断任意 ROM 已通过这些能力的设备验收。
