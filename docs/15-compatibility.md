# Android 多版本兼容性验收

## 2026-12-19 · Shell 推流兼容专项

在四台专用 ARM64 模拟器上用同一构建运行 `node tools/android-regression.mjs SERIAL restart secure geometry video duplex input session`。每台七项均通过。ADB 和 Runtime UID 均为 2000，Companion 使用独立应用 UID，SELinux 为 Enforcing。

[安全窗口回归](../tools/video-secure.mjs) 在同一条 AVC 流内依次打开普通白底、设置了 `FLAG_SECURE` 的灰底、普通白底。持续消费视频，只解码切换后新收到的关键帧，按测试区域亮度判断，不保存画面。灰底目标亮度为 136，旧白帧无法通过。Android 12 及以上预期安全窗口被屏蔽，退出后须恢复。

| API | 普通页 → 安全页 → 普通页的实测亮度 | 副屏 |
| --- | --- | --- |
| 26 | 253 → 135 → 253 | 空副屏解码与移除 |
| 29 | 254 → 142 → 254 | 系统设置画面解码与移除 |
| 31 | 255 → 0 → 253 | 系统设置画面解码与移除 |
| 34 | 255 → 0 → 253 | 系统设置画面解码与移除 |

API 30 正式版和 S 预览版的分支由 JVM 单测覆盖。未验证厂商真机、DRM 视频或其他类型的受保护图层。已授权的视频订阅者在旧系统上可能看到安全窗口，详见[镜像策略](07-media.md)。

### Android 版本与厂商兼容策略

