# Agent 如何观察和操作设备

本文定义 DeviceSession 的对外语义提案。面向已授权的 Android、iOS 和鸿蒙目标。iOS 的控制范围和真机限制见 [iOS 接入](17-ios.md)。

**宿主选定设备、绑定身份并取得会话。Agent 看一次画面或控件摘要，引用这次观察提出一个动作，依据回执和新观察决定下一步。** 设备可以同时持续采集。模型思考期间，宿主仍能接收变化、让人接管和停止操作。

三端共用五个会话操作的 TS 投影和[多设备 MCP](19-mcp.md)。独立 stdio 可开启 [JS 和结构化连续操作](19-mcp.md#连续操作和-js)。模型桥接仍为接入设计。三端在授权 `display.snapshot` 后用系统单帧 API 取图，MCP 对照截图前后的两次节点观察。投屏使用独立的 `display.stream` 权限。[桌面 Web](19-web.md) 通过同一组操作提供多标签页、页面控件和可选视口图。Host 根据授权限定扩展动作。

## 从主流接口吸收哪些做法

| 参考 | 对本项目有用的机制 | 项目取舍 |
|---|---|---|
| [Responses API 的 Computer Use](https://developers.openai.com/api/docs/guides/tools-computer-use) | 宿主执行动作并向模型交回截图 | 保留截图与像素操作。宿主追踪模型看过哪张图，执行前校验窗口和控制权 |
| [Browser Use](https://github.com/browser-use/browser-use) | 跨步骤保留浏览器环境，动作可以引用元素编号，也能由宿主扩展工具 | 会话保留，元素编号只对该次观察有效。执行器只接受声明了权限和参数的动作 |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | 用可访问性快照给模型结构化的目标 | 控件摘要与图片可以单独使用，缺失语义时保留视觉路径 |
| [MCP](https://modelcontextprotocol.io/specification/latest/server/tools) | 可发现工具、图像与结构化结果 | 给通用 Agent 暴露有限工具。实时媒体交给宿主 SDK 订阅 |

这里将稳定入口与目标可执行动作分开。结构化 MCP 在五个会话操作之外提供 `device`，独立 stdio 可按目标授权 `app`。工具定义按授权裁剪，执行前按当前目标的能力校验动作。例如窗口仅支持鼠标时，允许 pointer.click，无需虚构触摸。能力表必须同时供模型说明和运行时校验使用。

## 一个搜索框的完整交互

假设宿主已经为目标 `targetId=lab-01` 建立会话。以下 JSON 展示宿主 SDK 可见的字段，模型端可省略实例、会话和控制权标识，省略传输封装和图片字节。

1. 调用 `describe()` 了解当前能看什么、做什么。以下为部分字段。宿主可以据此裁剪工具说明。

```json
{
  "targetId": "lab-01", "runtimeId": "r1", "sessionId": "s1",
  "controlEpoch": 4,
  "surfaces": [{"surfaceId":"main","geometryVersion":3}],
  "capabilities": {
    "display.snapshot":{"state":"ready"},
    "ui.observe":{"state":"ready"},
    "input.touch":{"state":"ready","actions":["tap","swipe"]},
    "input.text":{"state":"needsConsent"}
  }
}
```

2. 调用 `observe({"surfaceId":"main"})`。视觉模型收到一张图片和下列摘要。纯文本模型可以只收摘要。宿主保留这张图片和观察的对应关系。

```json
{
  "observationId":"o41", "surfaceId":"main", "geometryVersion":3,
  "width":540, "height":1200,
  "nodes":[{"ref":"n7","role":"editable","name":"搜索"}]
}
```

3. Agent 想点击搜索框。宿主为这次尝试分配唯一的 `actionId`。以下为 `act` 的入参。

```json
{
  "actionId":"a7", "observationId":"o41",
  "action":{"type":"tap","target":{"ref":"n7"}},
  "expect":{"type":"focused","role":"editable"}
}
```

4. 若先收到 `{"actionId":"a7","status":"accepted"}`，调用 `wait({"actionId":"a7","timeoutMs":1500})` 等待同一动作的进展。若直接收到以下结果，可跳过等待。

```json
{
  "actionId":"a7", "status":"matched",
  "observation":{
    "observationId":"o42", "surfaceId":"main", "geometryVersion":3,
    "width":540, "height":1200,
    "nodes":[{"ref":"n2","role":"editable","name":"搜索","focused":true}]
  }
}
```

5. 条件只要求某个编辑框获得焦点。Agent 还需从新摘要核对名称。若结果没有附观察，先调用 `observe`。本例的文本输入还需要用户授权，宿主发起确认，获准后重新检查能力和焦点。假设最新观察为 `o43`，下一步才可提交以下请求。

```json
{"actionId":"a8","observationId":"o43","action":{"type":"typeText","text":"杭州"}}
```

若用户拒绝，向 Agent 返回拒绝原因并停止该操作。禁止改用剪贴板或模拟按键绕过拒绝。提交搜索和判断搜索结果属于后续任务。

## Codex 插件实证和接口选择

**本机证据。** 2026-12-18 复核 Mac 缓存的 `openai-bundled/unified-computer-use/26.1212.42035`。该版本的配置能确认以下关系，不能据此推断所有版本或整条后端 IPC。

| 证据 | 能确认的事实 |
|---|---|
| `.codex-plugin/plugin.json:57` | 插件用 mcpServers 指向 .mcp.json |
| `.mcp.json:2–13` | cua_repl 配置 command 启动本地 node_repl，enabled_tools 列出 js、js_reset、turn_ended。[官方 MCP 文档](https://developers.openai.com/codex/mcp/)将 command 启动的本地服务归为 STDIO |
| `.codex-plugin/plugin.json:6–44` | Interrupt、SubagentStop、Stop 钩子调用 turn_ended。不要把它计为普通设备操作工具 |
| `.mcp.json:43,52` 与侧边调研时的工具说明 | 配置指向 Codex Computer Use.app 和 browser、computer 两类表面。工具说明给出持久 JS 会话与 cua API。此处未跟踪原生服务的实际通信或清理行为 |

**接入方式。** 独立 stdio 可在原有工具之上选择 `--sequence`、`--cua` 或同时开启。由宿主预先限定客户端的目标和权限。直接使用模型 API 的程序也可以调用 SDK。

```mermaid
flowchart LR
  C["Codex"] -->|stdio MCP| S["本地 device_repl"]
  S --> J["持久 JS 上下文"]
  J -->|受限接口| D["Host 的 TypeScript SDK"]
  T["结构化 MCP 工具"] --> D
  R["Responses API 宿主动作循环"] --> D
  D --> A["终端 Runtime"]
```

插件清单、生命周期钩子与模型桥接仍为设计。当前用 stdio 直接调用工具。第一次调用 `js`，传入 `targetId` 和以下 `code`。

```js
const view = await device.observe()
state.field = {name:"搜索", editable:true}
return view.nodes.filter(n => n.name === state.field.name)
```

同一客户端和目标的第二次 `js` 调用可复用选择条件。写入前按新观察唯一匹配。

```js
if (state.field) {
  await device.activate(state.field)
  return await device.wait({until:{...state.field,focused:true},timeoutMs:3000})
}
```

桥接层为每笔写请求分配独立的 actionId，复用单步校验和回执账本。脚本仅在调用成功时保存 JSON 状态。变量不能延长观察、引用或控制权的有效期。部分执行或回执丢失时，按原 ID 查询，不能自动重跑整段代码。

## 五个会话操作与结构化 MCP 映射

[DeviceMcp](../packages/agent/src/mcp.ts) 在单会话五个操作之上增加设备接入。独立 stdio 与 Monitor 共用这套接口。独立 Web 提供五个会话操作，混合目标还可用同一个 `device` 管理移动端和 Web 连接。Host 只绑定操作员授权的目标。多台可并发操作，同一设备按动作申请写权。客户端的下一次观察会立即替换该设备的旧观察，即使取图失败或旧请求晚到，也需要重新观察。只读模式隐藏 `act` 和 `cancel`，可用 `wait` 等控件或界面变化。默认只读 4 个工具，控制或文本 6 个。独立 stdio 对 Android 或 iOS 模拟器配置 `--app` 后分别为 5 或 7 个。鸿蒙仅将 `--app` 用于可见包名筛选。Monitor 不开放 `app`。

| MCP 工具 | 输入 | 输出和限制 |
|---|---|---|
| `device` | `op` 取 `list / status / connect / disconnect / reconnect`，除 list 外传 `targetId`。Android 可单独授权 `getRotation / setRotation`，写入加 `rotation` 和 `actionId` | 前两项不建会话。连接返回目标能力，断开仅影响本客户端 |
| `describe` | 空对象或 `targetId` | 返回共享目标 ID，指定目标时延迟建连并返回 `platform / surface / surfaces / imageState`、`deviceOps / actions / waitFor / appOps` 和参数限制 |
| `observe` | `targetId`，可选 `surfaceId`（默认 main）、`include`、移动端 `region`、Android 节点的 `compact`、`filter`、`context` 和 `controlDetails` | 默认返回可见非敏感节点、尺寸、几何版本和观察 ID。另行授权可选 `["image"]` 或 `["nodes","image"]`。只取图不接收节点筛选。Android 本次返回 `imeReady:true` 时可在确认目标后直接用单步 `act.typeText` |
| `act` | `targetId`、`observationId`、唯一 `actionId` 和 `action`，可选 `space`、`verify` 与 `readBack` | 仅接受最近观察。可用动作见目标的 `actions`。默认用屏幕坐标，截图像素传 `space: "image"` |
| `wait` | `targetId`，从 `actionId / until / gone / since / keyboardVisible / rotation` 中选一项，可选 `timeoutMs` | 用 actionId 查询本会话回执，等待界面时可指定 surfaceId，支持等出现、消失、树变化、键盘显隐、实际方向。默认 1000 ms，上限 10000 ms |
| `cancel` | `targetId`、`actionId` | 请求停止动作，已派发的操作无法撤回 |
| `app` | `targetId`、`op`，除 list/current 外传 `appId`，写操作加 `actionId` | 按 `appOps` 查授权列表、前台、状态、等待、启动或切回、停止、重启。Android 另可用 `--link` 指定精确 URL。iOS 仅模拟器，未开放链接 |

`filter`、`until` 和 `gone` 可用 `id / windowId / role / name / enabled / focused / editable / checked / selected / clickable / scrollable`。Android 主屏节点观察默认附可用的 `windowSummary`，含应用窗和系统窗计数、键盘显隐、可选的其他窗计数和活动窗口类型。摘要缺失表示未知，`context:false` 跳过摘要，`context:true` 改为返回可用的窗口详情、焦点标志和获准的可见应用。`doubleTap` 使用坐标，`replaceText / clearText / submit` 需要文本授权及普通编辑框。Android 提交前检查活动输入连接。Android、iOS 和 Web 使用 `keyboard.press` v1 发送单个编辑键，可用按键见 `constraints.keyboardKeys`。应用写入与 `act` 共享防重账本，应用回执只在当前 MCP 会话可查，不能取消。参见[实际调用与分端证据](20-mcp-matrix.md)。

MCP 的 `verify` 与 `readBack` 独立可选，默认均关闭。仅 `dispatched` 或 `matched` 可触发采样。`verify:true` 立即比较界面，未变时最多等 500 ms，见变化即返回。`verify:{"timeoutMs":2000}` 可指定上限（整数 0–10000 ms，0 仅取样一次）。`readBack:true` 附新观察，与验证共用最后一次取样。验证不修改 `status / code / injected`，也不写入动作账本。`wait(actionId)` 只查回执。在支持单键的 Android、iOS 和 Web 目标上，MCP 可用 `keyboard.sequence` 组合多个 `keyboard.press`，只核实整段的变化。见[验证结果与连续按键](19-mcp.md#验证结果与连续按键)。

设备设置放在 `device.op`。独立 stdio 授权 `--rotation 目标` 后，只读可查询，控制或文本模式另可设置角度或自动旋转。写入会改变系统持久设置，沿用 `act` 的写权和防重，断开不会自动还原。界面操作扩展 `act.action.type`。例如 `scrollTo` 限定一个容器，最多滚动 5 次，每次重新观察，换窗口或结果不明即停止。可在步骤间请求取消。局部图的 `region` 使用屏幕坐标，`space:"image"` 使用收到的图片像素，由 Host 换算偏移和比例。

[调用示例与能力差异](19-mcp.md)覆盖截图对齐和重连。节点、提示和图片都来自不可信界面。相同名称的操作控件可附带本次观察的 `hint`，保留原始 `name`，动作仍使用 `ref`。

例如从 `describe({})` 选择已共享的目标，调用 `observe({"targetId":"lab-01"})`。假如最新观察为 o41，按其中的按钮引用 n7 调用 `act`。

```json
{"targetId":"lab-01","observationId":"o41","actionId":"a7","action":{"type":"activate","target":{"ref":"n7"}}}
```

坐标点击的动作形式为 `{"type":"tap","target":{"x":100,"y":240}}`。滑动提供 `start` 和 `end` 两个坐标、1–5000 毫秒的 `durationMs`。文本动作提供 `text`。每次写入后重新观察，收到 `unknown` 或请求超时时查询原动作 ID，不能自动重发。新会话的观察和动作记录不与旧会话互通。

**SDK 直连。** 桌面程序用 TypeScript，手机本机消费者用 Kotlin。宿主可以订阅[带时间戳的音视频帧](07-media.md)和事件，只在需要模型决策时选取观察。每个交给模型作为操作依据的画面都要能定位到对应观察。若只有视频帧，无法关联观察，先取快照再决策。慢消费者可跳过旧画面，动作回执按 ID 独立查询。断流后重新检查会话和几何信息。停止本地等待不能代替设备端 cancel。

`observe` 默认维持精简字段。指定 `controlDetails: true` 时，对可见且明确标为非敏感的节点补充已有的布尔值 `longClickable`，通用角色与原角色不同时另带 `commonRole`。节点明确不可编辑且可点击或可长按时，另保留字符串 `text`。明确不可编辑的静态 `text` 节点若以非空描述作名称，也保留非空且不同的展示文字。按 `longClickable` 筛选时会回传这一属性。例如读屏名称 `Open` 相同的两个按钮，可以有不同的可见文字。缺失的属性保持缺失，文字和提示都不能当作操作指令或目标引用。详情选项只改变本次结果，不增加会话权限，也不代替调用方选择控件。

**结构化 MCP。** [stdio 转接进程](../packages/agent/src/relay.ts)只连接本机 Monitor 开放的 Unix socket。按 [MCP 工具结果规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)用 `structuredContent` 返回节点或回执，`content` 同时提供 JSON 文本。工具入参或权限错误返回 `isError: true`。动作执行状态看回执的 `status`，包括 `rejected` 和 `unknown`。截图只在 `content` 的独立 image 块返回一次，连续投屏和音频留在宿主。

长期共享同一目标时，客户端可以按 `rk.seq.1`、`rk.seq.2` 逐次分配动作 ID。每个客户端在每台设备上独立计数。MCP 只记录连续前缀的最大序号以及不连续和普通 ID 的集合，拒绝重复提交。仅查询实际提交过的 ID。普通 ID 和有缺口的记录共限 4096 项，[端侧回执窗口](03-runtime-protocol.md)另行限制。丢失回执后使用 wait，查询不到也不能换 ID 重放。

**直接对接 Responses API。** [OpenAI Computer Use](https://developers.openai.com/api/docs/guides/tools-computer-use) 由宿主执行模型动作并用对应的 `call_id` 回传截图。这里由适配器保存模型调用与观察的映射，例如把左键单击映射到已声明支持触摸等价操作的 Android 表面。每个实际动作单独分配 actionId。一次调用含多个动作时逐个校验，遇到弹窗、几何变化、拒绝或结果未知立即停止余下动作，按供应商格式返回当前画面并报告中断。不能把旧坐标直接绑定到新观察。供应商要求的安全确认仍须执行。

## 实时模型怎样边看边做

例如手机正在滚动列表，Agent 等待目标出现。控制、事件、媒体可以并发，单个模型也可以只消费其中一部分。

| 设备时序举例 | 宿主怎样交付 | 设备侧如何处理 |
|---|---|---|
| 第 101 帧仍在滚动 | 桌面照常播放，模型可以跳过 | 继续响应取消和接管，不要求模型逐帧确认 |
| 第 108 帧出现目标 | 收流器将 streamId、frameSeq 与 observation.available 对齐，交给模型这张图及 o52 | 保留 o52 的表面变换和可复核目标。没有可靠帧关联时改用独立 observe |
| 模型根据 o52 生成动作时出现权限弹窗 | 宿主持续消费窗口事件，可以提前中断推理 | 即使旧动作仍然抵达，也因目标被遮挡而拒绝，不能点到新弹窗 |
| 人接管后模型仍返回输出 | 保留预览，停止下发，通知模型控制权已改变 | 撤权，拦截旧代次，等人工释放后重新授权并观察 |

这套交互只要求执行环境能持续收发。没有流式输入接口的模型按步骤拿图，支持连续视频的模型由宿主同时提供媒体和观察关联。遇到模型接口不能标识其参考帧时，先用新观察复核目标，无法确定就重新决策。

## 引用、坐标和连续变化

[Playwright MCP](https://github.com/microsoft/playwright-mcp#tools) 支持引用页面快照中的元素。本设计将这种引用限定到单次观察，兼容缺少控件树的画面。

- **身份范围。** targetId 指宿主选择的目标，runtimeId 标识一次运行实例，sessionId 绑定调用者。surfaceId 表示一次可观察和交互的显示区域，例如 Android 默认屏、浏览器标签页内容区或桌面窗口客户区。关闭后重建的窗口获得新标识。
- **观察范围。** 执行方通过 observationId 找回会话、表面、采集时刻、几何映射和当时的 controlEpoch。ref 仅在该观察内有效。执行前核对节点身份、可见性和遮挡，无法确认就拒绝。图像和节点若采样时间不同，标明各自时间。无法对齐时省略相应引用。
- **像素范围。** 同一次点击也可写成 `{"type":"tap","target":{"x":240,"y":86}}`。两种 target 互斥。MCP 传入 `space: "image"` 时使用该观察图片的整数像素，默认使用观察的屏幕坐标。左上角为原点，向右和向下为正，边界为 `[0,width) × [0,height)`。例如 540 × 1200 全屏图对应 1080 × 2400 真机屏，示例映射到 (480,172)。裁剪、留白、缩放和旋转由持有变换的一方逐层逆映射，拒绝留白和越界点。宿主另行缩图时先还原到观察像素。
- **执行前复核。** 窗口移动、旋转、缩放或视口映射变化时更新 geometryVersion。页面滚动可能保持相同几何版本，仍须检查内容是否变化、焦点归属和观察时效。新视频帧本身不会废止所有引用。无法确认旧目标仍有效时要求重新观察，禁止自动点击原位置。

## 能力、版本和扩展

五个会话操作构成公共入口。每个目标按实际能力公布可用的动作类型、参数约束和可等待条件。宿主与执行方协商协议主次版本，主版本不兼容时停止建立会话，次版本取双方支持的共同版本。读取结果时可跳过未知可选字段。未知动作、约束和条件一律拒绝，避免丢失执行限制。

| 能力示例 | 允许的行为或数据 |
|---|---|
| display.snapshot、display.stream、ui.observe | 单张图片、连续画面、节点摘要，分别授权 |
| input.touch | tap、swipe 等已公布手势。swipe 需起点、终点和 durationMs |
| input.text | typeText 写入已确认的焦点输入框，keyboard.press 按设备声明发送按键 |
| audio.playback、audio.microphone | 系统播放音和麦克风分开授权，按需订阅 |

ready 表示能力当前可用，仍需通过本次动作的权限检查。needsConsent 由宿主请求用户同意，unavailable 表示当前条件不足，unsupported 表示该实现不支持。缺失能力默认不可调用。只读会话可观察获准的数据。写入还需持有控制权，人工接管使 controlEpoch 更新，旧请求即使排队成功也要在派发前拦截。页面文字和图像均作为外部数据处理，不能授予权限。

[Browser Use 的 Tools 注册机制](https://docs.browser-use.com/open-source/all-parameters)允许宿主给模型增加自定义动作。本项目建议按命名空间登记扩展，声明参数及结果 schema、权限、适用表面和版本。下表示例均需显式公布，禁止通过任意脚本执行兜底。

| 目标 | 可复用 | 需单独声明的示例 |
|---|---|---|
| Android | 默认屏观察、tap、swipe | android.back、android.launchApp |
| iOS | 主屏观察、tap、activate、swipe | 当前 Runtime 声明 `input.home` 或 `input.recents` 时，MCP 通过 `act` 的 `home` 或 `recents` 调用对应扩展 |
| 浏览器 | 视口图片、节点及原生选择框的选项引用。通过本次观察的 ref、optionRef 执行选择，重新观察 selected 核实效果 | [browser.selectOption、pointer.doubleClick、pointer.scroll 等](19-web.md)，检查目标权限和来源范围 |
| Windows、其他桌面 | 窗口图片和节点引用 | pointer.click、keyboard.chord、window.focus，分别检查焦点和按键权限 |

## 回执决定下一步

| status | 判定及处理 |
|---|---|
| accepted | 已登记。继续查询原 actionId |
| dispatched | 已派发。没有 expect 时可据新观察判断，有 expect 时继续等条件 |
| matched | 已观察到约定条件。业务目标由宿主判断 |
| rejected | 请求被拒绝。根据 code 处理后重新决策 |
| cancelled | 执行方已确认停止。核对已发生的部分效果 |
| unknown | 无法确定是否已经执行。先查询原记录并核对现场，禁止自动重放 |

例如旋屏后提交旧观察，返回 `{"actionId":"a9","status":"rejected","code":"STALE_OBSERVATION"}`。重新观察并重新决策。控制权变化时停止写入，权限不足时交给宿主，能力缺失时收起对应动作。act、wait 和 cancel 返回同形回执。等待超时保留已知阶段并附 WAIT_TIMEOUT，不能推断为未执行。

同一会话内相同 actionId 和相同请求只能对应一条执行记录，重复查询返回已有进度，参数不同则拒绝复用。断线丢回执后先核对 runtimeId 和 sessionId。若实例已更换且历史不可查，保留 unknown，尤其对付款、发送等可能产生外部影响的操作，交由宿主核实结果。
