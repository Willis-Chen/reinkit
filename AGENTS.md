# ReinKit

ReinKit 是跨端设备交互运行时。先读 [README](README.md)，按改动范围查 [设计索引](docs/README.md)。Android 通过 Shell Runtime 仲裁会话、动作和媒体，Companion 提供需要 App 身份和授权的能力。设备回归只在指定的 ReinKit 专用模拟器执行。默认用中文交流和写设计文档，代码标识符使用英文。

## 新能力的边界

遵循[项目目标与边界](docs/README.md#项目目标与边界)。新增能力应让任意 Agent 和测试框架按需使用，保持单次设备操作轻量、高效、可独立调用。ReinKit 提供设备交互能力和可核实的事实，任务规划、用例编排、业务断言和结果判定留给调用方。不要把记录或记忆设为操作设备的前提。

## 代码放在哪里

| 改动 | 归属 | 依赖方向 |
|---|---|---|
| 跨语言的兼容样例、协议约束 | `protocol/` | 由各端测试消费，不依赖具体语言 |
| 线上消息、观察、动作、回执的 TS 表达 | `packages/protocol/src` | 纯类型与纯函数，无 Node、ADB、MCP 或平台 SDK |
| 设备发现、部署、会话、控制与媒体接入 | `packages/host/src` | 依赖 protocol。平台细节放到对应 provider |
| Monitor 的选机、投屏、手势与音频会话 | `apps/monitor/service` | 应用私有 TS 工作区，唯一包依赖是 `@reinkit/host`。见[客户端设计](docs/16-monitor.md) |
| Monitor 的窗口、输入采集、播放与打包 | `apps/monitor/macos` | Swift 调用系统框架，通过本地管道连接同包内的 service |
| MCP、受限 REPL、模型适配 | `packages/agent/src` | 只依赖 host 的公开入口。设备权限由 Host 绑定 |
| 端侧会话、动作记录、调度规则 | `android/core` | 纯 Kotlin/JVM。无 Android 框架、Binder、网络或进程依赖 |
| 跨 UID 的内部接口 | `android/ipc` | 共享 AIDL 库，不依赖两个进程的实现 |
| 两进程共用的 Android Framework 适配与平台数据 | `android/platform` | 不依赖具体进程，调用方提供 Context 和权限身份 |
| shell 启动、装配、系统操作、媒体采集和分发 | `android/shell` | 依赖 core、ipc 和 platform |
| Android 组件、授权、输入法、音频和本机入口 | `android/companion` | 依赖 ipc 与 platform，不直接引用 shell |
| 项目检查、跨模块规则 | `tools/`、`android/build.gradle.kts` | 不进入发布产物 |

- 各模块只从公开入口引用同级包，禁止跨包相对路径和深层导入。需要跨层访问系统时，由消费方定义接口，在入口装配实现。
- 模块内部随实际需求区分业务规则、用例编排、外部适配和装配入口。无须为简单模块预建四层空目录。共享协议以外的代码先归具体使用方，有第二个使用者时再考虑提取。
- 可独立运行的应用按产品放在 `apps/<产品>/`。同一产品的原生端并列，后续 Windows 客户端加在 `apps/monitor/windows/`。平台之间共用的产品逻辑留在 `service/`，可跨产品复用的 SDK 能力归 `packages/`。禁止 SDK 反向依赖应用。
- Monitor 客户端仅通过 SDK 接入设备，不自行部署 Runtime、执行 ADB、拼装控制协议或读取设备凭据。设备墙按设备隔离会话，群控显式开启，单机放大保留其他设备的投屏。观看时不占写权，触控绑定当前连接、流与几何版本，音频显式授权。移除设备和退出先释放对应资源。
- Monitor 只订阅应用播放音。宿主机麦克风通过 Host SDK 的本地模拟器能力单独启停，默认关闭，切换、停止或退出时关闭本次开启的路由。禁止自动改用设备麦克风、扬声器或在普通回归中开启真实麦克风。设备测试的环境检查放在 `tools/`，不打包到 App。
- 新端新增 Host provider 和独立构建入口，先接通同一套协议样例，再扩充能力。扩展 Makefile 的分端命令与总检查，依赖规则跟随代码一起更新。禁止在模型适配器中选择平台驱动。
- 构建与测试必须能在干净检出后运行，不能依赖本机其他仓库、开发者绝对路径或未提交的私有资源。

## 改动前确认边界

- 区分 Agent 的工具接口、Host 与终端的线协议、Android 内部 Binder 接口。契约改动同步更新设计、两端实现及共享样例。只做兼容扩展，破坏性变更需要新协议版本和不兼容测试。不要手改生成代码。
- Android 兼容下限为 Android 8.0（API 26），统一在 `android/gradle/libs.versions.toml` 定义。新增高版本 API 时在平台适配处检查版本和授权，旧设备明确报告缺失能力。Shell 入口由 app_process 启动，不能只依赖 APK 安装时的版本检查。
- 实验室模式下，shell 统一仲裁写权和动作去重，APK 按用户授权提供能力。旧观察、旧控制权与不确定的写结果不得静默重放。远程控制与事件共用一条 WebSocket，音视频按轨独立订阅，详见[会话协议](docs/03-runtime-protocol.md)和[媒体设计](docs/07-media.md)。媒体通道不得接受设备输入。各端截图与投屏分别授权、独立实现。截图使用 `display.snapshot` 和端侧单帧 API，无论是否投屏，都不借用视频帧、不启停编码器、不回退到推流。禁止新增 JPEG 推流或 Device Owner 依赖。
- 模型输入不可信。设备管理、任意命令、原始凭证和 Host 文件系统不对 Agent 开放。日志与测试数据不收录真实凭证、用户输入、录音或完整屏幕。
- 工程骨架与真机结果分开报告。默认检查不连接设备，设备测试显式选择目标并说明实际测试范围。Android 一律按非 Root 验收，确认 ADB 与 Runtime 均为 shell UID 2000，Companion 使用独立应用 UID。禁止用 Root、关闭 SELinux 或改系统镜像绕过限制。

## 构建和验证

1. 首次运行 `make init`。工具链版本和本地覆盖见 [README](README.md)。
2. 改 TS 用 `make check-ts`，改 Android 用 `make check-android`。改桌面端用 `make check-macos`，Swift 用 `xcrun swift-format`。实际投屏用 `make verify-macos SERIAL=... SECOND=...`，只选两台已启动 Runtime 的专用模拟器。`INPUT=1` 会在两台打开测试页并验证单机与群控，`AX=1` 和 `MCP=1` 分别追加外部辅助功能和本机 MCP 操作，`make verify-wall SERIALS="..."` 会在显式指定的专用模拟器上验证动态画面和群控拖动，`AUDIO=1` 需手动确认授权。需要修复格式时用 `make fmt-ts` 或 `make fmt-android`，检查 diff，保留无关工作。
3. 改协议、跨端逻辑或构建规则时运行 `make check`。干净检出用 `make ci`。新增依赖先验证 `make architecture`。协议测试应覆盖成功、缺失和不兼容。修复缺陷时补能复现问题的测试。
4. 检查 lint 的实际输出，处理新增告警，禁止通过跳过任务、放宽规则或吞掉异常制造通过。缺少工具链时报告阻塞的具体阶段和已通过的检查。
5. 交付前检查 `git status --short` 和 `git diff --check`。不要提交缓存、签名材料、构建产物或本地路径。Gradle Wrapper 与 npm 锁文件随源码管理。
