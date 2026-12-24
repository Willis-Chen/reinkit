# 02　PC Host 与 TypeScript SDK

[总览](README.md) · [Agent 契约](01-agent-protocol.md) · [南向协议](03-runtime-protocol.md) · [类型草案](contracts.ts)

PC Host 在 Node.js 上管理一组可以被操作的目标。它为每次任务选定一个目标和权限范围，再把绑定好的 DeviceSession 交给调用方。**模型不需要认识 ADB、设备序列号、端口或进程。**

当前入口是 [AndroidDevice 和 AndroidSession](../packages/host/src/session.ts)。传入 AdbTransport 连接已部署的 Runtime。SDK 在租期约三分之一时续租，显式 `resume()` 轮换凭证，旧控制权和媒体订阅失效。重新获取控制权再观察，写入不会重发。原始管理对象只交给可信宿主。[IOSDevice](../packages/host/src/ios.ts) 通过指定 iOS 目标的本机 Runtime 打开会话，支持 UI 树、视频、手势和单独授权的文本输入。统一 TargetManager 仍是设计目标。

可信宿主用 [`AdbTransport.listDevices()`](../packages/host/src/android-adb.ts) 与 [`IOSDevice.discover()`](../packages/host/src/ios.ts) 分别枚举设备。每条明细包含 `{platform, serial, state, model?}`。按 `platform` 选择对应的提供方，Android 连接使用 `targetId` 区分不同来源的同名设备，iOS 使用完整的 `serial`。仅 `state === "device"` 可供选择。

| platform | serial | 发现范围 |
|---|---|---|
| `android` | ADB 序列号 | ADB 传输，含 `offline` 和 `unauthorized`，不检查 Runtime |
| `ios` | `ios:<UDID>` | 已开机的本地 iOS 模拟器或当前用户已发布的 iOS Runtime |

`IOSDevice.discover()` 通过 `simctl` 查询可用且已开机的 iOS 模拟器，按 UDID 合并已就绪的 Runtime。尚需启动的模拟器标记 `needsRuntime: true`。仅需已就绪目标时调用 `IOSDevice.listDevices()`，它只读当前用户的连接目录。

显式选择序列号后再打开会话验证能力。`openSession(options)` 默认仅连接已就绪的 Runtime。可信宿主可向 `openSession(options, { entry, signal })` 传入随包提供的 iOS Runtime 入口和取消信号，允许 SDK 按需启动指定模拟器。USB 设备始终要求手动启动。入口路径和设备授权只由宿主提供，见 [macOS 客户端](16-monitor.md)。

### Android 设备源

可信宿主用 [`AdbTransport.listDevices(source?)`](../packages/host/src/android-adb.ts) 获取一次快照，用 `watchDevices(source, signal)` 订阅一个源，或用 `AdbDiscovery` 管理多源。设备包含 `{platform, targetId, serial, state, model?}`。跨源选择用 `targetId`，保留原始 `serial` 供设备内 Runtime 校验。仅 `device` 可选，`offline` 和 `unauthorized` 分开显示。枚举不读取 Runtime 凭据、不安装或唤醒应用。

| 来源 | 发现方式 | 传给 AdbTransport 和部署工具 SERIAL 的目标 |
|---|---|---|
| 默认本机 `adb://127.0.0.1:5037` | ADB Server 的 `host:devices-l` 或 `host:track-devices-l` | `emulator-5554` |
| 自定义 `adb://192.0.2.1:5038` | 同上，每个服务独立订阅和重连 | `adb://192.0.2.1:5038/emulator-5554` |
| 直连 `adbd://192.0.2.2:5555` | 和 adbd 直接建立 TCP 连接，处理 CNXN 和 AUTH，连接断开时标记离线 | `adbd://192.0.2.2:5555` |

```ts
import { type AdbDevice, AdbDiscovery, AdbTransport, AndroidDevice } from "@reinkit/host"

const bySource = new Map<string, AdbDevice[]>()
const discovery = new AdbDiscovery(({ source, devices, failed }) => {
  // 用本次快照替换该源的列表，其他源保持不变。
  bySource.set(source, devices)
  if (failed) console.warn("设备源不可达", source)
})
discovery.setSources(["adb://192.0.2.1:5038", "adbd://192.0.2.2:5555"])
// 操作员选机后，用对应条目的完整 targetId 建立会话。
function deviceFor(selected: AdbDevice) {
  if (selected.state !== "device") throw new Error("设备不可用")
  return new AndroidDevice(new AdbTransport(selected.targetId))
}
// 停止发现时释放订阅，已打开的会话仍须独立关闭。
// discovery.close()
```

