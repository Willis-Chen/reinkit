# 07　实时媒体与对外交付

[总览](README.md) · [会话与连接](03-runtime-protocol.md) · [Host SDK](02-host-sdk.md) · [Android 音频](05-audio.md) · [验收](06-harness.md)

**ReinKit 对外提供可取消的音视频订阅。** Host 负责连接、鉴权、拆包和分发。应用可以直接消费编码帧，也可以选择播放器或模型适配器。[Host 收流器](../packages/host/src/track.ts)已接入 Android 实时编码、独立媒体连接和同源分发。浏览器网关和本机客户端 SDK 属于后续工作。

[ReinKit Monitor](16-monitor.md) 是首个 macOS 预览客户端，消费 Host SDK 的编码帧，在本机显示视频并按需播放 PCM。四档预设和实际协商尺寸见下文。

## 1. 不同消费者拿到什么

| 消费者 | 交付物 | 消费方式 |
|---|---|---|
| TS 桌面程序、录制器、实时 Agent 宿主 | 独立的视频或音频订阅，含格式和带时间戳的编码帧 | SDK 异步迭代。显示端解码，录制器按需封装成文件 |
| 只接受图片的模型、MCP 工具 | `display.snapshot` 按需获取独立 PNG，关联观察与节点 | 用 [observe 与 blob.open](03-runtime-protocol.md) 取单张图片，不开视频订阅，不复用已有投屏 |
| 支持视频输入的模型 | 宿主按模型接口交付的连续视频或采样帧 | 保留能关联到原始观察的帧标识。无法确认模型参考帧时重新观察 |
| 本机 Android 客户端 | Binder 会话和只读 FD | Kotlin SDK 读取帧，按需送本地解码器。无需 PC 转发 |
| 后续浏览器或远程桌面 | Host 网关交付 [WebRTC 音视频轨道](https://www.w3.org/TR/webrtc/)，浏览器组合成 MediaStream 播放 | 网关负责独立授权、信令、协商和必要的转码。控制另走授权 API。首期不启动网关 |

首期优先已授权 ADB 下的低延迟本地接入。WS 方便 TS 和 Kotlin 使用同一种连接方式，也便于保留一帧对应一份元数据。跨公网播放需要处理网络抖动、拥塞和中继，放到可选 WebRTC 网关。仅接入模型或本地应用时无需部署流媒体服务器。

## 2. TS SDK 目标接口

[Subscription](../packages/host/src/index.ts) 现指向 MediaSubscription。下例展示 DeviceSession 门面，当前可通过 RuntimeClient.openMedia 显式传入 runtimeId 和 sessionId 使用同一个收流器。一个订阅的格式固定，关闭操作幂等。

```ts
type TrackFormat =
  | { kind: "video"; codec: "avc1" | "hvc1"; bitstream: "annexb"; width: number; height: number;
      surfaceId: string; geometryVersion: number }
  | { kind: "audio"; codec: "mp4a.40.2" | "pcm_s16le" | "opus"; sampleRate: number; channels: number;
      audioSpecificConfig: Uint8Array }

type EncodedFrame = {
  frameSeq: number
  ptsUs: bigint
  keyframe: boolean
  discontinuity: boolean
  data: Uint8Array
}

interface MediaSubscription {
  streamId: string
  format: TrackFormat
  clockDomain: string
  frames: AsyncIterable<EncodedFrame>
  close(): Promise<void>
}

const video = await session.openMedia({ capability: "display.stream", surfaceId: "main" })
try {
  for await (const frame of video.frames) {
    renderer.enqueue(video.format, frame)
  }
} finally {
  await video.close()
}
```

独立任务消费事件、画面和控制回执。渲染器、模型采样器或录制器各用有界队列，禁止从收包循环同步调用业务回调。一个消费者退出只释放其引用。权限、音源与格式相同才可共享采集；最后一个使用者离开后关闭采集器。

## 3. 从 media.open 到第一帧

1. hello 用 mediaFormats 列出可接受的 MIME 类型。控制协议协商与媒体能力分开。没有共同编码时仍可使用控制和获授权的节点观察。
2. Host 在控制 WS 调用 media.open，一次申请一种 capability。视频指定 surfaceId，播放音指定授权的 sourceId。Runtime 检查权限与编码能力，返回 streamId、选中格式、绑定凭证和有效期。若缺授权、无编码器或资源占用，明确拒绝该轨。
3. Host 经同一 ADB 转发入口另开一条媒体 WS，在升级时绑定该轨。设备先发一个 UTF-8 JSON 格式消息，再发二进制帧。Host 验证格式与协商结果一致后才向调用方返回订阅。超时或不匹配则关闭并回收预留资源。
4. 后续只接收该轨数据。停止与请求关键帧分别调用控制侧 media.close 和可选 media.requestKeyframe。媒体 WS 拒绝客户端应用数据，允许 WS 自身的 ping、pong 和关闭握手。

以下示例为同一条视频订阅，略去鉴权材料。第一条消息在控制 WS，第二条在新建的媒体 WS。

```json
{"jsonrpc":"2.0","id":"q12","method":"media.open","params":{"runtimeId":"r1","sessionId":"s1","capability":"display.stream","surfaceId":"main"}}
```

```json
{"streamId":"v7","clockDomain":"device.monotonic","format":{"kind":"video","codec":"avc1","bitstream":"annexb","width":720,"height":1600,"surfaceId":"main","geometryVersion":4}}
```

## 4. 帧边界与时钟

首版每条二进制 WS **消息**承载一个完整访问单元。WS 分片由传输库重组。每条连接只承载一个 streamId，消息长度由 WS 给出。帧头版本 1 由两端共用的[字节样例](../protocol/fixtures/media.json)约束。

| 字节偏移 | 类型 | 含义 |
|---|---|---|
| 0 | u8 | 帧头版本，首版为 1 |
| 1 | u8 | bit 0 表示视频关键帧，bit 1 表示此前有缺口，其他位为 0 |
| 2–5 | u32 大端 | frameSeq，由发送端在订阅入队前从 1 递增，达到上限前换流 |
| 6–13 | u64 大端 | ptsUs，单位微秒，时钟域在格式消息声明 |
| 14 起 | bytes | 单个非空访问单元，初始限制视频 8 MiB、音频 64 KiB |

- **视频**默认使用 video/avc，H.264 Annex B。支持 HEVC 的设备可协商 video/hevc，hvc1 访问单元还需包含 VPS。API 29 起显式禁用 B 帧。首帧及恢复点使用含 SPS、PPS 和 IDR 的可独立解码访问单元。按[AVC 访问单元约定](https://www.w3.org/TR/webcodecs-avc-codec-registration/)组织数据。示例 avc1 表示编码族，适配 WebCodecs 时还需从 SPS 得到具体 profile 和 level 并检查解码能力。
- **音频**按[音轨约定](05-audio.md)选择可用格式。AAC-LC 使用 audio/mp4a-latm。每条消息一个裸 AAC 访问单元，格式消息中的 AudioSpecificConfig 用 Base64 表达，SDK 转成字节。采样率与声道数取实际协商值。Android 端按[平台支持范围](https://developer.android.com/media/platform/supported-formats)及设备探测结果声明能力。
- **时钟**由发送端给出来源和转换关系。PTS 表示呈现时间，采集时刻单独保存在关联观察的 samples 中。音画只有在能映射到同一时钟时才声明同步。不得用 PC 收包时刻推算采集时间。
- **本机 FD**沿用同样的格式消息和帧体，字节流每条记录另加 u32 大端长度，首条为格式消息。Companion 到 shell 的内部 PCM 管道独立于这个对外约定。

## 5. 丢帧、恢复与停止

[传统 WebSocket API 缺少自动背压](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket)。端侧与 Host 要分别限制发送字节数、排队时长和解码积压，超限前限速。每个订阅单独统计积压、丢帧、恢复耗时与首帧时间。

| 触发 | 处理 |
|---|---|
| 视频慢读或序号跳变 | 丢弃失去依赖的帧，标记缺口，等待带配置的 IDR。已写入底层连接的旧数据无法撤回，持续积压时关闭该订阅重开 |
| 音频积压 | 按完整音频单元丢弃并标记缺口，持续阻塞时关闭该音轨。保持视频和控制可用 |
| 旋转、尺寸或编码配置变化 | 更新几何或格式，发 media.ended，重新订阅取得新 streamId 和起始配置。拒绝旧坐标 |
| 帧和事件乱序 | 用 runtimeId、sessionId、streamId、frameSeq 在有限窗口匹配 observation.available。只将匹配且几何有效的画面用作动作依据 |
| 未知版本、非法长度或错误格式 | 限制重组大小，拒绝畸形数据并关闭对应轨道，控制连接报告原因 |
| 音频授权撤销、媒体断开 | 只回收关联订阅。停止录音、释放 FD，通知有权接收该事件的会话 |
| 控制断开或租约到期 | 撤销写权，关闭该会话的媒体和未用凭证。恢复后按新授权重新开流，禁止自动重放输入 |

## 6. Android 采集与 Host 处理

[VideoSource](../android/shell/src/main/kotlin/dev/reinkit/shell/video/VideoSource.kt) 在 Shell UID 下将指定显示器镜像到编码器输入 Surface。单张截图由 [Screenshots](../android/shell/src/main/kotlin/dev/reinkit/shell/Screenshots.kt) 使用系统 API 独立获取，不进入 VideoSource 或 MediaHub。[VideoProfile](../android/core/src/main/kotlin/dev/reinkit/core/VideoProfile.kt) 管理画质与编码器对齐要求。

[镜像选择](../android/shell/src/main/kotlin/dev/reinkit/shell/video/MirrorPolicy.kt) 在开流时执行一次。API 30 上还要检查系统代号，代号为 `S` 的预览版使用 Android 12 的镜像策略。

| 系统 | 优先调用 | 创建失败时的备用路径 |
| --- | --- | --- |
| Android 8–11 正式版 | SurfaceControl 请求安全显示 | DisplayManager 普通镜像 |
| Android S 预览版及 Android 12 以上 | DisplayManager 普通镜像 | SurfaceControl 普通镜像 |

**旧系统上的画面可能包含受保护窗口。** 分配 `display.stream` 权限时要考虑所有订阅者，包括录制和模型消费端。Android 12 及以上的安全窗口仍可能是黑色。使用测试数据，避免在采集过程中输入真实凭据。

接口缺失、返回空或创建异常时只尝试一次备用路径。权限拒绝和线程中断直接上报失败。备用路径仍绑定所选显示器，无法获得图层栈时不猜测主屏。黑帧不会触发重建或申请 MediaProjection。编码器会跳过能力查询失败的候选项，按输出缓冲区声明的偏移和长度读取数据。

`media.open` 的 `options` 可以覆盖下列预设。默认 medium 和 avc1。可选 `maxSize` 为长边上限 160–8192 像素，`fps` 为目标帧率 1–120，`bitrate` 为目标码率 64,000–100,000,000 bit/s。实际尺寸按显示器、设备支持的尺寸和对齐限制协商，以首条格式消息为准。设备对可用编码器、帧率和码率另有限制，不支持的组合可能拒绝开流。静止画面可能重复上次的内容，PTS 代表呈现时间。

| quality | 长边上限 | 目标帧率 | 目标码率 |
|---|---:|---:|---:|
| low | 854 | 15 | 1 Mbps |
| medium | 1280 | 30 | 4 Mbps |
| high | 1920 | 30 | 8 Mbps |
| ultra | 2560 | 60 | 16 Mbps |

鸿蒙 H.264 沿用上表的档名、目标帧率和码率，通过[官方驱动的整数缩放](18-harmony.md#画质与帧率)选择尺寸。

`surfaceId` 取 `main` 或已发现的 `display:<整数>`。编码尺寸和触控坐标系可能不同，动作仍需匹配原始观察和 geometryVersion。`media.configure` 对运行中的独占编码器只接受 `{options:{bitrate}}`。尺寸、帧率、编码或旋转改变时重新开流。`display.stream.constraints.encoders` 提供首帧耗时、帧数、平均帧率、平均码率和最近输出距今时长。

API 26 ranchu 模拟器的 15 fps AVC 编码在限帧后可能延迟输出静止前最后一次变化。这个组合将 MediaCodec 的静帧重复等待设为一帧（66,667 微秒），其他 MediaCodec 组合保持 1 秒。实际重复频率由编码器决定。

在 API 29 的 ranchu ARM64 模拟器上，首选编码器为 c2.android.avc.encoder 时实测 Surface 输入失败、直接 YUV 输入输出纯黑。此组合仅提供 JCodec 软件 AVC，`constraints.encoder` 为 `software-avc`，长边上限 640，实际帧率取决于 CPU。原始像素仅供设备内编码使用。这项兼容分支不适用于其他设备。

[Host 视频工具](../packages/host/src/video.ts) 在调用时才使用本机 FFmpeg，单纯订阅无需安装。解码器接收从最近关键帧到目标帧的连续序列，最多 256 帧、32 MiB，返回内存 PNG 和原 frameSeq、ptsUs。录制器按设备 PTS 直接封装分片 MP4 到调用方的 Writable 流，支持 AbortSignal。录制和实时预览应使用独立订阅。

```ts
import { decodeVideoFrame, recordVideo } from "@reinkit/host"

const track = await client.openMedia({
  runtimeId, sessionId, capability: "display.stream",
  surfaceId: "main", options: { codec: "avc1", quality: "medium" }
})
try {
  if (track.format.kind !== "video") throw new Error("Expected video")
  // 本例为有界片段，长录制直接把 track.frames 交给 recordVideo。
  const frames = []
  for await (const frame of track.frames) {
    frames.push(frame)
    if (frames.length === 5) break
  }
  const preview = await decodeVideoFrame(track.format, frames)
  await recordVideo(track.format, frames, sink)
} finally {
  await track.close()
}
```

对已启动 Runtime 的测试设备执行 `node tools/video-verify.mjs SERIAL [surfaceId]`。需要 FFmpeg、ffprobe 和带可见对比度的测试画面。脚本逐项验证声明的编码、关键帧恢复、在线码率设置、第二订阅加入、实际解码对比度和录制时间戳。测试不会落盘保存设备画面。

### 显示器变化的设备验证

`node tools/video-geometry.mjs SERIAL` 仅接受专用 ReinKit ARM64 模拟器，要求起始状态没有模拟副屏。它在系统设置中通过 Runtime 改变主屏方向，验证旧轨以 `GEOMETRY_CHANGED` 结束、`surface.changed` 更新几何版本及新轨尺寸交换。随后建立临时 640×480 副屏，同时解码主屏和副屏，再移除副屏，验证旧 ID 被拒绝且主轨仍可用。测试结束恢复旋转与副屏设置，返回主屏。

API 26、29、31、34、37.2 在 shell UID 2000 下均通过主屏宽高交换和双轨测试。API 29、31、34、37.2 在副屏上启动了系统显示设置并检查了解码后的画面对比度。API 26 此镜像未声明 `android.software.activities_on_secondary_displays`，仅验证空副屏的枚举、独立编码、解码尺寸与热移除。此结果无法证明该镜像能在副屏运行应用。
