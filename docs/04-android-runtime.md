# 04 Android 终端 Runtime

首版面向已授权 ADB 的 Android 8.0（API 26）及以上非 Root 实验室手机，限定用户 0，支持默认屏和系统提供的附加显示屏。**shell 主进程管理设备，Companion APK 管理需要 App 身份的 Android 组件。** PC 通过 TS SDK 访问设备。手机本机客户端 SDK 尚未交付。冷启动需要授权部署器。

下节列出当前可运行的功能，其余章节描述目标设计。

### 当前可运行的范围

1. [部署工具](../tools/android-runtime.mjs)限定非 Root ADB 与用户 0。先把 Shell APK 作为只读 DEX 容器推到设备，启动独立的 [Main](../android/shell/src/main/kotlin/dev/reinkit/shell/Main.kt)。文件锁保证单实例。关闭 Host 或撤掉转发不结束 Shell。设备重启、Shell 退出后需授权部署器重新启动，不承诺断电自启或所有 ROM 拔线存活。
   `runtime-start` 和 `runtime-restart` 只等待 Shell。没有 Companion 时，`android.companion` 返回 `unavailable`、`app_missing`，不消耗 Binder 故障重试预算。Shell 在独立工作线程检查包是否已出现。可以稍后执行 `make runtime-companion SERIAL=...` 单独安装。安装成功后，原 Shell 核验身份和版本，再注册新实例。拒绝安装、等待确认或缺少 App 都不应关闭已有视频和基础输入会话。
