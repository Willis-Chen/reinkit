# 03　Host ↔ Runtime 通用通信协议 v0.1

[总览](README.md) · [Agent 契约](01-agent-protocol.md) · [Host SDK](02-host-sdk.md) · [Android 实现](04-android-runtime.md)

本章定义设备接入端的线协议草案。首版对接 Android，其他端既可在终端运行，也可由邻近执行环境的进程适配。后续手机本机 SDK 计划通过 Binder 实现同一套会话语义，无需先把 AIDL 请求绕到 PC。

## 1. 两层接口各自负责什么

| Agent 调用 | Host 补齐 | Runtime 判定 |
|---|---|---|
| observe 指定表面 | 实例、会话、允许的数据种类、图片预算 | 是否可见、最新帧与节点、引用有效域 |
| act 引用观察 | 绑定的写权代次、请求号、动作 ID、会话、执行预算 | 去重、当前写权、目标有效性、实际派发 |
| wait 或 cancel | 路由到原会话，独立于原请求发起 | 原动作记录、实际中断结果 |
| SDK 订阅 | 流格式能力、独立接收端、消费策略 | 数据源授权、分发、回收 |

控制和事件使用 [JSON-RPC 2.0](https://www.jsonrpc.org/specification) 单消息子集。借鉴 [WebDriver BiDi](https://www.w3.org/TR/webdriver-bidi/) 的双向命令和通知模型。传输选用 [WebSocket](https://www.rfc-editor.org/rfc/rfc6455.html)，由 WS 提供消息边界。

## 2. 连接和通道

**每个远程 DeviceSession 持有 1 条双向控制 WS，另按需打开 N 条单轨媒体 WS。** 这是同一设备入口上的多条连接。Android 首期由 Host 将本机回环端口经授权 ADB 转发到 shell 的私有套接字。一个转发入口供多次连接使用。Host 主动建立连接，手机可以持续推事件和帧，无需反向连接 PC 或在手机局域网开端口。

| 用途 | 路径与承载 | 首版行为 |
|---|---|---|
| 会话、动作、状态和事件 | `/v1/control`，双向 WS | 每个文本消息一个 UTF-8 JSON 对象，无额外长度前缀。单条重组后上限初值 1 MiB。禁止批请求及无回执的动作 |
| 连续视频或音频 | `/v1/media`，每个 streamId 一条独立 WS | 控制连接先申请，Host 再连接。Runtime 下发格式和二进制帧。媒体端点只读，拒绝输入和 RPC。见[媒体协议](07-media.md) |
| 跨端 Blob | `/v1/blobs/{blobId}`，短时单次下载 | 控制侧 `blob.open` 领取一次性授权，按 MIME、长度与上限读取。指定 `transport:"ws"` 时只传一条二进制消息，未指定时沿用 HTTP GET。禁缓存，过期重新观察 |
| 本机 App | Binder + 授权 FD | 拥有独立会话。短消息走 Binder，流和大对象走 FD，无需 PC 或回环 WS |

这里的 v1 标识传输路径版本。hello 单独协商业务协议版本。一个远程会话在普通操作、投屏、带声音投屏时，分别维持 1、2、3 条 WS。一次性下载和 ADB 部署不计入常驻数。多个会话可共享采集和编码，各自鉴权、排队和回收。屏幕录制与投屏可以由同一 Host 订阅分发。

**调度。** 接收循环只做校验与分派。长等待和动作执行独立调度，wait 尚未返回时同一连接能接受 cancel。当前控制端按入队顺序发送响应和事件，队列过载会关闭该连接。合并状态要在分配 seq 前完成。慢消费者不能拖住其他订阅。分开 WS 可隔离各自的发送队列，仍共享 ADB 与 USB 带宽，需要限制媒体速率。跨连接不推断到达顺序。

**绑定。** ADB 仅提供可达性。Host 先校验部署目标和对端，Runtime 校验部署时建立的会话鉴权材料。首期控制 WS 每条只绑定一个目标和一个会话。子连接由 Host 在 HTTP 请求或 WS 升级请求的 Authorization 头提交一次性短效凭证，绑定主体、runtimeId、sessionId、用途和对象 ID。原子消费，跨会话、重放、过期、已撤权均拒绝。禁止把凭证放到 URL、模型上下文、命令行或日志。设备入口仅供可信 Host 调用，拒绝浏览器页面直接访问。未来跨网络部署要求对端认证和加密的 WSS/HTTPS。

## 3. 从握手到断开

```mermaid
sequenceDiagram
    participant H as TS Host
    participant R as 终端 Runtime
    H->>R: 建立控制 WS 并认证
    H->>R: hello 版本、目标、支持的媒体格式
    R-->>H: 协商版本、runtimeId、支持的特性
    H->>R: session.open 权限、必需能力
    R-->>H: sessionId、可用能力、租期、恢复凭证
    H->>R: events.subscribe 事件类别
    R-->>H: 初始状态与同一时点的游标
    H->>R: control.acquire
    R-->>H: controlEpoch
    H->>R: media.open 视频订阅
    R-->>H: 流描述和短效绑定凭证
    H->>R: 凭一次性授权另开视频 WS
    par 持续观测
        R-->>H: event 窗口或能力变化
        R-->>H: 视频 WS 持续推帧
    and 操作
        H->>R: observe 后 act
        R-->>H: accepted
        R-->>H: event 动作状态变更
    end
    H->>R: media.close / control.release / session.close
```

### 可互操作的最小方法集

| 方法 | 参数和返回重点 |
|---|---|
| hello | 客户端列出支持的精确版本和媒体格式，选共同最高版本。无交集返回 INCOMPATIBLE_VERSION，不能只匹配主版本 |
| session.open / session.describe | open 指定 permissions 和 required。返回 sessionId、授权能力、表面、会话 leaseMs 和短效恢复凭证。describe 对应外部 describe，返回当前状态 |
| session.renew / session.resume / session.close | 分别续租、恢复、幂等关闭。续租不扩大权限。恢复必须校验原主体、凭证、实例与租期，成功后轮换凭证、废弃旧连接 |
| control.acquire / control.release | 在终端按控制域排他分配。被占用返回 CONTROL_BUSY。人工接管需宿主显式授权，撤销旧代次并确认旧写入退出 |
| observe | 指定 surfaceId、所需数据和可选图像预算。返回 Observation 及可选图片描述符。旧帧不能满足请求时给出原因 |
| act / wait / cancel | 使用相同的 actionId。wait 的 timeoutMs 为等待预算，0 表示查询。cancel 优先处理。三个方法均返回 Receipt |
| events.subscribe / events.ack | 订阅指定类别，首次取原子快照与游标，恢复可传 afterSeq。确认已消费的连续游标，超窗返回 RESYNC_REQUIRED |
| media.open / media.close | 选择已声明的 capability、surfaceId 或授权音源范围、格式。返回 streamId、格式、时间基准与绑定信息。close 幂等。失去权限时设备主动关流 |
| blob.open | 使用观察返回的 blobId 申请一次性二进制读取，返回 MIME、长度与受限绑定信息。过期后重新观察，不把新图伪装成旧观察 |

每条会话请求携带 runtimeId、sessionId。session.open 仅带 runtimeId 和开会话参数。操作相关字段直接放 params。启动、升级、停止进程归部署器管理，不在以上方法中。有效期、事件保留窗口、可用格式和消息上限由双方协商并返回实际值。建议实验初值为会话租期 15 秒、每 5 秒续租，连接失效立即撤写，静默失联最迟于租约超时撤写。实际停止时限另测。

## 4. 同一次点击，三种 ID

以下用[搜索框例子](01-agent-protocol.md)。每个 JSON 示例对应一个控制 WS 文本消息，省略升级和认证流程。首条消息发起连接协商。

```json
{"jsonrpc":"2.0","id":"q1","method":"hello","params":{"targetId":"lab-01","versions":["0.1"],"mediaFormats":["video/avc","audio/mp4a-latm"]}}
```

```json
{"jsonrpc":"2.0","id":"q1","result":{"targetId":"lab-01","runtimeId":"r1","version":"0.1","mediaFormats":["video/avc","audio/mp4a-latm"],"maxMessageBytes":1048576}}
```

取得 s1 的控制权并观察后，SDK 把 Agent 的操作加上上下文。q8 只匹配这次网络往返，a7 是动作去重键，o41 是本次决策的观察依据。

```json
{"jsonrpc":"2.0","id":"q8","method":"act","params":{"runtimeId":"r1","sessionId":"s1","controlEpoch":4,"actionId":"a7","observationId":"o41","action":{"type":"tap","target":{"ref":"n7"}},"expect":{"type":"focused","role":"editable"}}}
```

```json
{"jsonrpc":"2.0","id":"q8","result":{"actionId":"a7","status":"accepted"}}
```

独立事件可早于 Host 读取上面的响应。按 seq 消费，旧的 accepted 不得覆盖已记录的 matched。事件不是唯一证据，丢通知可以主动查询。

```json
{"jsonrpc":"2.0","method":"event","params":{"runtimeId":"r1","sessionId":"s1","seq":18,"type":"action.changed","data":{"actionId":"a7","status":"matched"}}}
```

```json
{"jsonrpc":"2.0","id":"q9","method":"wait","params":{"runtimeId":"r1","sessionId":"s1","actionId":"a7","timeoutMs":0}}
```

## 5. 重试、顺序与失败

**检查顺序。** 先验证主体和会话，再查动作账本。键为 (runtimeId, sessionId, actionId)。同一意图和观察返回已有进度，参数冲突返回 ACTION_ID_CONFLICT，不覆盖原记录。只有首次提交才继续检查 controlEpoch、授权、观察时效和目标。进入执行前先登记动作与条件监听，派发前再次检查。不能把旧 actionId 绑定新观察。会话在撤权和 resume 后保留去重状态。不得将淘汰的 ID 当作新动作执行。

**连续动作。** 为需要长期运行的客户端保留 `rk.seq.N` 这种 actionId 写法，N 是从 1 开始、没有前导零的十进制正整数，最大为 9007199254740991。每个会话按递增顺序派发，重试查询用原 ID。其他写法仍是普通 ID。两端用[同一组样例](../protocol/fixtures/control.json)区分这两类 ID，消息字段不变。

每个会话最多保留 4096 条回执。满时只可移除最早完成且结果已确定的顺序动作，并将已移除的最大序号记为下界。在查过现有记录后，小于等于该下界的序号一律拒绝执行（`ACTION_EXPIRED`），即使此前跳过了该号。移除后的 wait 和 cancel 返回 `ACTION_UNKNOWN`。普通 ID、在途动作和 unknown 回执保留至会话结束。无可回收记录时拒绝新动作（`ACTION_LIMIT`）。旧 Runtime 仍按原容量拒绝，禁止为恢复进度而给不确定的写操作另编新号。

| 场景 | Runtime 行为 | Host 行为 |
|---|---|---|
| 非法 JSON、未知方法、参数结构错误 | 返回标准 JSON-RPC error，例如 -32602 | 修正调用，不开启新输入 |
| 版本、连接、会话或订阅失败 | 约定 -32000，error.data.code 给出稳定原因。认证失败可直接断开 | 按原因重连、重新授权或重建订阅 |
| 写权过期、场景已变化、后端不可用 | act 返回 result.status=rejected 和 CONTROL_LOST、STALE_OBSERVATION 或 CAPABILITY_UNAVAILABLE | 重新观察或等待授权，不能静默换后端 |
| 只等了 1.5 秒，动作仍在进行 | 保持 accepted 或 dispatched，附 WAIT_TIMEOUT | 超时只终止等待。仍可查询或取消 |
| 断线后恢复同一实例和会话 | 旧连接不得继续写入。保留结果查询，恢复后必须重获写权并观察 | 先 wait 查询已有动作，禁止自动重放 |
| 终端已重启、账本不可查 | 拒绝旧会话 | 旧动作标记 unknown。新会话重新观察，需业务确认的副作用交给宿主 |
| 用户接管、取消与注入竞争 | 未派发可 cancelled；已派发返回最后确认阶段或 unknown，并报告部分效果 | 不把取消当作撤销已发生的动作 |

当 expect 未设置时，dispatched 是驱动能够确认的终点。设置后只在匹配目标时返回 matched。若条件在提交前已满足，首版保守返回 rejected、ALREADY_SATISFIED 与 injected=false，由调用方决定是否仍要执行。事件可唤醒复查，不能仅凭任意新帧认定成功。

## 6. 事件、连续媒体与动作怎样关联

- **事件序列。** 首版每个 session 一份过滤后的事件订阅，seq 为会话内递增安全整数。类型包括 capabilities.changed、surface.changed、control.revoked、action.changed、media.ended。状态合并发生在生成 seq 之前。重订阅若有缺口，重新读取状态和所有未决动作。禁止靠补播旧输入重建现场。
- **媒体订阅。** media.open 只申请一条轨道。分别授权视频、播放音和麦克风。每次订阅取得新 streamId。控制断开或恢复会话时关闭旧订阅并失效所有未用凭证，通过新控制连接重新申请。单条媒体连接断开仅结束该订阅。
- **实时决策。** Runtime 为可操作的候选帧推送 observation.available，包含 observationId、streamId、frameSeq、surfaceId 和 geometryVersion。Host 按会话、流和源端帧序号关联解码画面，允许通知与画面任一先到。无法确认对应关系时重新 observe。禁止把新观察套在模型看过的旧帧上。
- **权限收回。** 关闭订阅、销毁未读取图像、失效凭证。原始图像、音频或完整树不写默认日志。数据已交给客户端的部分无法追回，敏感画面在交付前处理。

### 数据面兼容和流量控制

- **普通动作与实时遥控。** 首版 tap、swipe、输入和取消都走控制 WS，手势按设备时钟执行。桌面连续触点扩展需独立协商，先验证控制 WS 上的有界队列与 MOVE 合并。只有测得延迟超标才增加专用输入连接。DOWN、UP、CANCEL 保序，所有路径共用 controlEpoch 和唯一输入执行器。撤权或断联时取消活动触点。
- **人工投屏触控。** 仅在 `input.touch.constraints.streamObservation` 为 true 时，Host 可请求 `observe({surfaceId: "main", include: [], streamId})`。需同一会话持有 `ui.observe`、`display.stream` 和 `control` 权限，且该流已发送首帧。返回主屏尺寸、几何版本和当前流的 `frame`，帧序号用于标识采样时的源端进度，不保证播放端已显示它。该观察只能用于坐标点击、滑动、长按、拖动、主屏幕和最近活动。流关闭、换流、前台进程或屏幕方向变化后拒绝旧动作。普通观察、节点操作、文本输入和实时决策的校验保持不变。
- **有限回放。** 首轮建议按会话缓存最近 256 条事件，协商时公布实际窗口。对端停止确认时，已编号事件不能静默覆盖。超出窗口则显式通知重新同步，最坏情况下关掉订阅并让客户端重建。恢复期间暂停新的写请求，仍允许查询、取消与释放。
- **按能力订阅。** Android 应用播放音使用 `{"capability":"audio.playback","sourceId":"all"}` 申请全部允许采集的应用，或使用 `sourceId: "uid:10123"` 申请指定 UID。授权、状态和开轨使用同一音源标识。缺少或无法解析标识时拒绝请求。媒体面只传获准的源。宿主停止显示音频时也要显式关闭音频订阅。

## 7. 新平台接入条件

实现握手、会话、能力发现、至少一种观察、明确的执行结果和控制权检查。只读目标可显式拒绝写入。实时订阅、媒体、节点、音频按能力协商。扩展方法和参数带命名空间与版本，未声明的行为拒绝，新增可选结果字段可忽略。[v0.1 协议实现](../protocol/README.md)包含 20 个原有方法和可选的模拟器扩展 `ios.app` 的请求与结果约定、11 类事件、两端编解码和 Host 传输。Kotlin 连接状态检查与业务执行分离。Android 已提供本地套接字上的控制 WS，按 Shell 实例生成部署凭证。会话支持 open、describe、renew、resume、close，租期 15 秒。恢复后轮换令牌，旧连接失去会话。已实现控制权、动作账本和事件回放。跨设备时钟校准仍属后续工作。

## 8. Android 适配器

通用会话、事件和媒体控制共用控制 WS。Android 的管理扩展统一经 `android.invoke` 进入。例子中的 runtimeId 和 sessionId 均来自当前连接。

```json
{"jsonrpc":"2.0","id":"42","method":"android.invoke","params":{"runtimeId":"r1","sessionId":"s1","operation":"device.info","params":{}}}
```

- 调用方显式申请 `device.read`、`device.manage`、`ime.manage`、`app.manage`、`network`、`files`、`diagnostics`、`clipboard`、`ui.observe`、`input.text` 和各条媒体所需权限中的子集。写操作还需 `control` 和当前 `controlEpoch`。部署凭证属于可信 Host。会话权限用于收窄一次任务的范围，不能隔离同一个已授权的 ADB 管理者。
- `android.invoke` 返回操作定义的对象，权限不足、后端不可用等通过 RPC 错误或对应适配器的操作结果报告。它没有动作去重语义，超时后先读回状态。媒体订阅通过 `media.configure` 调整编码参数，共享视频源拒绝单方改码率。
- 扩展事件有 `ui.changed`、`app.changed`、`device.changed`、`transfer.changed`、`diagnostics.changed`。文件进度只发给所属会话，诊断采样另要求写权。Shell 每会话最多保留 128 个事件，另有总长度限制。游标越界返回 `RESYNC_REQUIRED`。流状态由 `media.health` 查询，Runtime 诊断由 `runtime.health` 查询。
- 单张截图使用 `display.snapshot`。请求 `observe` 时在 `include` 中传 `"image"`，可传 `maxImageBytes` 限制原图大小。返回 `image:{blobId,mimeType}`，Host 使用当前会话的 `blob.open` 领取短效授权，凭证只放在独立连接的 Authorization 头中。每个会话最多保留一张待取图片，最多 8 MiB，5 秒内只可领取和消费一次。新截图、断开或过期会使原图失效。Android 另有 16 MiB 待取图片总量上限。MCP 请求还要有 `ui.observe`，用截图前后的两次读树核实对齐。图片不进入事件回放。
- 连续视频使用 `display.stream`。流帧通过 `observation.available` 绑定可执行的 observationId。具体动作和恢复语义见[输入](14-input.md)。

### GUI MCP 使用的兼容扩展

- 主屏描述可附正整数 `width / height`，描述和观察可附 `rotation`。线协议用 0、1、2、3 表示相对自然方向的四分之一圈数。MCP 在边界转换为 0、90、180、270 度，缺失时不推断。方向配置复用 Android `device.read / device.manage`，Host 在获得本次写权后调用，`wait.rotation` 按新观察核实。
- Android 控制动作按能力声明 `ui.scroll` 和 `input.hideKeyboard` v1。前者带 `ref` 和 `direction`。后者需 `ui.observe`，带 `imeId / focusId`，Shell 在执行前核对主屏、窗口列表完整性和两个唯一 ID，变化时拒绝并返回 `STALE_KEYBOARD`。MCP 的 `scrollTo` 由适配层组合受限动作，每步独立绑定观察和动作 ID。截图裁剪只发生在 Host。
- Android 可在 `hello` 结果声明 `uiChunks:true`。Host 仅在收到该声明后，给 `observe` 或 `android.invoke` 的 `ui.tree/windows/find/wait/stable` 请求外层 params 加 `uiChunks:true`。小响应保持原格式。若超过单条消息上限，Runtime 将这一次成功响应的完整 JSON 文本按序拆入 `{"jsonrpc":"2.0","method":"ui.chunk","params":{"id":"q1","index":0,"data":"…"}}`，最后以同 id 的 `result:{"uiChunks":分片数}` 结束。每条消息仍受 1 MiB 限制，分片不进入事件重放。未协商且超限时新端返回 `RESPONSE_TOO_LARGE`。
- Host 按当前连接的在途请求 id 独立接收，从 0 连续计数，核对结束计数和重组后的 id，再按原方法校验结果。乱序、缺片或断开不会交付部分数据。失败时丢弃分片，不自动重新采样。请求大小限制不变，超大的已知引用列表可改为重新读取整树。
- Android 的 `ui.observe.constraints.nativeCompact=true` 表示支持节点观察的可选布尔参数 `compact`。不传时按 Android 默认精简树读取。显式传 true 也取精简树，false 让系统额外包含无障碍不重要的视图。成功读取时回传显式请求的模式。此选项要求读取 nodes，不改变窗口范围、权限、截断标志或遮敏。旧版本可能不支持显式模式，未确认时不要假定已经切换。
- Android 的 `input.text.constraints.imeObservation=true` 表示主屏可在 `include` 的 `nodes` 之外请求 `ime`。需同时具有 `ui.observe` 和 `input.text`。返回的可选 `imeConnectionId` 标识一次普通的 ReinKit 输入连接，观察与写入都检查当前窗口。能力声明本身不保证有连接。缺少该字段时不可据此输入。绑定该观察的 `typeText` 只能向同一连接插入文本，切换编辑器、窗口或输入法会被拒绝，不重试或改走其他路径。模型只看到 `imeReady`，不接收连接标识。旧端不发送新 include 值。
- Android 的 `input.text.constraints.editorObservation=true` 表示支持 `observe(include: ["editor"])`。调用需要 `input.text`，仅支持主屏。成功后返回不透明的 `editorId`，不包含字段内容。未找到活动编辑连接返回 `NO_FOCUSED_EDITOR`，无法检查时返回 `EDITOR_UNAVAILABLE`。绑定该观察的 `input.keys`、`keyboard.press` 和 `ime.edit` 在派发前复核身份，变化时拒绝并报告 `STALE_EDITOR`。声明 `input.text.constraints.directKeyboard=true` 时，键盘操作也可只请求画面几何信息，由系统路由按键，无需提供编辑框或节点。缺少声明时不向旧端发送新的 include 值。旧端仍按原有权限和焦点规则工作。
- Android 节点观察附可选 `truncated`。旧 Runtime 缺该字段时，Host 不据此确认消失或建立变化基线。`input.text.actions` 可声明 `ui.setText`，活动编辑连接就绪时另有 `ime.action`。提交使用 `action: "default"` 并核对包名。Android 应用操作复用 `android.invoke` 和既有 `app.manage`，无新增 Binder 方法。
- iOS 模拟器可声明 `app.manage`，通过同一控制连接受理 `ios.app`。请求带会话绑定与 `op`，`current` 返回 `appId`，`status` 需 `appId` 并返回 `state`。`launch / stop / restart` 另需 `appId` 和 `controlEpoch`，在 Runner 写出前复核写权，成功返回 `dispatched:true` 并使旧观察失效。未授权、旧 Runtime 和 USB 目标不提供本能力。应用调用由 Host 以 MCP 的动作 ID 防重，不能借用线协议 `wait` 查询应用管理命令。
- iOS 另在 `act` 扩展 v1 下提供 `input.doubleTap`（x、y）、`input.replaceText`（text）、`input.clearText` 与 `input.submit`（空参数）。编辑操作都要求 `input.text`。平台声明与 Agent 参数的映射见[三端矩阵](20-mcp-matrix.md)。
