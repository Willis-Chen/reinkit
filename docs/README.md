# 面向任意 Agent 和测试框架的跨端设备 Harness

2026-12-18 · v0.1 设计提案 · Android 实验室设备与 iOS 投屏控制

## 项目目标与边界

ReinKit 为测试和研发提供通用、轻量、高效的 GUI 操作能力。通过 MCP、桌面端或 SDK 操作设备时，调用方都应能在授权范围内观察界面、执行动作、核实效果，并在结果不确定时安全停手。

- **保持通用**，允许调用方沿用自己的模型、测试框架和工作流程。ReinKit 不设计 GUI 测试框架。任务规划、用例编排、业务断言和最终结论由调用方负责。
- **保持轻量**，让单次设备操作可以独立完成。调用方无需先定义任务或用例，也无需开启记录或记忆。
- **减少重复观察和不必要的交互往返**，让多台设备在长时间并发运行时仍能流畅响应。单台设备的卡顿或故障不应拖慢其他设备或妨碍停止操作。

**交互记录**应帮助调用方把设备操作关联到自己的用例或调试过程，分清哪些动作已经派发、哪些效果已经观察到、哪些结果仍缺少证据。

**GUI 记忆**应帮助 Agent 复用经验证的操作经验，减少在常用应用中的重复探索。是否保存和采用经验由调用方决定，历史经验不能代替当前观察或扩大权限。

待评审的[功能提案](features/README.md)分别讨论[交互记录](features/interaction-recording.md)和 [GUI 记忆](features/gui-memory.md)，包括接入方式、备选方案和验证计划。

## 设备会话

**交给 Agent 的是一个已经选好目标、限定权限的 DeviceSession。** Agent 可以看屏幕、引用可交互元素、提交意图，再用同一个动作 ID 等待或中断。宿主可以同时给实时模型送视频、让人投屏接管。手机本机 App 也能调用同一设备会话语义。

本目录同时记录目标架构和已落地的 Android 能力，字段和实现选择以本目录为准。运行入口见[项目 README](../README.md)，执行证据见[多版本回归](15-compatibility.md)。

**已交付的桌面入口。** [Monitor](16-monitor.md) 支持设备墙、单机放大和群控，并把可见 Android 节点接入 macOS AX 树。用户可另行启动多设备 MCP，按客户端和目标区分会话。

