# ReinKit

需要 Node.js 22+ 和 npm 10+。发行包内置 SDK、MCP、Android APK、iOS 模拟器 Runner 构建资源、鸿蒙入口、Web 驱动和 TypeScript 类型。安装不会连接设备或下载浏览器。开发包使用 Android Debug APK。

```sh
npm install --offline ./reinkit-0.1.0.tgz
npx --offline reinkit doctor
npx --offline reinkit --help
```

项目内安装只提供 SDK 和命令行，不写应用程序目录。完整发行版支持 Mac 上的全局安装，带有同版本 ZIP 和 TGZ 时可离线使用。

```sh
REINKIT_MONITOR_ARCHIVE="$PWD/ReinKit-Monitor-0.1.0-arm64.zip" npm install -g --offline ./reinkit-0.1.0.tgz
reinkit doctor
reinkit monitor
```

公开发行版全局安装时会从对应 GitHub Release 下载 Monitor。设置 `REINKIT_SKIP_MONITOR=1` 或在 CI 中安装会跳过这一步。禁用安装脚本或下载失败时 CLI 仍可用，可运行 `reinkit install monitor` 补装。私有或离线包补装需再次指定 `REINKIT_MONITOR_ARCHIVE`。同版本应用会复用，已有其他版本请手动更新。Mac 需要 macOS 14.4+ 和对应架构的安装包。临时签名版未经 Apple 公证，仅在确认来源和校验值后按 [Apple 指引](https://support.apple.com/zh-cn/102445) 打开。

从项目导入 ESM 接口。

```ts
import { AdbTransport, AndroidDevice, startAndroidShell, runtimeAssets } from "reinkit"

const adb = new AdbTransport("emulator-5554")
await startAndroidShell(adb, { shellApk: runtimeAssets().shellApk })
const device = new AndroidDevice(adb)
const session = await device.openSession({ permissions: ["ui.observe"], required: [] })
try {
  console.log((await session.describe()).surfaces)
} finally {
  await session.close()
}
```

全局安装后可以直接运行下列命令。Android 使用已启动且已授权的 ADB Server。把示例序列号换成专用模拟器的实际序列号。

```sh
reinkit devices
reinkit android start emulator-5554
reinkit android status emulator-5554
reinkit mcp --stdio --view emulator-5554
```

- Android 的 `start` 复用已运行实例，`restart` 停止并重新部署，`recover` 复用设备上的 APK，`stop` 停止运行。按需执行 `reinkit android companion SERIAL` 安装可选 App，已有 App 不会自动替换。
- iOS 模拟器需要 Apple Silicon Mac、完整 Xcode 和已启动的模拟器。用 `reinkit devices ios` 查看目标，再运行 `reinkit mcp --stdio --view ios:UDID`。首次连接时按需构建。SDK 可将 `runtimeAssets().iosSimulator` 作为模拟器启动参数的 `entry`。
- 鸿蒙使用已启动的 HDC Server，运行 `reinkit harmony list`。已安装兼容官方扩展的远程设备可以直接投屏。本地 USB 投屏驱动用 `reinkit install harmony` 自动下载并校验 hosScrcpy 1.0.20-beta。指定版本可用 `reinkit install harmony 1.0.18-beta`。离线时可以传入本地 JAR 路径。不会自动配置手机。
- Web 使用 `reinkit web --url https://example.org/` 启动 stdio MCP。首次打开时按需安装对应 Playwright 引擎，投屏时检查带 libx264 的 FFmpeg。运行 `reinkit install web` 或 `reinkit install web firefox` 可预装。设置 `REINKIT_OFFLINE=1` 禁止自动下载组件。
