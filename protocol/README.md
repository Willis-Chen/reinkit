# 跨端协议样例

[线协议](../docs/03-runtime-protocol.md)描述 Host 与终端的语义。这里存放与编程语言无关的测试数据。TypeScript 和 Kotlin 分别从本目录读取，避免复制后各自演化。

[versions.json](fixtures/versions.json) 中每条记录给出客户端支持的精确版本字符串列表 `offered` 和协商结果 `expected`。服务端按偏好顺序从高到低选择共同版本，空列表或无交集返回拒绝，样例以 null 表示。不能按小数或字典序比较版本。

[control.json](fixtures/control.json) 的 observe 示例包含 Android 节点观察的可选 `compact:false` 及同值回执。显式模式需检查 `ui.observe.constraints.nativeCompact`，默认由系统精简。该示例还包含可选的 Android `editor` 请求及 `editorId` 回执，需先确认 `input.text.constraints.editorObservation`。同一例中还展示 `ime` 和 `imeConnectionId`。仅在 `input.text.constraints.imeObservation=true` 时随 `nodes` 请求 `ime`。两种绑定相互独立。支持 `input.text.constraints.directKeyboard` 的 Android 端允许键盘使用 `include: []`，无需编辑框、图像或节点。

同一文件的 `playbackSources` 包含 Android 所有可捕获应用和指定 UID 两种授权范围。申请授权和开轨时使用相同的 `sourceId`。

[keyboard.json](fixtures/keyboard.json) 给出 Android、iOS、Web 通用的 `keyboard.press` v1 单次退格和回车，以及兼容旧版 iOS 的动作。需要控制权、`input.text` 和对应动作声明。按键取值见 [keyboard.ts](../packages/protocol/src/keyboard.ts)，每个 Runtime 仅开放其 `keyboard.press.constraints.keys` 声明的子集。

