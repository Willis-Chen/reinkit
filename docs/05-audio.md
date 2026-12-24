# Android 音频

采集只在 Companion 内进行。Shell 读取已授权的 PCM，按订阅编码并分发。桌面投屏只开视频轨时不会请求录音权限。能否采集目标应用的播放音取决于系统授权和应用的捕获策略。[REMOTE_SUBMIX](https://developer.android.com/reference/android/media/MediaRecorder.AudioSource#REMOTE_SUBMIX) 涉及系统保留权限，ReinKit 不走这条路径。

## 本机模拟器的宿主机麦克风

[Monitor](16-monitor.md) 提供宿主机到本机 Android Emulator 的麦克风输入。模拟器将宿主机的音频输入映射到虚拟麦克风，目标应用自行申请录音权限并按正常方式采集。这个开关不使用 Companion 采集，不修改 Runtime 的 `audio.inject` 能力。普通非 Root 真机缺少这条模拟器路由。详见 [Android Emulator 麦克风设置](https://developer.android.com/studio/run/emulator-extended-controls)。

## Host 调用顺序

最新接口见 [AudioSource](../android/shell/src/main/kotlin/dev/reinkit/shell/audio/AudioSource.kt) 和 [验证脚本](../tools/audio-verify.mjs)。控制请求走 `android.invoke`，传入 `runtimeId`、`sessionId`、`operation` 和 `params`。变更状态时还要传当前 `controlEpoch`。

| 目标 | 会话权限及参数 | 可用边界 |
| --- | --- | --- |
| 应用播放音 | `audio.playback`，Monitor 留空时传 `{capability:"audio.playback",sourceId:"all"}`。也可用 `sourceId:"uid:10146"` 指定 UID | Android 10 / API 29 起，仅能捕获系统和应用允许的媒体、游戏和未知用途播放音。全部应用不加 UID 过滤，指定 UID 时调用 `addMatchingUid`。共享 UID 的应用不能靠这个过滤器区分 |
| 麦克风 | `audio.microphone`，参数 `{capability:"audio.microphone"}`，禁止附带 UID | API 26 起，受系统隐私开关、路由和并发录音策略影响 |
| 设备播放 | `audio.output`，操作 `audio.play` 传 `pcm`、`sampleRate`、`channels` | Companion 通过 AudioTrack 播放一段 Base64 编码的 PCM16LE，8–48 kHz，单或双声道，解码后最多 256 KiB，一次一段。回执表示受理 |
| 跨应用麦克风注入 | `audio.inject` | 返回 `unsupported / no_public_mic_injection`。普通应用无法通过公开接口把指定样本写入任意第三方应用的录音输入，音频测试可使用配合的被测应用 |

1. 会话声明对应音频权限。需要发起授权、主动停止或播放时另申请 `control` 并获取控制权。`audio.status` 查询授权、编解码器和健康状态，`audio.routes` 查询系统输入输出设备。
2. `audio.consent` 传上表的音源参数，设备可见 Activity 每次要求用户确认。控制端等待 `audio.status` 从 `needsConsent / pending` 进入 `ready`，拒绝、超时或不支持时结束。不要自动同意、重试弹窗或更换音源。
3. 播放音的 `ready` 状态在 `constraints.sourceId` 返回授权范围。只接受明确的 `all` 或有效的 `uid:<十进制 UID>`，省略或格式错误均不扩大授权。Binder 以能力名和 UID 共同标识音源，UID 为 -1 表示无 UID 过滤。麦克风使用独立能力。
4. `client.openMedia({...binding,...source,options:{codec:"pcm_s16le"}})` 使用相同音源。媒体握手声明对应 MIME，读取独立轨道的 `frames` 并在 finally 关闭订阅。允许多个订阅者共享同配置生产者。主动停止使用 `audio.stop` 和对应 `capability`。
5. `options.sampleRate` 支持 16000、24000、44100、48000 Hz，默认 48000。声道 `channels` 支持 1、2，默认 1。编码码率 `bitrate` 支持 16000–256000 bps。默认 AAC-LC，`mp4a.40.2` 对应 `audio/mp4a-latm`，配置单独给出，帧体无 ADTS。另有 `opus` 对应 `audio/opus`，限定 48 kHz，以及不接受码率选项的 `pcm_s16le` 对应 `audio/raw`。实际编码支持以设备枚举及打开结果为准。

## 授权与回收

Companion 先申请 RECORD_AUDIO。麦克风从可见 Activity 启动 microphone 前台服务。播放捕获还需每次请求 [MediaProjection](https://developer.android.com/media/grow/media-projection#user-consent)，先提升 mediaProjection 前台服务，随后取得投影并注册撤销回调。音频路径不创建虚拟显示。服务类型及权限遵守 [Android 前台服务规则](https://developer.android.com/develop/background-work/services/fgs/service-types)。应用可通过清单或播放器策略拒绝捕获，详见 [Android 播放捕获条件](https://developer.android.com/media/platform/av-capture#capture_audio_playback)。单独出现静音无法判定原因。

[AudioGrant](../android/companion/src/main/kotlin/dev/reinkit/companion/audio/AudioGrant.kt) 每种音源允许一个授权，绑定 Runtime Binder、音源和一次录音。授权流程最多 120 秒，服务就绪后 45 秒内需打开，管道打开后 10 秒内需启动。通知停止、系统撤销投影、服务销毁、Runtime 死亡、管道关闭和最后一个订阅结束都会触发清理。

Shell 建立管道并经 Binder 交付写端。Companion 的 AudioRecord 每 20 ms 输出一个完整包，前 16 字节为大端 64 位序号与设备单调时间戳（微秒），其后为小端交错 PCM16。包不超过 3856 字节。写端不等待慢读者，整包丢弃并计数，连续阻塞 50 包终止。Shell 标记帧不连续并按[媒体协议](07-media.md)分发。

应用播放音的非阻塞读取返回 0 时，只要授权仍有效且录音器仍在录制，就继续等待原音源。空读超过 4 秒后改为每 20 毫秒检查一次。读取报错、录音器停止、授权撤销或订阅结束时清理。麦克风连续空读超过 4 秒仍会终止。设备端先发布停止原因再关闭管道，便于在 `audio.status` 中区分采集错误和主动关闭。

`constraints` 包含 `phase`、`packets`、`dropped`、`peak`、`routeId`、`timestampSource` 等。时间戳优先用 [AudioRecord.getTimestamp](https://developer.android.com/reference/android/media/AudioRecord#getTimestamp(android.media.AudioTimestamp,%20int)) 的单调时钟按首采样位置换算。无法取得可信时间戳时用读包时间估算并标记 `estimated`。无声先核对 UID、路由、播放策略和[录音竞争](https://developer.android.com/media/platform/sharing-audio-input)。[Host 音频工具](../packages/host/src/audio.ts) 提供同一 Runtime 时钟域内的时间差、同格式重叠 PCM 包混音以及显式 WAV / ADTS 文件导出。录制遇到缺包中止并清除未完成文件。

## 已验证范围

在非 Root、SELinux Enforcing 的 ReinKit ARM64 模拟器上，部署 Runtime 后执行 `node tools/audio-verify.mjs emulator-5560 status`。替换序列号，分别运行 `deny`、`playback`、`playback mp4a.40.2`、`playback opus` 或 `microphone`。授权只在专用模拟器上按测试场景操作，脚本不保存音频。

| API | 实测结果 |
| --- | --- |
| 26 | 播放捕获报告 unsupported，未授权打开被拒。麦克风授权取消后无采集 |
| 29、31、34、37.2 | 初始未授权打开被拒，取消后可重新申请。同意后错误 UID 被拒。Companion 播放 1 kHz 正弦波，Host 收到 55 个 PCM 包，第二订阅收到 5 个，测得幅度 8000。停止后重新进入 needsConsent |
| 31 | AAC-LC、Opus 和模拟麦克风 PCM 各收到 55 + 5 个包。模拟器关闭真实电脑音频输入 |

编码测试覆盖收包与时间戳。已知音调的频率检测只在 PCM 路径执行。尚未验证真机声学质量、长时间音画漂移、厂商 ROM、播放策略禁采对照以及双音源并发录制。