`setSources` 传入所有附加源，空数组只保留默认源。设备发现失败仅重试该源，不重放会话或动作。直连地址是采用 ADB TCP 协议的设备端口，IPv6 地址加方括号。若设备要求授权，使用已有的 `~/.android/adbkey`，不会自动生成密钥或执行无线调试配对。裸 `host:port` 仍表示本地 Server 上已登记的序列号，显式 `adbd://` 才会直连。两种源都应在可信网络使用。

Server 路径先用 `host:transport:<serial>` 选设备。直连路径在同一条 TCP 连接上复用多个 ADB 通道，不向本机 Server 发起 `host:connect`。Host 在本机回环端口接收 WebSocket 和文件请求，每条连接单独打开到选定设备的 `localabstract` 通道，避免依赖远程 Server 的本地转发端口。反向转发到本机服务限本机 Server 或直连设备。部署工具通过同一来源执行 Shell 和 SYNC，操作员需显式运行 `make runtime-start SERIAL=...`。Runtime 启动时绑定序列号，切换接入方式导致序列号改变时，须显式以新目标重新启动 Runtime，Host 不会自动改绑。

可信部署器可调用 `startAndroidShell(transport, { shellApk })` 仅准备 Shell。可选的 `installAndroidCompanion(transport, apk, options)` 独立走 ADB 安装通道，默认跳过已安装的包，只有显式指定 `replace` 才更新。云设备传入 `hardwareSerial` 和当前连接的 `signal`，在临时地址上重新校验设备。若取消时系统安装器已收到完整包，结果可能不确定，调用方应查询实际状态，避免自动重放。两个部署接口均不向模型工具开放。

可信宿主可对已选中的本机 Android Emulator 调用 `await transport.emulatorMicrophone()`。SDK 仅探测模拟器控制台对启停命令的支持。真机、配置了外部 ADB 地址或缺少任一命令时返回 `undefined`。探测通信异常由调用方处理。显式开启用 `await mic.setEnabled(true)`，退出时用 `await mic.setEnabled(false)`。这项操作作用于整台模拟器，不创建 Runtime 音频轨，不暴露给 Agent。相关授权与限制见[桌面客户端](16-monitor.md)。

### 宿主机数据目录

ReinKit 自己管理的本机数据统一放在当前用户的 `~/.reinkit/`。新增功能按用途选择目录，不在启动时创建整棵目录树。下面的路径均相对于这个根目录。

| 目录 | 内容与生命周期 |
|---|---|
| `config/` | 用户设置。Monitor 在 `adb-sources.json` 中保存额外的 ADB 地址，不保存 HDC 会话地址或控制授权 |
| `plugins/` | 每个外置插件的安装目录为 `<id>/`，独立管理 npm 依赖。清理缓存时保留 |
| `logs/` | 为按需启用的诊断日志预留。不得写入凭据、用户输入、录音或完整屏幕 |
| `files/` | 为用户明确要求 ReinKit 保留的文件预留。清缓存时须保留 |
| `cache/` | `ffmpeg/` 是按摘要验证的投屏编码器，`ios/` 是可重建的模拟器 Runner，`harmony/` 包含导入的驱动和配套绑定。清理鸿蒙缓存后需要重新导入并准备驱动 |
| `run/` | MCP 套接字、`web/` 中的浏览器共享套接字和每次运行的 iOS Runner 临时结果。由所属进程在结束时回收 |
| `ios/` | 兼容现有按 UDID 发布的 iOS 连接描述，含会话凭据，随 Runtime 退出回收 |

TypeScript 宿主使用 [`reinkitDirectory`](../packages/host/src/storage.ts)。例如 `reinkitDirectory("files")` 只解析并检查路径，`reinkitDirectory("files", { create: true })` 在写入前创建目录。只接受固定类别。POSIX 下目录归当前用户所有，创建权限为 `0700`，配置和凭据文件为 `0600`。拒绝跟随目录符号链接或使用其他用户可访问的目录，遇到权限问题保留原文件。Agent 工具不提供宿主文件系统入口。

