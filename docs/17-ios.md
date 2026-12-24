# 17　iOS 设备控制、UI 树和投屏

[总览](README.md) · [Host SDK](02-host-sdk.md) · [通信协议](03-runtime-protocol.md) · [媒体](07-media.md) · [Monitor](16-monitor.md)

ReinKit 在 Mac 上管理 iOS 会话，在设备端运行自研的 XCTest Runner。模拟器和 USB iPhone 共用观察、动作、回执与媒体协议。设备回归仅在 [ReinKit 专用模拟器](../README.md#在-mac-上控制-ios-模拟器)上执行，覆盖两种视频来源和手势控制。详见[验证](#验证)。

## USB iPhone 初始化

这是可选的接入入口。模拟器启动和回归可跳过本节。iPhone 目标已完成无签名编译，未在真机上验证签名安装、画面、触控或 USB 性能。

需要完整 Xcode、iOS 17 或更新版本、Node.js 22+ 和 npm 10+。在 Xcode 登录 Apple 账号，插线、解锁，在设备上完成信任和[开发者模式](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device)确认。系统可能要求重启。个人设备也可以用 [Xcode Personal Team](https://developer.apple.com/help/account/basics/about-your-developer-account)，开发描述文件到期后需重新签名安装。

首次没有开发证书时，在 Xcode 设置的 Apple 账号中选中团队，打开 [Manage Certificates](https://developer.apple.com/documentation/xcode/sharing-your-teams-signing-certificates)，点加号创建 Apple Development。只有一个签名团队时无需查询团队 ID。已知团队 ID 时可以省略手动创建证书，在下方命令加 `TEAM=团队ID`。

```sh
make run-iphone
```

1. 先检查并固定 USB 设备与开发签名团队，首次缺少 `node_modules` 时自动执行 `make init`，再构建并打开 Monitor。设备和团队只有一项时自动选择。多项时在交互终端输入编号，回车取消。在脚本里用 `UDID=硬件UDID` 和 `TEAM=团队ID` 消除歧义。常用参数可放在不入库的 `local.mk`。
2. [真机构建](../ios/src/physical.mjs)使用团队专属包名，交给 [Xcode 自动签名](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)。命令允许 Xcode 更新开发证书、App ID、描述文件并按需注册所选设备。需要对应的开发团队权限。开发者证书和签名材料由 Xcode 管理。
3. 等到 `ReinKit ready`，点 Monitor 中带 iOS 标签的设备即可操作。无需安装 Appium、WDA、独立转发程序或填写 IP。关闭投屏释放会话。启动终端按 Ctrl-C 退出 Runtime，撤销连接信息，已安装的 Runner 可能保留在设备上。

`make ios-doctor` 按硬件 UDID 将 USB 连接和 Xcode 设备列表对应起来，显示机型、系统版本及已知的配对、开发者模式问题，不安装或注册。Xcode 没有报告的状态和实际签名权限需在启动时确认。已有客户端时可单独用 `make ios-device`。启动异常先核对 USB、解锁、Xcode 配对、开发者模式和签名团队。拔线后需要显式重新启动，未确认的动作不会重放。

## 选型和证据

优先考虑可直接接入现有协议的原生接口，其次考虑节点覆盖、部署依赖、常驻服务和升级成本。对照原型与现方案做了设备实测。下表其余方案仅核对上游资料及本机工具帮助，未作性能排名。

| 路径 | 树与媒体 | 对 ReinKit 的影响 |
|---|---|---|
| **自研 XCTest 观察器 + CoreSimulator + VideoToolbox** | 前台应用快照和主屏原生 H.264 / HEVC | 使用现有 Host 和播放器。无需新增第三方包。要维护 Xcode 非公开接口，每次升级需回归 |
| Apple 公开工具组合 | 本机 `xcrun simctl help io` 的 recordVideo 输出 QuickTime 影片。[ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-in-macos) 可采集 Mac 窗口 | 窗口采集需处理宿主录屏授权、模拟器外框和多窗口选取，无法直接按 UDID 取主屏。已知目标可用 [XCUIApplication](https://developer.apple.com/documentation/xcuiautomation/xcuiapplication/init%28bundleidentifier%3A%29)，跨应用还需识别前台进程 |
| [Appium XCUITest](https://github.com/appium/appium-xcuitest-driver/blob/master/docs/guides/media-stream.md) + [WDA](https://github.com/appium/WebDriverAgent) | 前台 JSON 树和 BiDi 视频都已实测 | 原型以进程内驱动运行，仍引入通用自动化会话、WDA、驱动依赖和 Base64 帧事件。只读场景用不到大部分能力，已从构建和运行路径移除 |
| 单独运行 [WDA](https://github.com/appium/WebDriverAgent/blob/master/WebDriverAgentLib/Commands/FBDebugCommands.m) | 可直接取树，仍要另接符合媒体协议的视频 | 保留 WebDriver 服务与部署成本。WDA 安装包 17.3.2 的 manifest 和随附 LICENSE 标注不一致，若将来分发需另行核实 |
| [Meta idb](https://fbidb.io/idb/architecture/) | [模拟器 AX](https://github.com/meta/idb/blob/main/FBSimulatorAX/README.md) 可免测试包取树，[视频](https://fbidb.io/docs/idb/video/) 可输出 Annex B H.264 | 与需求最接近的开源备选。完整工具链有 companion、gRPC 和平台框架，仍涉及私有接口。若日后要求免装 Runner，优先实测其 AX 路径 |
| [AXe](https://github.com/cameroncooke/AXe) | Swift CLI 的 describe-ui 适合探索模拟器页面 | 还需适配二进制视频和会话生命周期。[上游个案](https://github.com/cameroncooke/AXe/issues/43) 报告过工具栏节点差异，不能预设 AX 与 XCTest 覆盖相同 |
| [sim-use](https://github.com/lycorp-jp/sim-use) | 提供 UI 命令和视频输出，依赖 idb 预编译框架 | 按其 README，iOS 实时输出主要为 MJPEG 或经 FFmpeg 处理的路径。Android 的 H.264 直通能力不能推断到 iOS |
| [go-ios](https://github.com/danielpaulus/go-ios) | 真机连接、Accessibility Inspector 与 XCTest 启动能力值得单独验证 | 本轮目标为 Mac 侧模拟器，先不引入另一套设备传输协议及工具链。真机树和视频的覆盖仍待验证 |

### 同机对照

2026-12-19 在 Apple Silicon Mac、Xcode 27.3、iOS 27.3 的同一台 ReinKit 专用 iPhone 17 模拟器上先后运行两版。旧版锁定 Appium 4.1.0、XCUITest Driver 13.11.1、WDA 17.3.2。每版通过相同 Host SDK 打开默认 H.264 流，分别启动「文件」「设置」，等待 2 秒，顺序执行 5 次 `observe`，对调用到返回的时间取中位数。每个页面的节点总数、非空名称数及各角色数量核对一致，未逐个比对文本和坐标。

| 页面 | 两版节点数 | 旧版中位数 | 原生版中位数 |
|---|---:|---:|---:|
| 文件 com.apple.DocumentsApp | 100 | 892 ms | 44 ms |
| 设置 com.apple.Preferences | 165 | 662 ms | 52 ms |

这是两页的小样本，未测冷启动、其他系统版本或长期资源消耗。旧版独立 npm 目录占 135 MiB，锁文件包含 345 个 node_modules 路径条目。现版复用仓库已有的 `@reinkit/protocol` 和 `ws`。本机清理旧产物后构建的 Runner 包占 284 KiB，视频程序占 56 KiB。产物大小和 npm 安装目录是不同指标，均不代表进程内存，Xcode 和系统运行时另计。

## 工作原理

1. [本机入口](../ios/src/main.mjs)按 UDID 独占 Runtime。模拟器与 Mac 共用回环网络。Mac 先在 `127.0.0.1` 绑定系统分配的端口，再让 Xcode 启动 [Runner](../ios/native/Observer.swift)。Runner 核对自身 UDID 后回连，Mac 接收一个连接即关闭监听。真机仍由 Runner 监听设备回环地址，Mac 通过 [usbmuxd](../ios/src/usb.mjs) 连接选定的 USB 设备，等待期间重试连接的间隔最多 1.5 秒。双方用每次启动生成的密钥完成认证。[Runner 通道](../ios/src/runner.mjs)按顺序收发有长度上限的二进制消息，超时关闭连接，不自动重发命令。
2. [Host](../packages/host/src/ios.ts) 合并已开机的模拟器和当前用户启动的 Runtime。连接文件在 `~/.reinkit/ios/<UDID>.json`，读取时检查权限、所有者和进程。文件含凭据，不得打印、交给 Agent 或上传。[控制连接](../ios/src/runtime.mjs) 绑定目标和会话，Host 续租周期小于 30 秒租期。媒体使用独立、有效期 5 秒的一次性票据。关闭会话、断线或过期释放视频。
3. 读取树时，同一目标的多个请求串行执行。观察器通过 XCTest 的前台列表选择第一个应用，检查快照前后的 Bundle ID 和 PID，Runtime 检查几何版本。发生变化返回 `UI_CHANGED`。安全输入框及其后代在离开观察器前清空文本、值和标识符。[节点转换](../ios/src/observation.mjs) 按前序生成 ref、parent 和 depth。ref 只在当前快照有效，根节点 package 为 Bundle ID。节点过多或报文过大明确失败。
4. 模拟器默认订阅视频时，[Display.m](../ios/native/Display.m) 仅访问目标模拟器 primary 显示端口的 IOSurface，按帧率上限检查画面变化，用 [VideoToolbox](https://developer.apple.com/documentation/videotoolbox/encoding-video-for-live-streaming) 编码。每个关键帧带参数集。静止画面约每秒补一帧。二进制管道传递 Annex B 数据和单调时钟微秒时间戳。[视频会话](../ios/src/video.mjs) 封装共享媒体帧，等待关键帧后再转发。尺寸变化结束旧流并更新几何版本，Monitor 重新订阅。
5. 真机使用 Runner 内的 `XCUIScreen.main.screenshot()` 按需获取主屏，在内存中通过[共用编码器](../ios/native/Encoder.m)输出 H.264 或 HEVC。订阅成功后先发起始关键帧，再逐帧请求，当前采集上限为 6 fps。手势和读树也使用 XCTest，执行长手势时画面可能暂缓刷新。这个上限是设计参数，真机吞吐量尚未实测。

### 输入和写权

[Monitor](../apps/monitor/service/src/input.ts) 在按下时取观察，在松开后才获取写权并提交完整手势。支持 `streamObservation` 时，人工触控、主屏幕和最近活动只读取前台进程及屏幕尺寸、方向，不采集 UI 树。提交时检查同一投屏仍活跃，Runner 派发前再次核对前台应用、进程和屏幕。同一个应用内的页面变化不会取消坐标手势，触点落在派发时的界面。未声明此能力的旧服务仍走完整观察。用归一化位置和观察的逻辑点宽高计算触点。按下或滚轮事件排队超过 1 秒即丢弃。画面比例不匹配、流发生变化或手势取消时不写入。支持点击、长按、滑动、按住后拖动、滚轮映射和主屏幕。当前不支持持续跟手、跨请求保持触点、多指手势、设备音频和会话恢复。混合设备墙支持单机控制，群控限 Android。

[控制模块](../ios/src/control.mjs) 复用 `control.acquire`、`act`、`wait`、`cancel` 与 `control.release`。同一时刻只有一个写者。观察绑定会话、几何版本和动作代次，只接受最新且不超过 5 秒的观察。使用普通观察时，XCTest 发送前重新验证前台进程及节点快照，动态页面变化可能要求重新观察。手势使用 [XCUICoordinate](https://developer.apple.com/documentation/xcuiautomation/xcuicoordinate) 执行，时长用于估算拖动速度。激活节点时取其屏幕内矩形中心。遮挡可能影响命中，调用方须观察结果。

动作 ID 按会话去重，意图冲突返回 `ACTION_ID_CONFLICT`。每会话最多 4096 个不同 ID。已入队的动作可取消，已发给 XCTest 的动作只能等回执。结果不确定时先用同一动作 ID 查询。SDK 支持 `tap`、`activate`、`swipe`、`IOSInput.hold`、`IOSInput.drag` 和 `IOSInput.home`。使用 `typeText` 需单独授权 `input.text` 且聚焦非敏感编辑框。[MCP](19-mcp.md) 按当前 Runtime 的声明开放基础动作、双击、长按、拖动和主屏幕，输入和截图分别授权。单张截图由 Runner 用 `XCUIScreen.main.screenshot().pngRepresentation` 获取，直接传输 PNG，独立于投屏和视频编码器。独立 stdio 指定 `--app` 可授权模拟器应用管理，不含定向链接和 USB iPhone。编辑支持替换、清空与 Return。声明 `input.deleteBackward` 的 Runner 还支持单次退格，与 `input.submit` 一样使用空参数 v1 扩展，仅在普通输入框聚焦且软件键盘可用时分发。清空与整栏替换删除已有内容上限 128 字符，详见[实测矩阵](20-mcp-matrix.md)。屏幕坐标为逻辑点，传入截图像素时指定 `space: "image"`。

### 兼容边界

- Xcode 的前台应用列表、进程属性、[带选项的快照](../ios/native/Snapshot.h) 和 CoreSimulator 显示端口为非公开接口。前台信息缺失时读树失败，显示探测失败时只开放可用的编码或仅提供读树。不会改为录制宿主桌面。
- 本机「文件」默认 [snapshot()](https://developer.apple.com/documentation/xcuiautomation/xcuielementsnapshotproviding/snapshot%28%29) 只返回 76 个节点。仅增加深度仍为 76，包含非模态分支后恢复到 100。扩展选择器缺失时回落到公开快照，可能省略被遮挡的分支。节点存在不代表当前可见或可点击。自绘控件也可能缺失。
- 树的 width、height 和 bounds 使用逻辑点，视频尺寸使用编码像素，按实际宽高比例换算。树与视频独立采样，动画、旋转、遮挡和多窗口可能影响对应关系。本次验收覆盖竖屏单应用，未验证多窗口。
- 真机依赖 Xcode 签名、USB 连接、系统测试权限及 XCTest 所能观察的界面。受保护内容可能不可见。应用内不保存屏幕、输入或签名材料。XCTest 计划将系统和用户附件设为 `keepNever`，退出时删除临时结果包。

## 在 Monitor 中连接模拟器

使用 Apple Silicon Mac、完整 Xcode 和已安装的 iOS 模拟器运行时。部署目标为 iOS 17，当前已验证 Xcode 27.3 和 iOS 27.3。打开 Simulator 并启动设备，在 Monitor 左侧点选带 iOS 标签的设备。使用打包好的应用时无需额外安装 Node.js 或手动启动 Runtime。从源码运行需要 Node.js 22+ 和 npm 10+，首次执行 `make init`，然后执行 `make run-macos`。

1. [Host](../packages/host/src/ios-simulator.ts) 只枚举可用且已开机的 iOS 模拟器，与本机已发布的连接按 UDID 合并。列表刷新不会启动模拟器、部署 Runner 或访问 USB。设备名相同时，可查看编号确认目标。
2. 点选设备或选择「全部投屏」时，Host 优先复用已有 Runtime。MCP 客户端首次访问用户已勾选并共享的模拟器时也走这个入口。未授权的目标不会触发启动。
3. 如果需要启动，Host 只为目标模拟器运行包内入口。它再次核对 UDID 和开机状态，再用 [本机构建脚本](../ios/src/build.mjs) 准备 XCTest Runner 和显示采集程序。自动构建缓存位于 `~/.reinkit/cache/ios/`，按 Xcode、模拟器 SDK 和原生源码版本复用。构建失败不会发布半成品，升级 Xcode 后首次连接会重新构建。
4. 连接中移除设备可取消启动。最后一个客户端断开后，自动启动的 Runtime 等待 5 秒再清理连接和 Runner。其他投屏或 MCP 会话仍在使用时保留。手动启动的 Runtime 由启动者按 Ctrl-C 停止。两种方式均保留模拟器。

模拟器 Runner 在 90 秒内完成启动和认证。只有 Xcode 正常退出且始终没有收到连接时，Runtime 才在同一时限内再启动一次。启动取消、Xcode 报错、认证失败和会话断开均不会触发重试。握手前的错误会报告给 XCTest。Monitor 区分准备、Runner 连接、发布和超时，启动进程只通过本地管道报告固定的阶段标识。

## 启动专用模拟器

以下命令面向设备回归和手动管理 Runtime 的场景。缺少可用运行时时可通过 Xcode 设置下载，或执行 `xcodebuild -downloadPlatform iOS`。

```sh
make init
make check-ios
xcrun simctl list runtimes
xcrun simctl list devices available
```

已有 ReinKit 专用模拟器时复用其 UDID。创建示例使用 iPhone 17，型号可从 `xcrun simctl list devicetypes` 选择。

```sh
UDID=$(xcrun simctl create ReinKit_iOS com.apple.CoreSimulator.SimDeviceType.iPhone-17)
xcrun simctl bootstatus "$UDID" -b
make verify-ios-auto UDID="$UDID"
```

执行 SDK 示例或完整回归时，用 `make ios-start UDID="$UDID"` 手动启动并保持终端运行。等到 `ReinKit ready` 后再执行操作。

选择带 iOS 标签的模拟器，在齿轮面板切换画质和编码。支持触控时选中设备即可操作。辅助功能客户端读取设备组时，Monitor 按需加载可见的 iOS 节点。点「更多 → UI 树」查询前台应用，选择节点后可按需高亮。面板中的手形按钮可激活可见且已启用的按钮、开关、链接、应用图标和普通编辑框。操作绑定本次观察，5 秒后需重新读取。详见[查询当前 UI 树](16-monitor.md#查询当前-ui-树)。

Monitor 的 iOS 底栏不显示返回按钮。在支持返回手势的页面中可从左缘向右拖动。「Home」调用 XCTest 主屏幕键。Runner 支持 `input.recents` 时可点击「最近活动」，从屏幕正下缘向上拖到中心并停留，适用于手势导航机型。执行后需观察画面确认结果。

「电源」只在模拟器 Runner 探测到 XCTest 的非公开选择器 `pressLockButton` 时可用，Xcode 升级后可能变化。USB iPhone 未开放。按键只发送一次，唤醒后保留系统锁屏。锁屏期间应用树可能不可读。此键用 `include: []` 获取主屏尺寸和观察引用，派发前复核前台进程、屏幕、观察时效和写权。该观察不能用于点击、手势或文本输入。

## Host 调用

以专用测试应用中的按钮为例。操作完释放写权，使用新观察检查页面。

```ts
import { IOSDevice } from "@reinkit/host"

const device = new IOSDevice(udid)
const session = await device.openSession({
  permissions: ["ui.observe", "control"], required: ["ui.observe", "control"],
})
try {
  await session.acquireControl()
  try {
    const view = await session.observe({ surfaceId: "main" })
    const button = view.nodes?.find(n => n.name === "ReinKit button" && n.enabled)
    if (!button) throw new Error("Fixture button unavailable")
    const actionId = crypto.randomUUID()
    const first = await session.act({
      actionId, observationId: view.observationId,
      action: { type: "activate", target: { ref: button.ref } },
    })
    const receipt = first.status === "accepted"
      ? await session.wait({ actionId, timeoutMs: 8000 }) : first
    console.log(receipt.status)
  } finally {
    await session.releaseControl()
  }
} finally {
  await session.close()
}
```

仅观察和投屏可以单独开只读会话。

```ts
import { IOSDevice } from "@reinkit/host"

const device = new IOSDevice(udid) // 也可传入 IOSDevice.listDevices() 中明确选定的 serial
const permissions = ["ui.observe", "display.stream"] as const
const session = await device.openSession({
  permissions: [...permissions], required: [...permissions],
})
try {
  const tree = await session.observe({ surfaceId: "main" })
  console.log(tree.width, tree.height, tree.nodes?.length)
  const video = await session.openMedia({
    capability: "display.stream", surfaceId: "main",
    options: { codec: "avc1", quality: "medium" },
  })
  try {
    for await (const frame of video.frames) {
      console.log(video.format.codec, frame.frameSeq, frame.keyframe)
      break
    }
  } finally {
    await video.close()
  }
} finally {
  await session.close()
}
```

只读树时仅申请 `ui.observe` 即可，与已投屏的 Monitor 并行。只要求树、可选视频时，将 `required` 设为 `["ui.observe"]`，再查看 `describe().capabilities["display.stream"]` 的状态和原因。每台设备只允许一条视频订阅，第二个订阅返回 `MEDIA_BUSY`。模型仍使用 `bindTools(session)`，不暴露设备管理或驱动接口。

## 验证

`make check-ios` 构建原生程序并进行依赖边界、类型、格式和回环测试，无需设备。`make check` 包含 iOS 回环测试，在 Mac 上还会构建模拟器和无签名 iPhone 目标，并用本地模拟的 usbmuxd 验证 USB 与网络设备筛选、端口字节序和异常响应。回环通过真实 Host 与测试适配器间的 WebSocket 验证共享 hello 与帧字节样例、缺失权限、不兼容版本、敏感节点、前台切换、丢帧和回收。

- `make verify-ios-auto UDID="$UDID"` 从专用模拟器已开机、尚无 Runtime 的状态开始，验证列表去重、按需启动、原生窗口解码、测试页按钮点按和结果读回，移除卡片后验证 Runtime 回收和设备重新可选。
- `make verify-ios UDID="$UDID"` 仅在指定的 ReinKit 专用模拟器上运行。先验证「文件」和「设置」切换，再安装 [UIKit 测试应用](../tools/ios-fixture.swift)，通过 SDK 校验去重、节点激活、拖动、文本和 Home。切换前台应用后用旧观察提交动作，预期 Runner 拒绝并保持新前台。原生 Monitor 验证点击、长按、滑动、节点点按、过期引用拒绝、控件状态读回、MCP 独立授权、切档和重连。系统弹窗不会自动确认。
- 在模拟器上验证真机使用的采集实现时，先停止已有 Runtime，用 `REINKIT_RUNNER_VIDEO=1 make ios-start UDID="$UDID"` 启动，再执行上述验证。这覆盖 XCTest 取帧和编码，不覆盖物理 USB 或签名安装。
- `make verify-mixed SERIAL=emulator-5554 SECOND=emulator-5580 UDID="$UDID" IOS_INPUT=1` 验证混合设备墙、控制和重连。替换为本机专用模拟器编号。省略 `SECOND` 可只连一台 Android。省略 `IOS_INPUT` 不注入输入。
