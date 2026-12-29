<img src="assets/reinkit.svg" width="96" height="96" alt="ReinKit 屏幕猫">

# ReinKit

ReinKit 是跨平台设备交互运行时，为任意 Agent 和测试框架提供通用的 GUI 操作 Harness。无论通过 MCP、桌面端还是 SDK，开发者和测试人员都应能沿用自己的工作流程，高效、可靠地操作设备并核实效果。

ReinKit 专注于设备交互。任务规划、用例组织和业务结果判定由调用方负责。详见[项目目标与边界](docs/README.md#项目目标与边界)。

支持已授权 ADB 的 Android 8.0（API 26）及以上实验室设备。[HarmonyOS 接入](docs/18-harmony.md)支持本地和远程 HDC Server、Connect 网络设备。基础观察和输入使用系统 UITest，已安装兼容官方扩展且转发可达的设备可以直接投屏。iOS 模拟器支持 UI 树、投屏和手势控制。iOS 设备回归仅使用 ReinKit 专用模拟器，另保留 [USB iPhone 接入入口](docs/17-ios.md#usb-iphone-初始化)。

[桌面 Web](docs/19-web.md) 支持托管 Chromium、Firefox、WebKit，以及借用已有 Playwright Page 或 BrowserContext。通过 SDK 或独立 stdio MCP 操作，无须连接手机。在 Mac 上打开 [Monitor 的「添加设备 → Web」](docs/19-web.md#在-monitor-中观看和接管)，填写网址、选择引擎和视口，点击「创建并投屏」。默认的「普通浏览」允许公网跳转和跨站资源。「受限浏览」按来源授权，SDK 会话和 MCP 仍沿用来源限制。首次使用按需准备对应的 Playwright 引擎和带 libx264 的 FFmpeg。运行 `make demo-web-wall` 可用两个本地标签页试用，还可在同一面板新建浏览器。

ReinKit 通过 `DeviceSession` 让 Agent 观察界面、操作设备和查询执行结果。PC Host 使用 TypeScript 和 Node.js 管理设备与连接。Android 侧由 Shell Runtime 和配套 APK 协作，Host 通过一个控制连接和按需打开的独立音视频轨操作设备。

## 快速开始

### 安装 Monitor 和命令行

Mac 上在完成下方开发环境配置后运行 `npm run build:release`，本地构建并验证同一版本的 DMG、ZIP、npm 包与校验清单。该命令不上传。Apple Silicon 的产物位于 `dist/v0.1.0-arm64-dry-run/`。双击 DMG，将 Monitor 拖入应用程序即可。应用自带 Node 和 CLI，可在应用菜单中启用 `~/.local/bin/reinkit`。当前默认使用临时签名，详见[安装、首次信任和发布](docs/20-distribution.md)。

安装命令行可直接执行 `npm install -g reinkit`，再运行 `reinkit doctor`。安装 Monitor 可运行 `reinkit install monitor`。

**发布者** 在 GitHub 上从 `main` 创建新的 `v主版本.次版本.补丁版本` 标签，Actions 会构建并发布 GitHub Release 和 npm 包。[发布说明](docs/20-distribution.md#从-github-发版)包含演练和失败重试方法。不要对同一版本再执行本地上传命令。

npm 包不含 Monitor。执行 `reinkit install monitor` 可匿名下载当前版本的公开附件。仓库私有时，有读取权限的用户可从 GitHub Release 单独下载 DMG 或 ZIP。已有完整构建产物时，可在产物目录离线安装 CLI 和 Monitor。

```sh
npm install -g --offline ./reinkit-0.1.0.tgz
reinkit doctor
reinkit install monitor ./ReinKit-Monitor-0.1.0-arm64.zip
reinkit monitor
```

### 使用本地 npm 安装包

已有 `reinkit-0.1.0.tgz` 时，使用 Node.js 22+ 和 npm 10+ 在目标项目目录离线安装。包内包含 ESM SDK、类型、命令行、MCP、两份 Android Debug APK 和 iOS 模拟器构建资源。

```sh
npm install --offline ./reinkit-0.1.0.tgz
npx --offline reinkit doctor
npx --offline reinkit --help
```

从源码制作仅含 SDK、CLI 和运行资源的开发包需要下述 Android 构建环境。执行 `make init` 后运行 `make pack-npm` 或 `npm run pack:local`，产物位于 `dist/reinkit-0.1.0.tgz`。运行 `make check-npm` 可在空缓存下验证独立安装。详见 [SDK、CLI 和平台要求](apps/cli/README.md)。

### 从源码开发

只开发 Host 时，用 Node.js 22+（推荐 24）和 npm 10+ 即可。首次在仓库根目录运行以下命令。

```sh
make init
make check-ts
```

使用已启动的 HDC Server 时，运行 `make harmony-list` 枚举本机设备，或运行 `make harmony-list SOURCE=hdc://192.0.2.10:39001` 枚举远程设备。复制输出中的完整目标执行 `make verify-harmony TARGET=...` 进行只读验证。Connect 使用 `hdcd://192.0.2.20:39002` 作为目标，需要本机 HDC Server。

开发 Android 还需要完整 JDK 17（含 jlink）、Android SDK Platform 37.0、Build Tools 36.0.0 和 Platform Tools。使用随库 Gradle Wrapper，无需全局 Gradle。编译和目标 SDK 为 37，最低运行版本为 API 26。各模块共享[版本目录](android/gradle/libs.versions.toml)。将 JAVA_HOME 与 ANDROID_HOME 指向安装目录，或复制 [local.mk.example](local.mk.example) 为本地的 local.mk 并填写路径。Android Studio 打开 `android/`，单独选择 JDK 17 和 SDK 目录。

Shell 和 Companion 的 Debug APK 共用仓库内的 [ReinKit 专用调试密钥](android/signing/README.md)。从个人签名切换时，旧 Companion 可能无法覆盖更新。请先确认需要保留的数据，再在专用测试设备上手动卸载旧 Companion、安装新版本并重新部署 Shell。默认 npm 发行包使用同一组专用调试签名，面向实验室设备。需要 Android Release APK 时可配置独立密钥。

```sh
make check-android
make check
```

| 入口 | 行为 |
|---|---|
| `make fmt` | Biome 和 ktlint 自动修复，写回工作区 |
| `make architecture` | 检查 TS 导入边界与 Gradle 项目依赖 |
| `make lint` | 检查格式、依赖方向、TS 严格类型、Kotlin 风格和 Android Lint |
| `make test` | Node 回环测试、JVM 单测与跨语言协议互通测试 |
| `make test-interop` | 将 TS 消息发给 JVM 测试进程，再由 TS 校验返回消息与帧 |
| `make build` | TS 输出各包的 dist，Android 输出 Debug APK 和 IPC AAR |
| `make check` | 执行 TS、Web、Android、iOS 和鸿蒙离线检查，macOS 上额外构建 Monitor、iOS 模拟器 Runner、原生视频采集程序和未签名的 iPhone 测试目标 |
| `make verify-web-monitor` / `make verify-web-wall` | 验证浏览器共享及控制交接 / 验证 macOS 原生窗口同屏、创建和关闭浏览器 |
| `make check-web` / `make verify-web` | Web 离线契约检查 / 本机 Chromium 实测。首次验证先运行 `make install-web` |
| `make check-ios` | 校验 iOS 依赖、运行时与共享协议样例，不连接设备 |
| `make check-macos` / `make run-macos` | 离线检查并打包 / 构建并启动多设备投屏窗口 |
| `make ci` | 按锁文件重新安装 Node 依赖并执行全量检查，适用于干净检出 |
| `make clean` | 清理编译产物，保留本地工具链 |

fmt、lint、test、build 和 check 都有 `-ts` 与 `-android` 分端命令。默认检查不使用 ADB，不连接或改动手机。

## 本机数据目录

ReinKit 在当前用户的 `~/.reinkit/` 下按需管理数据。配置放在 `config/`，日志放在 `logs/`，需要保留的文件放在 `files/`。驱动和构建缓存放在 `cache/`，本地 MCP 使用 `run/mcp.sock`。iOS 会话继续使用 `ios/`。目录中可能有连接凭据，请勿整个打包上传。

目录约定不会自动开启日志、录屏或交互记录。SDK 仍尊重调用方明确指定的文件位置。详见[存储规则和升级说明](docs/02-host-sdk.md#宿主机数据目录)。

## 代码分层

箭头表示左侧依赖右侧。`packages/` 存放供其他模块调用的库，`apps/` 按产品组织可运行应用。Monitor 的两个目录随应用一起打包，`service/` 负责调用 TS SDK，`macos/` 负责原生交互和播放。完整改动规则见 [AGENTS.md](AGENTS.md)。

```text
packages/agent → packages/host → packages/protocol
ios → packages/protocol + XCTest、CoreSimulator 和 VideoToolbox
apps/monitor/macos → apps/monitor/service → packages/host
                   → packages/agent → packages/host
android/shell → android/core
android/shell → android/ipc ← android/companion
android/shell → android/platform ← android/companion
protocol/fixtures             跨语言兼容样例
tools/                        架构检查
```

[协议层](protocol/README.md)已实现控制消息、会话绑定、媒体帧和 Host 的 WS/HTTP 客户端。Android 已接通会话、单写控制、输入、UI、音视频和管理操作。设备上只安装 ReinKit Companion 一个应用。构建产物按用途划分如下。

| 模块 | 产物目录 | 用法与当前进度 |
|---|---|---|
| Companion | `android/companion/build/outputs/apk/debug/` | 安装到手机，由 Provider 接收引导并注册。没有桌面启动页，可在系统应用列表查看 |
| Shell | `android/shell/build/outputs/apk/debug/` | 由 Host 推送，`app_process` 加载后以 UID 2000 独立运行，无需安装 |
| IPC | `android/ipc/build/outputs/aar/` | 两端共享的注册、心跳、UI、音频 FD 及平台操作接口 |
| Platform | `android/platform/build/outputs/aar/` | 两个进程复用的 Framework 适配 |

### 在 Android 上验证进程与会话

使用已授权的非 Root ADB、用户 0 和明确的设备序列号。以下示例使用本地 ReinKit 模拟器。已有模拟器时略过第一行。AVD 及镜像放在本机缓存，不随仓库分发。新建专用模拟器使用 `ReinKit_<API>_ARM64`，已有的 `Reach_<API>_ARM64` 仍可使用。

```sh
make avd API=29                          # 前台启动，可选 26、29、31、34、37_2
make runtime-start SERIAL=emulator-5554  # 在另一终端执行，使用已启动的本地 ADB Server 上的序列号
make runtime-status SERIAL=emulator-5554
# 基础投屏、触控到这里已可使用。下两步用于配套 App 能力和双进程回归。
make runtime-companion SERIAL=emulator-5554
make runtime-verify SERIAL=emulator-5554
```

`runtime-start` 只部署或复用 Shell，无需安装 App。投屏、坐标触控和导航由 Shell 提供，触控仍需设备授权。`runtime-companion` 单独安装或更新可选 App，用于输入法、需 App 身份的授权音频等能力。安装时如有系统提示，可先在投屏里处理。Shell 意外退出时，可以执行 `make runtime-recover SERIAL=emulator-5554` 复用设备上的 APK，无需重新安装。该命令保留 Companion 的强停状态，恢复后的新实例需要重新建立会话。`runtime-restart` 重新部署 Shell 并启动新实例，保留已有 Companion。`runtime-stop` 停止 Shell。`runtime-verify` 仅用于 ReinKit 专用模拟器，会暂停、终止和强停 Companion、重启 Shell，使已有会话失效，成功后恢复到已连接状态。默认 `make check` 不访问设备。

运行 `make runtime-regression SERIAL=emulator-5554` 可重新部署并执行[专用模拟器回归](docs/15-compatibility.md)。需要 FFmpeg、ffprobe 和完整 Android 构建工具。测试会强停进程、设置测试输入法和无障碍服务、修改剪贴板、创建临时副屏及安装临时 APK。请勿在个人设备上运行。

### 在 Mac 上控制 iOS 模拟器

在 Apple Silicon Mac 上安装完整 Xcode 和匹配的 iOS 模拟器运行时。打开本地 Simulator，启动想用的设备。打开 ReinKit Monitor，点击左侧带 **iOS** 标签的模拟器，即可投屏并操作。已有应用包时无需打开终端、查 UDID、配置开发签名或安装 Appium、WebDriverAgent。从源码运行时首次执行 `make init`，然后执行 `make run-macos`。

列表每 4 秒刷新，也可按 ⌘R。首次选择时，Host 用 Xcode 构建并部署 ReinKit 自己的 XCTest Runner，后续复用缓存。移除卡片后，自动启动的 Runtime 会在最后一个客户端断开约 5 秒后退出，模拟器保持开机。已通过 `make ios-start` 启动的 Runtime 由启动者管理。

触控默认开启，点击或拖动画面，松开鼠标后执行手势。「返回」从屏幕左缘右滑，需应用支持。点「UI 树」读取当前页面，选择节点可查看范围，打开「在画面上高亮」可对照视频。选型、回归和 SDK 示例见 [iOS 设计与验证](docs/17-ios.md)。

设备回归只使用 [已开机的专用模拟器](docs/17-ios.md#启动专用模拟器)。通过 `xcrun simctl list devices available` 查找编号。未启动 Runtime 时，执行 `make verify-ios-auto UDID="$UDID"` 验证按需启动和回收。完整手势和文本回归先运行 `make ios-start UDID="$UDID"`，等待 `ReinKit ready` 后在另一终端执行 `make verify-ios UDID="$UDID"`。这些测试会安装测试页并注入输入。

### 同时查看 Android 和 iOS

启动 Android Runtime 和 iOS 模拟器后打开同一个 Monitor 窗口。设备列表、卡片、单机明细和切换弹窗均标出绿色的 **Android** 或蓝色的 **iOS**。可按平台名或编号搜索。逐台添加可只投选中的设备。两端均可单独操作和通过本机 MCP 共享。混合投屏时群控保持关闭。

两台专用模拟器均已手动启动 Runtime 且没有其他投屏订阅时，执行 `make verify-mixed SERIAL=emulator-5554 UDID="$UDID"` 验证同屏、切换、读树与独立重连。替换成实际设备编号。可加 `IOS_INPUT=1` 在所选 iOS 专用模拟器安装测试页并验证触控。

### 可选的 USB iPhone 接入

保留 `make run-iphone` 一键启动入口，未在真机上验证。该命令允许 Xcode 自动签名、按需注册所选设备并部署 Runner。只检查环境用 `make ios-doctor`，只启动 Runtime 用 `make ios-device`。模拟器启动和回归无需执行这些命令。首次配对、开发者模式和签名配置见 [USB iPhone 初始化](docs/17-ios.md#usb-iphone-初始化)。

### 用 macOS 验证 Android 投屏

[ReinKit Monitor](docs/16-monitor.md) 位于 `apps/monitor/`。需要 macOS 14.4+、Xcode 命令行工具和前述 Node 环境。先运行 `make init`。设备已部署且 Runtime 正在运行时，直接执行第二行。

```sh
make runtime-start SERIAL=emulator-5554
make run-macos
```

Host 默认向已运行的本机 ADB Server（`127.0.0.1:5037`）订阅设备变化。服务未启动时，可在「添加设备 → Android」点击「启动 ADB」。这一步只启动本机服务，设备或模拟器和 Android Runtime 仍需单独准备。点设备列表的「＋」可添加其他 ADB Server 或直连设备，输入 `主机:端口`。直连使用设备的 adbd 端口，无需执行 `adb connect`。只有选机后才连接 Runtime。通过对应来源部署时，可以使用以下两种目标格式，地址仅作示例。

```sh
make runtime-start SERIAL=adb://192.0.2.1:5038/emulator-5554  # 指定 Server 和序列号
make runtime-start SERIAL=adbd://192.0.2.2:5555               # 直连设备
```

点「添加设备」或按 ⌘N，在 Android、iOS、HarmonyOS、Web 间切换，选择在线设备投屏，或定位已投屏的设备。也可点左上角「设备墙」打开侧栏，逐台添加或点「全部投屏」。新投屏均使用标准档，支持触控的设备默认开启触控。设备变化自动更新，⌘R 可手动刷新。多台投屏默认收起侧栏。设备墙可切换「紧凑」和「自由」。紧凑模式根据可用空间和每路画面尺寸自动排列。Web 底栏显示视口和缩放比例，点击百分比或双击卡片标题可放大到窗口。在网页单机视图中点「100%」可按原视口阅读，按 Esc 返回设备墙。自由模式拖动标题移动卡片，拖右下角等比缩放，窗口全屏时保留各卡片的位置和尺寸。点「整理」可一次性自动排列、等高或等宽排列。

每张卡片底部都有「返回」「Home」「最近活动」「电源」，按键只发给所在设备，无需先选中。点手形图标可单独关闭该设备的触控。所有设备均支持并开启触控且没有 iOS 设备时，可显式启用「群控」，按相对位置同步点击、拖动和滚轮。各设备布局可能不同，操作前请确认位置。

点放大按钮进入单机明细，画面居中，设备列表默认隐藏。点左上角「切换设备」或按 ⌥⌘I 打开列表，输入平台名或编号后按回车切换，列表自动收起。也可用设备名两侧的箭头或 ⌘[、⌘] 逐台切换。Esc 先关闭弹窗，再返回设备墙。

点设备名旁的齿轮可就地调整触控和画质。Android 和鸿蒙共用流畅、标准、高清、超清四档。鸿蒙使用 H.264，Android 还可选 HEVC 并调整音频。点「旋转」可让当前设备旋转 90°，下拉菜单可指定角度或恢复自动旋转。该操作会更改 Android 系统的方向设置。更多操作菜单可停止单台投屏，多台投屏时「全部停止」需要确认。

CUA 等 macOS 辅助功能客户端可直接在窗口布局中按设备读取当前展示的三端控件，无需打开「UI 树」。点击设备下方的「UI 树」查看该设备的快照。选择节点只查看范围，可切换高亮。开启触控后可使用 AXPress 或节点旁的手形按钮，手动快照的点按权限在 5 秒后过期。

点设备下方的「安装应用」，选取 Android 单个 APK、iOS 匹配目标的 .app 或 HarmonyOS 单个 HAP，确认目标与安装选项后执行。工具要求和限制见[应用安装](docs/16-monitor.md#应用安装)。

「MCP」面板可独立选择共享设备、启动和停止服务，分别授权操作、文本输入和完整截图，给 Codex 和 Claude Code 添加用户级配置，或复制其他客户端所需的 stdio 配置。详见[多设备操作和验证](docs/16-monitor.md)与[工具参数](docs/01-agent-protocol.md#五个会话操作与结构化-mcp-映射)。

「应用声音 → Mac」监听选定 Android 应用的播放音。「Mac 麦克风 → 模拟器」让支持此功能的本机 Android 模拟器使用 Mac 的音频输入，供有录音权限的应用使用。两项独立，默认关闭，换机时关闭。普通非 Root 真机不支持该输入开关。

双击 `apps/monitor/macos/build/ReinKit Monitor.app` 可再次打开。目录职责、后续 Windows 接入方式和双设备验证步骤见[客户端设计](docs/16-monitor.md)。

### 用 MCP 接入设备

已有 Coding Agent 可安装 [ReinKit GUI Skill](docs/21-gui-skill.md)，通过结构化 MCP 或纯视觉操作单机与设备墙。指南包含安装、加载、单步与 CUA 脚本的选择、单机搜索和设备换位后分机操作示例。

可直接使用 Monitor 的「MCP」面板。也可以在 `make init` 后，由可信宿主给 MCP 客户端配置以下 stdio 启动命令。示例中的设备须替换为操作员选定且已启动 Runtime 的目标。

```sh
make build-ts
node packages/agent/dist/server.js --stdio --control --image emulator-5554
```

只需查看时用 `--view` 替换 `--control`。需要输入时改用 `--text`。截图另行授权，移除 `--image` 就只返回控件。完整画面可能含敏感信息。截图使用各端独立的 `display.snapshot`，无需投屏、视频驱动或 FFmpeg。客户端先用 `device` 列举和连接，再用 `observe` 看、`act` 操作。独立 stdio 还可给指定设备加 `--app 目标 应用`，例如 `--app emulator-5554 dev.example.demo`，放在最后的设备清单前。Android 和 iOS 模拟器可增加受限 `app` 工具，鸿蒙只显示获准的可见包名。只读默认 4 个工具，控制或文本默认 6 个，增加应用工具后分别为 5 或 7 个。Android 定向链接还需 `--link`。Android 独立 stdio 可另加 `--rotation 目标` 读写方向配置，写入需控制授权，设置在断开后仍保留。Monitor 不开放应用管理或方向配置。两端都可在 `observe` 取局部图、在 `act` 按列表查找，在 `wait` 等待键盘显隐。每台设备支持的操作以 `describe` 为准。详见[接入与验证](docs/19-mcp.md)和[三端能力矩阵](docs/20-mcp-matrix.md)。

独立 stdio 可在授权模式和可选的 `--image` 后加 `--cua` 开启受限 QuickJS。移动端用 `device / observe / act / wait / js`。单步动作可直接读回结果，多步在一次脚本内完成，按设备保存 JSON 状态。脚本默认关闭，遵守原有授权。见[连续操作和 JS 示例](docs/19-mcp.md#连续操作和-js)。

### 从 TypeScript 打开会话

先运行 `make runtime-start`。凭据和 ADB 转发由 Host 管理，示例仅观察，不申请写权。

```ts
import { AdbTransport, AndroidDevice } from "@reinkit/host"

const device = new AndroidDevice(new AdbTransport("emulator-5554"))
const session = await device.openSession({
  permissions: ["ui.observe", "display.stream"],
  required: ["display.stream"],
})
try {
  const view = await session.observe({ surfaceId: "main" })
  console.log(view.width, view.height, view.nodes?.length)
  const video = await session.openMedia({ capability: "display.stream", surfaceId: "main" })
  try {
    for await (const frame of video.frames) {
      console.log(video.format.codec, frame.frameSeq)
      break
    }
  } finally {
    await video.close()
  }
} finally {
  await session.close()
}
```

`android.companion=ready` 仅代表双向 Binder 心跳正常。Agent 侧通过 `bindTools` 拿到五个会话操作。桌面端通过独立的本地 MCP 进程按客户端和设备隔离会话。手机本机客户端 SDK 和厂商真机验证仍属后续工作。

项目图标提供 [SVG](assets/reinkit.svg) 和 [1024 px PNG](assets/reinkit.png)。改动图形或配色时，同步更新 [Companion 自适应图标](android/companion/src/main/res/mipmap-anydpi/ic_launcher.xml) 引用的彩色前景、单色轮廓与背景色。Android 的外轮廓由桌面裁切。

## 设计文档

从[架构总览](docs/README.md)开始，或按开发方向阅读。

| 方向 | 文档 |
|---|---|
| 输入和会话 | [手势、按键、文本、取消与回执](docs/14-input.md) · [兼容性](docs/15-compatibility.md) |
| 管理操作 | [设备与 IME](docs/08-device.md) · [UI](docs/09-ui.md) · [应用](docs/10-application.md) · [网络](docs/11-network.md) · [文件](docs/12-files.md) · [诊断](docs/13-diagnostics.md) |
| GUI MCP | [设备接入、截图与验证](docs/19-mcp.md) |
| Agent 接入 | [Agent 协议、Codex 插件与 MCP](docs/01-agent-protocol.md) |
| PC Host | [TypeScript SDK](docs/02-host-sdk.md) · [接口类型草案](docs/contracts.ts) |
| 跨端通信 | [Host 与 Runtime 协议](docs/03-runtime-protocol.md) |
| 实时媒体 | [帧订阅、投屏和模型接入](docs/07-media.md) · [macOS 投屏与验收](docs/16-monitor.md) |
| iOS | [设备控制、UI 树、投屏和 USB 初始化](docs/17-ios.md) |
| Android | [进程与能力管理](docs/04-android-runtime.md) · [非 Root 音频](docs/05-audio.md) |
| 验收 | [Harness 能力缺口与测试计划](docs/06-harness.md) |
