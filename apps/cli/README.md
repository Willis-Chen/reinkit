# ReinKit

ReinKit 提供 Android、iOS、HarmonyOS 和 Web 设备交互能力。一个包同时提供 CLI、ESM SDK、TypeScript 类型和 MCP 服务。需要 Node.js 22+ 和 npm 10+。

全局安装命令行并检查本地环境。

```sh
npm install -g reinkit
reinkit doctor
reinkit --help
```

在现有项目中使用 SDK 时执行 `npm install reinkit`。包内含两份 Android APK、iOS 模拟器 Runner 构建资源、鸿蒙入口和 Web 驱动。默认使用 ReinKit 专用调试签名的 Android Debug APK，仅限实验室设备。安装不会连接设备或下载浏览器。

## Monitor 桌面应用

Monitor 单独分发。GitHub Release 私有时，全局安装不会自动下载 Monitor。已有权限的用户可以从 GitHub Release 取得对应的 DMG，或下载同版本、同架构的 ZIP 后交给 CLI 安装。

```sh
reinkit install monitor ./ReinKit-Monitor-0.1.0-arm64.zip
reinkit monitor
```

发行包固定记录目标仓库、版本、架构和 ZIP 校验信息。`reinkit install monitor` 会尝试匿名下载该版本附件，失败时提示手动安装。仓库转为公开后，只要原附件可下载，就能直接重试同一命令。CLI 不读取 GitHub 凭据，也不会调用 `gh` 登录。可用 `REINKIT_MONITOR_ARCHIVE` 指定本地 ZIP。命令行路径优先。安装器会校验大小、摘要和应用签名，复用同版本应用。已有其他版本请手动更新。Mac 需要 macOS 14.4+。临时签名版未经 Apple 公证，仅在确认来源和校验值后按 [Apple 指引](https://support.apple.com/zh-cn/102445) 打开。

## 管理外置云真机插件

只安装可信来源的插件。启用后，Monitor 下次启动会在本机以当前用户权限执行插件代码。安装和更新需要 PATH 中有 npm，禁用 npm 生命周期脚本。请使用已构建好入口及依赖的包。

```sh
reinkit plugin list
reinkit plugin install ./example-cloud.tgz --disabled
reinkit plugin enable example-cloud
reinkit doctor
reinkit plugin update example-cloud
reinkit plugin disable example-cloud
reinkit plugin remove example-cloud
```

示例中的 `example-cloud` 是包清单声明的 `reinkit.id`，以 `plugin list` 输出为准。也可以用本地目录或 npm 包名安装，例如 `reinkit plugin install ./example-cloud` 或 `reinkit plugin install @example/cloud@latest --registry https://registry.example.org/`。仓库 URL 只接受 HTTP 或 HTTPS，不含账号、密码、查询参数或片段。鉴权沿用本机 npm 配置。

初次安装默认启用。一次只能启用一个外置云真机插件，切换前先禁用原插件。重装和更新沿用原启用状态。`reinkit plugin update` 不带参数会逐个按原来源更新，包括已禁用的插件。指定了固定版本会继续使用该版本。本地安装保存绝对路径，更新前请保留相应目录或压缩包。

`plugin list` 和 `doctor` 只读插件配置，显示 ID、启用状态、包版本与能力，不联网或执行插件。插件保存在当前用户的 `~/.reinkit/plugins/`，无需修改应用包。变更后重启 Monitor。随应用内置的云真机插件优先。

## SDK 和 CLI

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