**可编程接入。** 独立 stdio 的 [MCP](19-mcp.md#连续操作和-js) 可选结构化序列和受限 QuickJS。脚本可跨调用保存 JSON 数据、依据观察选择后续操作。Monitor 保留原工具集。直接集成 Responses API 的模型动作桥接仍为设计。

## 先看一次操作怎样穿过三层

```mermaid
flowchart TB
  subgraph outside["Agent 对外契约"]
    P["Codex 插件 · 本地 MCP"] --> J["持久 JS REPL · 受限 SDK"]
    M["结构化 MCP · 设备接入与五个会话操作"]
    C["Responses API · 动作和截图"]
    V["视频 Agent / 桌面投屏 · SDK"]
  end
  subgraph pc["PC 管理层 · TypeScript / Node.js"]
    F["DeviceSession · 同一组观察、动作和结果"]
    T["TargetManager · 发现、授权、部署和恢复"]
    L["RuntimeClient · 协商、事件、媒体"]
    F --> L
    T --> L
  end
  J --> F
  M --> F
  C --> F
  V <--> F
  subgraph endpoint["终端 Runtime · Android 首发"]
    R["shell 主进程 · 会话、控制权、动作记录"]
    A["Companion APK · 输入法、授权音频、本机入口"]
    S["采集、编码与按轨分发"]
    R <-->|Binder| A
    R --> S
    A -->|授权音频 FD| S
  end
  L <-->|控制 WS · JSON-RPC 和事件| R
  S -->|独立媒体 WS · 每轨一条| L
  K["本机 App · Kotlin SDK"] <-->|受限 Binder| A
  S -->|只读 FD| K
  L <--> I["iOS 模拟器 · XCTest 与 VideoToolbox"]
  F --> W["Browser Provider · Playwright 上下文与标签页"]
  L -.-> X["后续 · Windows 和其他桌面适配器"]
```

例如让 Agent 点搜索框并输入“杭州”。宿主事先选好 lab-01 并授予必要权限。三层之间不要求模型理解设备进程和传输细节。

| 时刻 | Agent 看见或提交 | PC Host 做什么 | 终端负责什么 |
|---|---|---|---|
| 打开任务 | 可用动作和观察范围 | 选择目标、启动或复用实例、按需取得写权 | 实例 r1 建立 s1，分配控制代次 4 |
| 观察 | 一张图和搜索框引用 n7，来自 o41 | 按模型能力交付图片和节点摘要 | 绑定窗口、几何版本和该次观察的引用 |
| 点击 | 在 o41 点击 n7，期待输入框聚焦 | 为意图分配 a7，补齐会话和控制权 | 去重并复核目标，派发一次，复查焦点 |
| 反馈 | a7 达到 matched，新观察 o42 | 关联工具调用，按协议返回结果 | 保存结果，异步推送，回执丢失可查 |
| 输入 | 获准后从 o43 提交 a8 | 校验该任务可输入，禁止重复发送 | shell 复核焦点，APK 输入法提交，结果未知时停手 |
| 持续变化 | 模型思考期间可继续看视频 | 按订阅者预算采样 | 遇窗口变化或人工接管，阻止过期输入 |

**真正需要共用的只有语义与规则。** 一个端可以只提供图像，另一个端可以提供节点和语义激活。模型看到的工具随已授权能力变化。PC 和手机不会共享同一份写权限，最终仲裁在终端。

## 设计决策与阅读路径

| 要回答的问题 | 关键决策 | 详细说明 |
|---|---|---|
| 如何让现有 Coding Agent 搜索或分机操作 | 安装与加载、单步与连续操作选择、纯视觉和分机核对 | [21 ReinKit GUI Skill](21-gui-skill.md) |
| 如何用 MCP 操作设备 | 授权设备、连接、观察与截图、动作和回执 | [19 GUI MCP 与验证](19-mcp.md) · [20 三端能力矩阵](20-mcp-matrix.md) |
| Agent 具体拿到什么 | Codex 插件优先评估本地 MCP + 持久 JS REPL。五个会话操作也可映射为结构化工具 | [01 对外协议与完整样例](01-agent-protocol.md) |
| 多台设备与不同平台谁管 | TypeScript 管理目标、部署、适配、恢复。模型仅可指定宿主预先共享的目标 | [02 PC Host](02-host-sdk.md) |
| 新终端怎样接入 | 每远程会话一条控制 WS，JSON-RPC 请求和事件复用，媒体按需另开 | [03 Host 与 Runtime 线协议](03-runtime-protocol.md) |
| Shell 与 App 如何组成一个服务 | shell 持有状态，App 按实际授权注册，Binder 双向调用。原始录屏可独立工作 | [04 Android 进程与能力](04-android-runtime.md) |
| 非 Root 设备怎样支持声音 | 播放音和麦克风由 APK 分开采集。支持设备播放，跨应用麦克风注入报告不支持 | [05 音频与媒体](05-audio.md) |
| 距离可运行、可验证的 Harness 还缺多少 | 目标隔离、幂等、恢复、证据、清理、健康度，分别验证 | [06 缺口与验收](06-harness.md) |
| 推流对外交付什么 | TS 宿主订阅编码帧，本机 App 用 FD，浏览器后续由 Host 提供 WebRTC | [07 实时媒体](07-media.md) |
| 如何安装和发布 ReinKit | 全局 CLI、桌面应用、项目 SDK 和分发验证 | [20 安装与发布](20-distribution.md) |
| 桌面应用如何分层、怎样在 Mac 上验证 | Monitor 按产品组织目录，TS 调用 SDK，原生端负责画面、触控和声音 | [16 桌面客户端](16-monitor.md) |
| 设备墙的性能如何复测 | 动态送显、交互时延、混合负载和资源趋势 | [设备墙性能实测](17-performance.md) |
| iOS 模拟器如何与 Android 同屏 | 自研 XCTest Runner 读树并执行手势，VideoToolbox 编码视频，Monitor 按平台区分权限 | [17 iOS 模拟器](17-ios.md) |
| 桌面 Web 如何接入 | 托管浏览器、借用 Page 或 Context、stdio MCP、Monitor 共享与人工接管、多引擎验证 | [19 桌面 Web](19-web.md) |
| 鸿蒙如何接入，设备没有预装驱动怎么办 | 本地和远程 HDC、网络连接、官方驱动准备、会话隔离与验收 | [18 HarmonyOS 接入与建设方案](18-harmony.md) |
| 关键字段怎样对应 | AgentTools、DeviceSession、TargetManager 和线协议样例共享类型 | [contracts.ts](contracts.ts) |

## Android 实现索引

[设备与系统设置](08-device.md) · [无障碍与编辑器](09-ui.md) · [应用](10-application.md) · [网络](11-network.md) · [文件](12-files.md) · [诊断](13-diagnostics.md) · [输入与回执](14-input.md) · [兼容性](15-compatibility.md)

## 首期边界

- **传输选择**。单会话下，控制、投屏、带声音投屏分别维持 1、2、3 条 WS。视频首选 H.264，音频首选 AAC-LC。macOS Monitor 按需为声音单开会话，开启后共 4 条 WS，使用 PCM 监听。PC 无 Python 运行依赖。
- **明确限制**。首期用户 0，可枚举多屏并按屏订阅。手机本机客户端仍为设计目标。App 不依赖设备所有者授权。USB 拔线可否继续、ROM 能否完成 Binder 引导、音画能否严格对时都要真机验证。启动和重启恢复需要具备权限的部署器。
- **iOS 初版**。XCTest Runner 支持前台节点、视频和控制。设备回归仅覆盖专用模拟器，另保留可选的 USB iPhone 接入入口。详见 [17 iOS](17-ios.md)。
- **暂不交付** 以桌面操作系统为被控目标的后端，公网网关，通用音频注入，或模型规划器。通过模拟目标验证共用接口，避免在 Android 首版提前承担全部兼容成本。
- **第一项实验**。让 TS 和 Kotlin 两个客户端连接同一台设备，先让一方投屏、另一方写入，再触发手动接管、断线和 APK 重建。用测试 App 的实际计数验证没有重复操作，并验证仅撤销音频时画面和控制仍能工作。

## 文档校验

[协议实现和验证入口](../protocol/README.md)覆盖消息校验、Host 传输及跨语言样例。媒体订阅使用 [07](07-media.md) 的 frames 迭代器。实际类型定义见 [protocol](../packages/protocol/src/index.ts) 和 [host](../packages/host/src/index.ts)。在 ReinKit 仓库根目录执行 `make check-ts`。Android 由授权 ADB 部署，按会话权限和控制代次检查操作。厂商真机仍需验收。