- 按系统版本和代号[选择镜像方式](07-media.md#6-android-采集与-host-处理)。备用路径仍绑定所选显示器。可通过方法或字段读取图层栈，无法确定目标图层栈时停止创建镜像。
- API 26 和 29 使用 Shell 包上下文时，新增副屏触发 `DisplayManager.getOrCreateDisplayLocked` 空指针。Android 12 以下保留系统上下文。Android 12 起使用经过 UID 校验的 Shell 包上下文，不改写进程全局的 ActivityThread 绑定。
- [剪贴板适配器](../android/shell/src/main/kotlin/dev/reinkit/shell/input/ShellClipboard.kt)先匹配当前系统支持的方法签名，再派发一次写入。遇到编码器异常能力声明，继续检查同格式的其他候选项。按 BufferInfo 的有效范围读取输出。
- 启动不改写设备的安全键盘、密码保护或常亮设置。

## 2026-12-18 · 历史全量回归

以下结果来自 2026-12-18 更名前的构建。在 Apple Silicon 上使用五个专用 ARM64 模拟器执行。ADB 与 Runtime 均为 UID 2000，Companion 使用各自的普通应用 UID，用户 0，SELinux 为 Enforcing。未使用 Root、修改系统镜像或安装 Device Owner。

## 结果

每台设备先运行前 13 项，再用相同构建单独运行 duplex。共 70 个通过的版本与检查项组合。下表的内部音频结果来自单独的授权专项，默认回归只探测状态。

| 系统 | 镜像 Build ID | 类型 | 通过项 | 实际解码 | 授权后内部播放音 |
| --- | --- | --- | --- | --- | --- |
| Android 8.0 · API 26 | OSR1.180418.028.A3 | Google APIs userdebug | 14/14 | AVC | 不支持，拒绝路径通过 |
| Android 10 · API 29 | QSR1.211112.011 | Google Play user | 14/14 | 软件 AVC | 1 kHz PCM |
| Android 12 · API 31 | SE1A.220203.002.A1 | Google Play user | 14/14 | AVC、HEVC | 1 kHz PCM，另测 AAC、Opus |
| Android 14 · API 34 | UE1A.230829.036.A4 | Google Play user | 14/14 | AVC、HEVC | 1 kHz PCM |
| Android 17 · API 37.2 | CP41.260831.015 | Google APIs userdebug | 14/14 | AVC、HEVC | 1 kHz PCM |

### 复现

先运行 `make init`、`make check`。安装 JDK 17、项目指定的 SDK 与构建工具，以及 FFmpeg 和 ffprobe。Android 目录和 JDK 可在 local.mk 设置。测试只接受明确命名的 ReinKit 模拟器，脚本校验 ABI、UID、SELinux 和 AVD 名称。镜像及私有签名不会入库。

```sh
make avd API=26
# 另一终端，用实际序列号替换示例
make runtime-regression SERIAL=emulator-5556
```

[回归入口](../tools/android-regression.mjs) 会重新部署，暂停、终止、强停及重启相关进程。测试会更改专用模拟器上的剪贴板、输入法、无障碍服务、屏幕方向及临时显示屏，并安装临时测试 APK。不要在个人设备上执行。授权弹窗和 VPN 接入另按[音频](05-audio.md)与[网络](11-network.md)的步骤验证。

## 检查项与证据

| 名称 | 实际判定依据 |
| --- | --- |
| restart | 重新部署并启动 Shell，核对 Shell UID 和 PID |
| companion | 独立安装或更新 Companion，校验独立 UID、PID 和双向探测 |
| lifecycle | 单例、拒绝错误凭证、挂起和恢复、App 死亡重连、强停保持、Shell 重启和旧凭证失效 |
| device | 硬件、传感器 App UID、SIM、内存、电池、显示与音量，设置权限及回读，启用、切换并恢复输入法 |
| input | 测试 Activity 的按下、触点、键、滚轮和取消计数。重复 ID、非法尾步、分批触控、并发取消、交接、待答请求期间关会话 |
| session | 续租超过 15 秒，动作事件、前置焦点命中阻止写入，中文粘贴后编辑器读回，恢复后收取撤权事件、原回执可查 |
| ui | Shell 和 App 同时观察同一窗口，节点失效拒绝、Unicode、选择替换、编辑器动作、单次规则和事件 |
| video | 对设备公布的编码器逐个用 FFmpeg 验证非黑画面，检测重取关键帧、码率设置、同源分发、录制时间戳 |
| geometry | 旋转时终止旧流，新流尺寸交换。主副屏同时解码，移除副屏后拒绝过期 ID |
| audio | 能力与授权状态，未获授权的播放音不得开流 |
| network | 网络视图与已保存网络查询。API 31 另测临时 Wi-Fi 增删和 VPN 明确同意及拒绝 |
| files | 二进制文件分块、摘要不符、断点、取消、目录、URL、调试应用文件，以及导入相册后确认 MediaStore 行 |
| apps | 临时 APK 安装、替换、授权及撤销、启动、进程、事件、深链、文本分享、清数据及卸载 |
| diagnostics | 进程、内存、帧、限定日志和限时采样，验证旁观会话不能取得日志正文和订阅数据 |
| duplex | [双工脚本](../tools/duplex-regression.mjs) 解码关键帧，用同一 streamId 与 frameSeq 对应的 observationId 执行点击。App 计数增加一次，随后解码出变化后的画面。复用同一 actionId 不会重复点击 |

## 发现与边界

- API 26 上部分系统工具是没有解释器声明的脚本。仅对已知系统路径检查前两个字节并按需使用系统解释器，参数独立传递。该镜像不提供副屏 Activity，只验证了空副屏编解码。切换输入法后控件可能暂时不可见，回归会等待可见且启用的按钮，Runtime 保留旧节点拒绝逻辑。
- API 29 的部分模拟器编码器会产生黑画面，匹配该组合时明确报告软件 AVC 和 640 长边限制。没有自动切换编码格式或画质档位。API 26 和 29 相册采用系统扫描广播并核对结果。
- 视频采集只走视频轨。未实现 JPEG 推流、单张截图、区域裁剪或物理面板电源切换。Host 可解码指定视频帧。
- 音频专项测试使用可控测试音，未录制 Mac 实际麦克风。跨应用麦克风注入报告不支持。网络共享验证限于本地 TLS 测试端点，URL 下载测试使用本地服务和 ADB reverse。
- Google 模拟器覆盖平台版本差异。华为、荣耀、小米、OPPO、vivo 等厂商 ROM 需要真机验证。未在本轮执行设备重启、修改系统时间、真实锁屏解锁、外部媒体 URI 接收、长时间音画漂移或性能分位数验收。进程重启测试只针对 ReinKit。