升级后，Monitor 首次读取旧版应用偏好时先写入新文件，成功后再移除旧的 `adbSources` 键。请让 MCP 服务与 stdio 转接进程使用同一版本并重新启动，旧套接字不会迁移。iOS 缓存按需重建，旧缓存不自动删除。已有鸿蒙离线部署见[驱动准备](18-harmony.md)。

用户显式选择的导入、导出路径，开发检出的构建产物，操作系统的进程互斥锁，ADB、Xcode 和第三方 MCP 客户端各自维护的文件仍由原所有者管理。设备端的目录不受本机路径调整影响。

### 外置插件 v1

可信宿主通过 `@reinkit/host` 管理本机插件。Agent 和 MCP 无权安装、启停或移除插件。v1 支持 `cloudProvider`，其 npm 包的 `package.json` 示例如下。

```json
{
  "name": "@example/cloud",
  "version": "1.0.0",
  "type": "module",
  "reinkit": {
    "apiVersion": 1,
    "id": "example-cloud",
    "cloudProvider": "./lib/index.mjs"
  }
}
```

`apiVersion` 必须为数字 1，`id` 必须匹配 `/^[a-z0-9][a-z0-9-]{0,63}$/`。ESM 入口导出 `createProvider()`，返回实现 [CloudProvider](../packages/host/src/cloud.ts) 的对象。入口是包内相对路径，只接受 `.mjs` 或 `.js`。安装和加载均拒绝 `..`、安装目录重定向、指向包外的符号链接和不兼容版本。入口在加载时才执行，插件与宿主拥有相同权限。

| Host 接口 | 行为 |
|---|---|
| `listPlugins(): InstalledPlugin[]` | 只读本机配置，缺失时返回空数组 |
| `installPlugin(spec, { registry?, disabled? }?): Promise<InstalledPlugin>` | 按 npm 规格、目录或本地 TGZ 暂存安装。新插件默认启用，重装保留启用状态 |
| `updatePlugins(id?): Promise<InstalledPlugin[]>` | 按记录的来源更新指定插件或全部插件，拒绝更新过程中改变 ID |
| `setPluginEnabled(id, enabled): InstalledPlugin`、`removePlugin(id): void` | 启用前复核入口并拒绝冲突。移除时删除对应目录与配置项 |
| `hasBundledCloudProvider(entry: URL): boolean` | 检查本地随包入口是否存在，不执行模块 |
| `loadConfiguredCloudProvider(bundledEntry?: URL, options?: { retainFiles?: boolean })` | 优先使用存在的随包入口，否则复核唯一启用的插件。异步返回 `CloudProvider` 或 `undefined`，冲突或校验失败时抛错 |
| `resolveCloudArtifacts(serviceDir: URL): URL` | 根据与 service 同级的 `android/shell.apk` 是否存在，选择 `android/` 或 `runtime/` |

`config/plugins.json` 以 `0600` 原子写入，示例如下。未指定仓库时省略 `registry`。本地包的 `source` 使用 `local` 保存绝对路径，代替 `spec`。

```json
{
  "version": 1,
  "plugins": {
    "example-cloud": {
      "id": "example-cloud",
      "package": "@example/cloud",
      "version": "1.0.0",
      "apiVersion": 1,
      "capabilities": ["cloudProvider"],
      "entry": "node_modules/@example/cloud/lib/index.mjs",
      "enabled": true,
      "source": { "spec": "@example/cloud@latest", "registry": "https://registry.example.org/" },
      "installedAt": "2026-01-01T00:00:00.000Z"
    }
  }
}
```

Host 在私有 `plugins/` 下创建独立暂存目录，禁用 npm 安装脚本、命令链接、审计、捐赠提示及开发依赖，本地目录按包复制。每次校验通过后，将依赖树移入 `plugins/<id>/`，用原子重命名切换该目录内的 `node_modules` 链接。配置发布失败时恢复原链接。配置中的 `entry` 相对该 ID 目录，加载时与已安装清单核对，解析后的真实路径还必须位于插件包内。显式加载随包模块的 `loadCloudProvider(entry: URL)` 仍可单独使用。