[mcp.json](fixtures/mcp.json) 中的 `sequence`、`stopped`、`verify` 和 `verifyWait` 分别示范连续按键、中断回执、默认验证和指定等待上限并回读。这些扩展只用于 [MCP 工具](../docs/19-mcp.md#验证结果与连续按键)，线协议沿用单键动作和回执。

[stream-touch.json](fixtures/stream-touch.json) 给出开启 `input.touch.constraints.streamObservation` 后的投屏观察、坐标点击和越界动作。仅作用于当前会话已出帧的流，不能用来激活控件、输入文字或触发电源键。

[navigation.json](fixtures/navigation.json) 给出 `act` 中返回、主屏幕、最近活动和电源的 v1 动作，参数为空。按设备声明的能力使用，未知动作或版本在执行前拒绝。iOS 的返回手势使用通用 `swipe`。Android 电源使用已有的 `input.key` 和固定键码 26。鸿蒙和支持侧边键的 iOS 模拟器声明 `input.power`。

新增用例应同时覆盖兼容与拒绝路径。保持数据匿名、确定、可离线重放。用 `make test` 在两种语言上执行。

## GUI MCP 适配

[mcp.json](fixtures/mcp.json) 给出只读和控制模式的工具列表、当前各端控制模式的基础动作、测试页图文观察和拒绝样例。输入文本需要另行授权。`rotation` 给出 Android 方向设置样例，MCP 用度数，线协议用四分之一圈数。`scroll` 给出跨端滚动样例，`edit` 给出编辑动作，`app` 列出 Android 和 iOS 模拟器的共同操作，`iosApp` 给出模拟器写请求的操作与目标样例，供 [应用回归](../tools/mcp-matrix.mjs) 与 [iOS 回环](../ios/test/runtime.test.mjs) 验证。该样例由 Agent、鸿蒙模拟服务和 [Android 与 iOS 的 stdio 回归](../tools/mcp-verify.mjs) 使用，独立于 Host 与终端的控制消息。

## v0.1 实现入口

| 层 | 实现与职责 |
|---|---|
| 通用 TS | [控制消息](../packages/protocol/src/control.ts) 用 Zod 定义原有 20 个方法和可选 `ios.app` 扩展的参数和结果、11 类通知和错误。类型从同一组校验规则导出。[媒体帧](../packages/protocol/src/media.ts) 实现格式校验、14 字节大端头及丢帧恢复 |
| TS Host | [RuntimeClient](../packages/host/src/transport.ts) 连接部署器提供的回环端口，关联请求与回执。媒体和 Blob 使用独立凭证。[收流器](../packages/host/src/track.ts) 校验首条格式消息并提供单消费者异步迭代器 |
| Kotlin/JVM | [Control](../android/core/src/main/kotlin/dev/reinkit/core/Control.kt) 解析请求并封装响应和事件。[ControlChannel](../android/core/src/main/kotlin/dev/reinkit/core/ControlChannel.kt) 管理一条已鉴权连接的握手、会话绑定和在途请求。[Media](../android/core/src/main/kotlin/dev/reinkit/core/Media.kt) 生成格式描述，读写帧与本机 FD 记录 |

### Host 最小调用

部署器提供已认证目标的回环转发端口、目标 ID 和短期凭证。下例在可信 Host 内调用。上层负责续租与断线后的恢复决策，客户端不会自动重放请求。

```ts
import { RuntimeClient } from "@reinkit/host"
import { supportedVersions } from "@reinkit/protocol"

export async function inspect(port: number, token: string, targetId: string) {
  const { client, negotiated } = await RuntimeClient.connect(
    { port, token },
    { targetId, versions: [...supportedVersions], mediaFormats: ["video/avc"] },
  )
  try {
    const { runtimeId } = negotiated
    const { sessionId } = await client.request("session.open", {
      runtimeId, permissions: ["ui.observe"], required: ["ui.observe"],
    })
    const binding = { runtimeId, sessionId }
    try {
      return await client.request("observe", { ...binding, surfaceId: "main", include: ["nodes"] })
    } finally {
      await client.request("session.close", binding)
    }
  } finally {
    client.close()
  }
}
```

控制通道最多同时挂起 128 个请求。默认 RPC 响应超时为 10 秒，wait 另加设备等待预算。连接故障和响应超时会关闭会话连接，调用者应将未确认写入视为结果未知。onEvent 只做轻量分派，AndroidSession 处理续租和事件 ACK，显式恢复时使用事件游标，动作账本由 Shell 持有。各端的 `display.snapshot` 独立于 `display.stream`。观察带图时返回图片引用，`blob.open` 使用绑定当前会话的短效凭证。参见 [snapshotTicket](fixtures/control.json)。新端用 `transport:"ws"` 发送单条 PNG 二进制消息，缺该字段的旧端沿用 HTTP。媒体订阅上限为 64 帧或 16 MiB，超过任一限制会结束该轨。帧体是编码器产生的字节，协议层不解码或检查实际画面。

### Runtime 接入

每条经过对端认证的控制连接创建一个 ControlChannel。将完整文本消息传给 receive。Reply 可直接回写，Dispatch 交给异步执行器，保留原 Request 对象，完成时调用 complete 或 reject。session.open 和 session.resume 必须经业务层确认授权、租期与恢复凭证后才能 complete。断线调用 close，并由宿主撤权和清理资源。Kotlin 校验入站请求，业务结果由处理器构造，TS 按请求方法校验返回值。

### 测试与证据范围

- [browser.json](fixtures/browser.json) 覆盖浏览器动作的有效参数、缺失字段、错误版本及未知扩展，包括选项引用与旧 value 互斥、按引用双击和可指定控件的滚动。Host 和 MCP 复用 [Web 动作定义](../packages/protocol/src/browser.ts)，沿用 v0.1 的 act 信封与回执，浏览器直接由 Host 执行，不增加移动端线协议方法。
- [control.json](fixtures/control.json) 以方法名索引请求参数和成功结果，另含错误与通知样例。[media.json](fixtures/media.json) 包含格式首包、帧字段和预期十六进制字节，PTS 用十进制字符串保存。媒体载荷是合成数据。
- `make test-interop` 用 TS 生成请求，经标准输入发给 [JVM 测试进程](../android/core/src/test/kotlin/dev/reinkit/core/InteropPeer.kt)，再用 TS 检查响应、错误和媒体帧。握手真实协商，其他业务结果使用固定样例。
- `make check-ts` 另用[本机回环服务](../packages/host/test/transport.test.mjs)测试真实 WS 及 HTTP 交互。`make check-android` 测试 JVM 会话顺序、帧编解码和 FD 短读。`make check` 执行上述全部检查。
- 上述检查不安装 App、不启动设备端服务。ADB 部署、端侧 WS/HTTP 监听、凭证签发和校验、实际输入及采集仍需接入。