2. Shell 在私有目录写入 PID、随机 abstract socket 名和实例凭证。Host 临时转发到本机端口，通过 Bearer 鉴权建立控制 WS。设备仅接受 shell UID 连接。空权限会话允许查询 `android.companion` 和显示屏元数据，其他能力按会话授权。凭证信任整个已授权 ADB 环境，不能隔离共用同一 shell 身份的管理者。
3. [AndroidProvider](../android/shell/src/main/kotlin/dev/reinkit/shell/AndroidProvider.kt)校验包、签名、用户、UID 及两端 APK 的 versionCode 和 versionName。API 28 起比较当前签名，版本对照 Shell 自身构建信息。部分系统在 app_process 下对可读的 APK 也会返回空的归档信息。仅当归档信息为空且系统为 API 30 及以上时，尝试调用系统 APK 签名验证器核验完整包，要求至少 v2 签名。验证接口缺失、验签失败或签名数量异常时报告 `signer_unavailable`，两端签名不同报告 `signer_mismatch`，均停止注册。版本不一致时报告 `version_mismatch` 并停止注册。验证通过后持有外部 Provider 引用。Provider 受 DUMP 权限及调用 UID 双重限制。App 工作线程通过 `IRuntimeBridge.registerProvider` 交回一次性挑战和 `IAppCapabilities`，双方安装死亡监听。独立 app_process 获取系统上下文和 Provider 依赖非 SDK 接口，非 SDK 调用另见输入、剪贴板、视频和 UiAutomation 适配器，需逐版本回归。ROM 不兼容时报告 `bootstrap_unavailable` 或 `bootstrap_failed`，不提升权限。
4. [CompanionBridge](../android/shell/src/main/kotlin/dev/reinkit/shell/CompanionBridge.kt)每 2 秒发起异步 probe，App 回传实例、注册代次和序号。每代最多一个待答探测，超过 5 秒没有有效回执就报告 `heartbeat_timeout`。状态查询只读快照。心跳只覆盖 Binder 和注册工作线程，不能证明主线程、输入法或录音可用。
5. App 死亡时撤销该代，分别等待 1、2、4、8、16、32 秒重试，稳定 30 秒后重置预算。android.companion.constraints 返回已用重试次数 retries、等待时的 retryAfterMs 和收到心跳后的 heartbeatAgeMs。用尽预算后报告 retry_exhausted，需显式重启。强停标记存在时停止重试，显式重新部署可重新激活。Shell 死亡时 App 清理句柄，授权部署器可用 `runtime-recover` 复用设备上的产物，强停标记仍生效。Shell 在持有单实例锁时清理旧状态、未完成传输和安装暂存文件，保留工作区。新的 Shell 实例拥有新 runtimeId，旧会话失效。普通后台清理、进程退出与用户强停需分开验收。
6. 专用 ARM64 模拟器覆盖 API 26、29、31、34、37.2。26 与 37.2 使用 Google APIs，29、31、34 使用 Google Play。执行 [README 中的设备回归](../README.md#在-android-上验证进程与会话)检查单实例、拒绝错误凭证、挂起与恢复、双向死亡通知、续租和恢复凭证轮换、强停。真实内存压力、厂商清理策略与物理断线另行测试。

7. [Sessions](../android/shell/src/main/kotlin/dev/reinkit/shell/Sessions.kt) 负责租约、事件与写权。单个输入线程执行动作。慢查询、媒体和 Binder 分开调度。连接和普通请求分别最多使用 24 和 8 个工作线程，空闲 10 秒后回收。连接准入仍由 24 个许可限制，普通请求等待队列容量为 64。设备管理由 [Operations](../android/shell/src/main/kotlin/dev/reinkit/shell/Operations.kt) 按权限分发。共享 Framework 代码位于 [platform](../android/platform)，音频通过 Binder 传 FD，控制事件通过有界队列回传。

### 兼容边界

[Android 8.0](https://developer.android.com/about/versions/oreo/android-8.0) 是运行下限，构建版本见[版本目录](../android/gradle/libs.versions.toml)。Host 部署前探测 SDK 级别，低于 26 时应在推包前拒绝。shell 以 app_process 启动时也需自行检查。API 26–28 的播放音捕获声明 unsupported，API 29 起再按权限与播放策略决定。最低版本、能力分界版本和最新目标系统都需要独立做真机回归。构建成功并不证明 ROM 兼容性。

## 1. 谁启动谁，谁能发出输入

```mermaid
flowchart TB
  H["PC · TypeScript Bootstrap"] -->|ADB 部署和恢复| R
  D["PC · TypeScript Host Bridge"] <-->|ADB 内的控制 WS| R
  subgraph phone["Android 手机"]
    subgraph shell["shell UID · app_process"]
      R["Runtime · 会话、授权、能力表、动作记录"]
      R --> O["观察协调器 · 显示、窗口、UI"]
      R --> W["单个输入执行器"]
      R --> V["视频采集、编码和按轨分发"]
    end
    subgraph apk["App UID · Companion APK"]
      G["LocalSessionService · 本机入口"]
      A["App 能力 · IME、音频"]
    end
    L["手机业务 App · Kotlin SDK"] <-->|显式绑定| G
    G <-->|受限 Binder| R
    W -->|授权的文字提交| A
    A -->|能力变化和结果| R
    A -->|授权 PCM 管道| V
    V -->|独立订阅 FD| L
  end
  V -->|独立视频和音频 WS| D
```

- **部署器**按 targetId 选择设备，校验安装包与驱动版本，探测现有实例，必要时通过 ADB 启动 shell JVM。升级与停机只对管理入口开放。桌面断连时，设备上的业务操作无需等待 PC 决策。
- **shell** 先取设备级排他锁，成功后生成 runtimeId。每个 sessionId 绑定调用身份、可读数据范围、租约和订阅。设备仅有一个写入者，controlEpoch 随撤权递增。进程内分离控制接收、输入执行、UI 查询和媒体发送，取消与撤权可独立入队。只有实测必须隔离时才增加媒体或 UI 工作进程，由 shell 管理，父连接失效即停工。
- **Companion** 由 Android 按组件生命周期创建。它负责验证本机调用者、承接用户授权、维护当前编辑器和音频资源。APK 无权恢复 shell 身份或自行分配控制权。
- **手机业务 App** 可以独立于 Companion 安装。首版限定同签名、同用户、允许名单内的客户端。即使业务代码与 Companion 同进程，也走同一授权策略，显式标识内部调用方。

## 2. 设备能力与会话权限

Host 通过 Shell 访问设备。控制指令和事件共用一条 WebSocket，音视频按轨独立订阅，详见[会话协议](03-runtime-protocol.md)和[媒体协议](07-media.md)。Host 不直接连接 Companion。

| 能力 | 负责模块 | 授权与行为 |
|---|---|---|
| 投屏 | [VideoSource](../android/shell/src/main/kotlin/dev/reinkit/shell/video/VideoSource.kt) | 会话取得画面读取权限后才能订阅。视频帧携带编码标志和呈现时间戳 |
| 媒体分发 | [MediaHub](../android/shell/src/main/kotlin/dev/reinkit/shell/media/MediaHub.kt) | 每个订阅独立回收。视频消费者跟不上时，等待配置数据和可解码的关键帧再恢复 |
| 触控 | [ActionDispatcher](../android/shell/src/main/kotlin/dev/reinkit/shell/input/ActionDispatcher.kt) | 通过控制连接提交，校验写权和当前 `controlEpoch`。媒体连接不接受输入 |
| UI 树 | [UiSource](../android/shell/src/main/kotlin/dev/reinkit/shell/ui/UiSource.kt) | 节点文本单独授权。节点树不可用时，已授权的投屏和坐标操作仍可独立使用 |
| 应用与设备管理 | [Host SDK](02-host-sdk.md) | 会话内的前台操作与部署管理分开授权。安装和清除应用数据由管理端执行 |
| 应用播放音 | [Companion](05-audio.md) | 用户授权后由 Companion 采集，Shell 按订阅分发。音频与视频分别报告就绪状态 |

## 3. 两端怎样找到彼此

首次握手需要传递一个 Binder 句柄。建议先验证 [Shizuku 服务端](https://github.com/RikkaApps/Shizuku/blob/master/server/src/main/java/rikka/shizuku/server/ShizukuService.java#L459-L508)与[接收端](https://github.com/RikkaApps/Shizuku-API/blob/master/provider/src/main/java/rikka/shizuku/ShizukuProvider.java#L167-L204)使用的 Provider 引导思路，项目自行实现最小入口，无需安装 Shizuku。

```mermaid
sequenceDiagram
  participant H as TS 部署器
  participant S as shell Runtime
  participant P as Companion 引导 Provider
  participant A as Companion 注册模块
  H->>S: 鉴权探测，缺失才启动
  S->>S: 排他锁、runtimeId、注册可用 shell 模块
  S-->>H: 可接入，报告当前能力
  S->>P: 指定用户和 authority，递交受限 IRuntime 与一次性挑战
  P->>P: 在 Binder 线程验证 shell UID
  P-->>S: 已收件
  P->>A: 异步交付句柄
  A->>S: registerProvider，回传挑战、实例标识、IAppCapabilities
  S->>S: 验证 APK UID、签名、用户与挑战，分配 providerGeneration
  S-->>A: 返回代次与本机代理权限
  A->>S: 按组件上报就绪或撤销
  S->>A: 按需调用已注册的 App 能力
```

1. **引导前**由 shell 解析 authority，校验目标包、签名和用户。Provider 只允许引导方法，拒绝普通应用投递。一次性挑战绑定 runtimeId、预期 UID 与短有效期，防止旧注册复用。APK 先启动时，本机入口等待有限时间，未连上则报告需要引导。
2. **注册后**双方对远程句柄设置 [linkToDeath](https://developer.android.com/reference/android/os/IBinder#linkToDeath(android.os.IBinder.DeathRecipient,%20int))。注册期间死亡则撤销未完成注册。每次回调核对实例和代次，旧死亡通知不能清掉新注册。IME 尚未选中、音频授权未完成时分别标为不可用。
3. **本机入口**采用显式绑定 Service 和签名级权限。每次在 Binder 入口读取[真实调用 UID](https://developer.android.com/reference/android/os/Binder#getCallingUid())，验证后异步转发。shell 只能直接验证 Companion 身份，原始业务身份由可信代理认证，绑定到专属会话句柄。禁止转交内部 IRuntime。客户端死亡时按句柄释放资源。
4. **重连**时 APK 若丢失句柄，先尝试通过受限本地套接字请求重新投递。双方核对对端 UID，套接字只接收唤醒请求。若 ROM 禁止访问，在线部署器触发重新投递。首次 Provider 路径本身不可用时，记录机型阻塞，另验本地 IPC 方案。禁止降级成无鉴权端口。

[纯绑定服务可随最后一次解绑销毁](https://developer.android.com/develop/background-work/services/bound-services)。服务解绑、组件停用与进程死亡分别处理。持有 Binder 句柄不能保证 APK 常驻。跨端调用不持有会话锁，不在 Binder 线程等待反向调用，结果通过独立回调交付。

## 4. 如何组成一个 DeviceSession

对外分别声明 `display.stream`、`display.snapshot`、`ui.observe`、`input.touch`、`input.text`、`audio.playback` 和 `audio.microphone`。状态取 `ready`、`needsConsent`、`unavailable` 或 `unsupported`。例如 IME 未连接时 input.text 为 unavailable，待用户授权的播放采集为 needsConsent。

每个模块向 shell 提交能力、适用 surfaceId、提供者代次、就绪条件和缺失原因。shell 取调用方授权与实际就绪能力的交集。能力变动时通知受影响会话，执行时再次检查。调用方无需选择进程。

| 入口 | 设备内处理 |
|---|---|
| describe | 返回当前实例、目标表面、能力及不可用原因。对本机和桌面分别裁剪 |
| observe | 按授权读取窗口、节点和独立截图。Shell 复用已连接的 UiAutomation 调用 takeScreenshot，核对主屏尺寸后在内存压缩 PNG，生成 observationId，绑定 surfaceId 和 geometryVersion。保留各来源采样时间及其时钟域，无法比较时标明未知 |
| act | 按 runtimeId、sessionId、actionId 去重，同 ID 不同载荷拒绝。检查控制权、时效、窗口和几何，先登记期望与基线，再交给唯一执行器 |
| wait | 监听变化并复查条件，有截止时间。事件有缺口则重取快照，静止画面不能无限等待新帧 |
| cancel | 优先阻止尚未下发的动作，活动手势按后端能力尝试终止，返回已经执行的阶段 |

### 场景 A · 手机在拔线后输入中文

1. Kotlin 客户端绑定本机入口，取得独立会话和控制权。手机直接从受控文件描述符收取带帧头的编码流，Binder 只传句柄与短消息。PC 若曾持有控制权，须先完成撤权与执行器交接。
2. 客户端 observe 确认搜索框获得焦点，提交带 actionId、observationId 和 controlEpoch 的 act。shell 复核当前窗口、编辑目标和 IME 代次。若目标不唯一，返回 rejected。通过后记录 accepted。
3. shell 将一次提交委派给 Companion。IME 再核对编辑器和[当前 InputConnection](https://developer.android.com/reference/android/inputmethodservice/InputMethodService#getCurrentInputConnection())，仅向匹配连接提交。焦点跨进程无法原子锁定，不能验证时拒绝，禁止静默切换输入法或粘贴。
4. 后端确认下发后记录 dispatched。只有复查发现期望状态时才报告 matched。若提交期间 APK 死亡且结果不明，记录 unknown，禁止重发。日志省略输入明文。

### 场景 B · 桌面投屏与手机操作并发

桌面只读会话与手机写会话共享 runtimeId，各自拥有 sessionId。桌面解码落后只影响其媒体队列。人工接管时 shell 先递增 controlEpoch，将未下发的旧动作标为 cancelled，尝试终止活动手势。确认旧执行器停止后才授予新写权。期间发生旋转、裁切或缩放变更就更新 geometryVersion，拒绝基于旧映射的点击。桌面重新 observe 后才能操作。已注入的事件无法撤回。

## 5. 故障恢复与真机验收

| 注入故障 | 谁收尾、谁恢复 | 验收证据 |
|---|---|---|
| 断开 USB 或杀掉业务 App | shell 按租约或客户端死亡回收对应订阅和写权。若 shell 同时退出，走主进程死亡流程 | 无桌面转发时手机可新开订阅、操作并读回计数，记录拔线前后 runtimeId |
| 停用 IME 或撤销音频授权 | APK 释放对应资源，shell 撤销相关组合能力 | 其他独立能力继续，恢复后须收到新的就绪通知 |
| 杀掉 Companion | shell 使该代能力和代理会话失效，按需有限退避重投。强停或需用户授权时停止重试 | 桌面独立观察正常，旧回调无效，提交前后分别杀进程，无重复写入 |
| 停止 shell 或整机重启 | APK 拒绝旧请求并清理句柄。授权部署器重启 shell，生成新 runtimeId。无启动者则报告需要引导 | 旧会话、观察和控制权全部失效，无法确认的动作保持 unknown |
| 重复部署、升级或工作进程卡住 | 兼容实例复用。升级先停接单、撤权、关闭订阅，确认旧写入路径退出后再启动。卡住时隔离相关能力 | 同时仅一个写入者。未确认停止前拒绝新写入，控制接收仍响应 |

首轮按单端、双端、故障注入顺序运行。先测 Provider 跨 UID 投递、错误签名和跨用户拒绝，再测本机 FD 与 PC 隧道独立收流，最后用带自增按钮和编辑器的测试 App 核对真实触摸次数与结果。记录系统版本、ROM、进程身份、实例和动作标识、设备单调时间、资源释放情况。**以上均为验收条件，尚无真机通过数据。**