同时管理安装与云会话的 Monitor 会传入 `retainFiles: true`。在同一 Host 进程中，更新或移除仍在使用的插件会立即保存配置，旧版本文件延后到提供方 `close()` 时清理。该保护只覆盖进程内操作，详见 [Monitor 插件设置](16-monitor.md#设置--插件)。

## 1. 谁拥有哪一份状态

| 问题 | 权威方 | 其他层能做什么 |
|---|---|---|
| 用户允许任务碰哪些设备、看哪些内容、操作到哪一步 | Agent 宿主和 PC 管理层 | 通过会话申请更小的范围，端侧可继续收紧 |
| 这条连接现在通往哪台设备、哪个 Runtime 实例 | Host 的目标目录与握手结果 | 别名和设备指纹不匹配时阻断，不能自动改连下一台 |
| 哪个客户端此刻可写、哪个窗口仍有效、动作有没有下发 | 终端 Runtime | PC 缓存用于显示，提交时由终端再校验 |
| 任务是否达到业务目的 | Agent 或测试系统 | Runtime 只回报可观察证据，如焦点、窗口或指定条件的变化 |

Host 退出后，手机本机会话仍由终端管理。多个 Host 或多个 stdio MCP 进程也无须共享一个进程内互斥锁。物理设备的单写约束必须在终端兑现。

## 2. 管理层模块

```mermaid
flowchart TD
  Client["本地 MCP 插件 / Responses API 宿主 / TS 程序"] --> SDK["会话门面 DeviceSession"]
  Operator["授权宿主 / CLI"] --> Manager["TargetManager"]
  Manager --> Catalog["目标目录与选择规则"]
  Manager --> Provider["平台驱动 TargetProvider"]
  Provider --> A["Android · ADB 部署与隧道"]
  Provider --> I["iOS · 本机 Runtime"]
  I --> Link
  Provider --> B["Browser · Playwright"]
  Provider -.-> Desktop["后续 · Desktop"]
  A --> Link["控制 WS 与协议协商"]
  SDK --> B
  SDK --> Link
  Link --> Events["事件同步与动作记录"]
  Link --> Stream["独立媒体 WS 与大对象下载"]
```

可信管理模块可复用同一套 TS 库。stdio MCP Server 作为薄入口启动，日志只写 stderr。无需先部署常驻 PC 服务。将来需要跨应用共享解码或连接时，再把 Host 封装成独立服务。

| 模块 | 最小职责 | 不向上暴露 |
|---|---|---|
| TargetManager | 枚举、监听插拔、维护目标身份和别名，按明确条件筛选 | 系统序列号、调试地址、账号和密钥 |
| TargetProvider | 每个平台实现 discover、ensureReady、connect、dispose。负责平台生命周期和传输 | 安装脚本、端口、shell、浏览器调试句柄 |
| RuntimeClient | 协议协商、会话开关、续租、并发请求、事件补齐、结果查询 | 实例代次、凭证、重连状态机 |
| DeviceSession | 只暴露授权后能力，验证参数，关联观察与动作，将流交给获准的消费者 | 任意系统命令、未授权流、内部 Provider |
| Agent 适配器 | 工具声明、原生模型动作映射、图片转换、工具调用 ID 去重 | 设备启动和平台操作细节 |
| Media | 验证流格式，按轨收包，向获准的消费者分发编码帧，按需解码 | 视频不经 MCP 文本通道，不阻塞停止请求 |

### Codex 插件的执行边界

- 受信 Host 持有 ADB、凭证、原始设备连接和动作账本映射。REPL 在隔离的执行环境中运行，按客户端和会话分区，只暴露受限设备代理和输出函数。不得默认开放任意文件、宿主网络、子进程、动态模块加载或其他设备。隔离条件未满足时使用结构化工具。
- JS 调用之间可以保留变量和订阅引用。授权、最新状态和输入仲裁仍由终端决定。媒体在 Host 持续消费，模型按需取最新可关联的观察。长视频不会因 REPL 常驻自动送入模型。
- 提案中的 js_reset 清理当前 JS 上下文、由其创建的订阅与控制租约。回合结束或中断时停止本轮未完成的编排、释放写权，并标记已派发但未确认的动作。宿主退出由终端租约兜底。不得关闭其他客户端的会话。具体行为需要接入试验验证。

### 目标模型

- **Target** 是可独立寻址和授权的执行环境。首版为一台 Android 设备。[桌面 Web](19-web.md) 对应一套浏览器上下文，可限定到单页。后续可支持桌面登录会话。
- **Surface** 是一次观察或输入所指的可见区域。同一 Target 可以有多个 Surface。首版只承诺默认屏幕。浏览器页面属于 Surface，切标签页无需换物理设备。
- **控制域**由终端按真实共享的输入资源确定。两个窗口共用一套系统焦点时不能各自取得独占控制权。浏览器能隔离的上下文可分别授权。
- **能力**有两层。目录中的粗粒度能力帮助选设备，会话内 describe() 返回实际探测值与用户许可的交集。没有鉴权前不披露敏感应用或屏幕元数据。

把平台、环境和交互方式分开。Windows 是 OS，Desktop 是交互环境。运行在 Windows 上的浏览器可以按 browser 目标接入；若同时允许桌面点击该浏览器，须共享控制域或禁止并发写入。

## 3. 一个完整调用

示例与 [contracts.ts](contracts.ts) 的类型草案配套。示例身份、设备别名与权限由宿主配置，使用者只获得已绑定会话。

```ts
const device = await host.ensureReady("lab-01")
const session = await device.openSession({
  permissions: ["display.snapshot", "ui.observe", "control"],
  required: ["ui.observe", "input.touch"]
})
try {
  await session.acquireControl()
  const obs = await session.observe({ surfaceId: "main" })
  const field = obs.nodes?.find(n => n.role === "editable" && n.name === "搜索")
  if (!field) throw new Error("找不到搜索框")
  const receipt = await session.act({
    actionId: session.nextActionId(), // 每个新意图只分配一次
    observationId: obs.observationId,
    action: { type: "tap", target: { ref: field.ref } },
    expect: { type: "focused", role: "editable" }
  })
  return receipt.status === "accepted" || receipt.status === "dispatched"
    ? await session.wait({ actionId: receipt.actionId, timeoutMs: 1500 })
    : receipt
} finally {
  await session.close()
}
```

模型侧的五个工具只拿会话的观察和动作子集。选择目标、部署、授予控制和打开原始录音流属于宿主操作。Agent 若需要实时视频，由宿主调用 openMedia，送给支持视频的模型或采样器。只有截图能力的宿主同样能工作。

### 媒体交付与连接归属

同一 AndroidSession 的指针、AX 及其他写入共享动作序号。切流、撤权和显式 resume 均不重置计数。使用此分配器时，请勿自行构造 `rk.seq.` 前缀的 ID。详见[动作去重规则](03-runtime-protocol.md)。

Android 和 iOS 的 `RuntimeSession.actAndWait(intent, timeoutMs)` 在派发前监听当前会话的 `action.changed`。收到 `accepted` 后按动作 ID 等待结果，通知超时只查询一次记录，连接中断不会重新派发。常规 `act` 和 `wait` 仍可独立使用。

人工投屏触控可根据 `input.touch.constraints.streamObservation` 使用[绑定流的观察](03-runtime-protocol.md#数据面兼容和流量控制)。该选项只在 DeviceSession 提供，控件点击和编辑动作仍需读取节点。

AndroidDevice.openSession 默认订阅逐帧的 `observation.available`。只使用显式观察的客户端可传入 `frameObservations: false`。此选项仅影响 SDK 的事件订阅，恢复会话沿用原值。视频和撤权事件不受影响。

DeviceSession 隐藏连接数量。RuntimeClient 管理控制 WS，媒体模块在 media.open 获准后独立建立视频或音频 WS。单张截图由 `observe({surfaceId:"main",include:["nodes","image"]})` 返回节点与 `image.blobId`，再用 `session.readBlob(blobId)` 读取一次原始 PNG。Host 的 `captureView(session, signal, region?)` 会核对前后观察、处理局部图、返回图片尺寸和坐标映射。两种调用都不订阅视频。SDK 绝不把绑定凭证或转发端口交给模型。TS 进程内直接调用 SDK，本地 MCP 继续使用 stdio。

[媒体设计](07-media.md)中的 frames 迭代器已由 RuntimeClient.openMedia 实现，包含 frameSeq、ptsUs 和关键帧标志。相同授权与格式下，Host 可将同一订阅分给渲染器、录制器和模型采样器。每个分支独立限流。浏览器播放后续由 Host 网关提供 WebRTC，手机本机客户端直接走 Binder 和 FD。

Android 应用播放音可通过 `session.openMedia(request, { livePlayback: true })` 启用实时播放队列。第二个参数留在 Host，仅对 `audio.playback` 的 PCM 生效。队列最多保留最近 8 包，丢弃旧包后下一次读取标记 `discontinuity`。连续超过 250 包无人读取时关闭该订阅。录制应使用默认模式，避免主动跳帧。

## 4. Android 接入顺序

1. 通过[设备源](#android-设备源)的 ADB Server 列表或 adbd 握手识别授权状态。按目标显式选设备，遇到 unauthorized、offline 或多个候选就返回对应原因。绝不取列表第一台代替请求目标。
2. 同一 Host 内对同一目标合并并发 ensureReady。优先探测已有实例，版本兼容则复用。只有被授权的部署器能安装或升级。升级前排空会话，保存可回退的已验证版本，不能在任务中静默替换。
3. 建立 ADB 转发入口，认证控制 WS，执行 hello 并核对目标身份、runtimeId 和协议。多个 Host 的启动竞争仍由手机单实例规则收敛。ADB 可用与 Runtime 可用分开报告。
4. 打开会话。缺少 required 则说明具体缺项并清理未完成的会话。可选部分如音频仍在等用户授权时可以继续看画面。
5. 按需申请控制、订阅事件和媒体。使用 Promise 返回请求结果，AsyncIterable 接收事件和媒体。AbortSignal 只结束本地等待。若要停手，显式发送 cancel 并查询结果。
6. 关闭会话时按顺序撤销写权限、终止订阅、释放 Host 自己创建的隧道和引用。不得因一个调用者退出而关闭共享 Runtime、ADB 服务或本机其他客户端。

## 5. 后续端怎样加入

| 目标 | 新增的平台适配 | 共用规则 | 不能强求 |
|---|---|---|---|
| Android，首期 | ADB Bootstrap、设备端 shell + APK、WS 控制与按轨收流 | 目标、会话、事件、控制权、观察与动作回执 | 普通 APK 拥有 shell 权限 |
| [iOS 初版](17-ios.md) | XCTest Runner、CoreSimulator、VideoToolbox | 会话、UI 观察、手势与媒体轨 | 音频、连续触点和多指手势 |
| [HarmonyOS](18-harmony.md) | HDC 设备源、UITest、Host 侧适配服务和可选视频驱动 | 目标、会话、控制权、观察、动作回执和媒体订阅 | 设备预装投屏驱动、远程 HDC 代理自动回收转发 |
| [Browser](19-web.md) | Host 通过 Playwright 管理隔离浏览器或借用已有页面和上下文 | surfaceId、节点 ref、动作追踪和观察版本 | APK、ADB 或固定屏幕坐标 |
| Windows 与其他 Desktop，后续 | 按登录会话提供窗口、输入、采集与辅助功能后端，例如 [Windows UI Automation](https://learn.microsoft.com/en-us/windows/win32/winauto/entry-uiauto-win32) | Surface 版本、焦点、控制域与接管 | 所有应用均提供可读节点，所有显示器共用一个缩放比 |

若目标无法安装自有进程，可由靠近执行环境的适配服务承担逻辑 Runtime，并把通用操作映射到平台接口。每个新端先通过[一致性测试](06-harness.md)，再公开可用能力。禁止在 Agent 适配器内部散布按平台名称选择驱动的分支。

## 6. 故障演练

- 同一任务绑定两台设备，A 掉线时 B 的观察流和控制权不得改变。相同的 actionId 在不同会话中互不查见。
- 设备重连后 runtimeId 改变，所有旧观察和控制权作废。若实例未变，按[连接恢复规则](03-runtime-protocol.md)查旧动作。禁止把未决输入换新 ID 再发。
- 慢消费者只能拖慢自己的队列。二进制解析使用有界缓冲；图像解码移到独立工作线程或原生解码器。记录事件积压与取消延迟。
- PC 模拟不受信任的 MCP 参数、伪造的其他目标 ID 和旧控制权版本。Host 和终端分别拒绝，并确认无实际输入。
