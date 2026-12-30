# GUI MCP 接入与验证

**[三端能力矩阵与可复制调用](20-mcp-matrix.md)**　查授权、分端差异、实测证据和已知限制。独立 stdio 按授权和目标默认提供 4、5、6 或 7 个工具。

**通常只用三个工具。** 用 `device` 找到并连接已共享的设备，用 `observe` 读控件或截图，用 `act` 交互。连接结果已包含可用动作。授权应用管理后，用 `app` 查应用、切前台和管理进程。需要复查能力、等待变化或中断时再用 `describe`、`wait`、`cancel`。同一个客户端可以连接多个平台，每次操作都指定一台设备。 下文的 describe、cancel 是默认接入的工具名，移动端 [CUA 模式](#连续操作和-js)把它们归入 device。

## 跨端调用

移动端和 [Web](19-web.md) 使用同一组基础调用。混合目标可用 `device` 列举、连接和断开，独立 Web 入口仍可用 `describe({})` 列举并延迟连接。每次调用均按目标单独核验权限。

- `describe` 返回 `platform`、`surfaces`、`actions`、`waitFor`、`constraints` 和 `imageState`。旧的 `image` 字段保留各端原有格式。
- `observe({targetId,surfaceId:"main",include:["nodes","image"]})` 同时请求控件和截图，默认只取控件。移动端只接受 main，Web 的各标签页有独立的 surfaceId。支持 `filter` 和 `context`。Web 旧参数 `image:true` 与 `include` 二选一。
- `act` 可带 `verify:true` 等待界面变化，默认上限 500 ms，也可用 `verify:{"timeoutMs":2000}` 指定上限。带 `readBack:true` 获取新的控件引用。用 `wait` 查询动作回执，或按 `until`、`gone`、`since` 等待同一界面上的变化。控件引用只对当次观察有效。
- 输入文字用 `{type:"typeText",text:"你好"}`，单次按键用 `{type:"keyboard.press",version:"1",params:{key:"Backspace"}}`。按键需文本授权，支持范围见 `describe.constraints.keyboardKeys`。Android 和 iOS 需要观察到普通编辑框已聚焦。Web 也支持对页面按键，仍受目标和焦点检查约束。MCP 不授予模型管理系统输入法的权限。

## 接入

- **Monitor** 在「MCP」面板选机并启动共享。取消「允许操作设备」可只读。输入和完整截图分别授权，见[面板说明](16-monitor.md#本机-mcp-服务)。
- **独立 stdio** 在仓库根目录首次执行 `make init` 和 `make build-ts`。由可信宿主配置 Node 和启动参数。示例中的设备号要换成已授权目标，客户端每次启动一个进程。

```sh
node packages/agent/dist/server.js --stdio --control --image emulator-5554
```

`--view` 只读，默认提供 `device / describe / observe / wait`。`--control` 允许触控和设备支持的系统导航，`--text` 在此基础上增加文本输入。两种控制模式都提供 `act / cancel`。三者选一。可追加 `--image` 授权完整截图，**画面可能包含敏感信息**。各端使用独立截图权限，无需投屏或 FFmpeg。最后提供一个或多个设备标识。Android 使用序列号或 [ADB 目标](02-host-sdk.md#android-设备源)，iOS 使用 `ios:<UDID>`，鸿蒙使用 [HDC 目标](18-harmony.md)。Android 需要已部署的 Runtime。独立接入 iOS 可先运行 `make ios-start UDID="$UDID"`，Monitor 可按需启动所选模拟器的 Runner。

**方向配置仅限独立 stdio 的指定 Android 目标。** 在模式和可选的 `--image` 之后、设备清单之前加 `--rotation emulator-5554`。只读可用 `device.getRotation`，控制或文本模式还可用 `device.setRotation`。实际支持情况看 `describe.deviceOps`。未授权仍可在有数据时从 `observe.rotation` 读取实际角度。

**应用授权只在独立 stdio 配置。** 在模式和可选的 `--image` 之后、设备清单之前，每个应用单独指定 `--app 目标 应用`。以下示例还授权一个只能向该 Android 包打开的精确链接。

```sh
node packages/agent/dist/server.js --stdio --text --image \
  --app emulator-5554 dev.example.demo \
  --link emulator-5554 dev.example.demo demo://details/42 \
  emulator-5554
```

Android 和 iOS 模拟器获准后新增 `app`，只读共 5 个工具，控制或文本共 7 个。只读允许 `list / current / status / wait`，控制可用 `launch` 启动或切前台，还可 `stop / restart`。只有 Android 额外授权 `--link` 才可 `open`。iOS 模拟器没有 `open`，USB iPhone 不开放应用管理。鸿蒙仅用 `--app` 筛选观察中可见的包名，不增加工具，不能从窗口推断前台。Monitor 面板提供 4 或 6 个工具。

宿主决定可见范围。服务接受预先选定、稍后上线的设备。已运行的客户端不能添加新地址、安装程序、执行命令或读取凭据。鸿蒙目标映射成 `harmony-1` 等别名。停止共享会关闭客户端会话。

## 调用示例

下表给出 MCP 的工具名和 `arguments`。每次从响应取实际的设备 ID、观察 ID 和引用，示例 ID 只展示传参方式。

| 要做什么 | 工具 | 参数 |
|---|---|---|
| 查看授权设备 | `device` | `{"op":"list"}` |
| 连接并查看能力 | `device` | `{"op":"connect","targetId":"lab"}` |
| 查授权应用 | `app` | `{"targetId":"lab","op":"list"}` |
| 启动或切前台 | `app` | `{"targetId":"lab","op":"launch","appId":"dev.example.demo","actionId":"rk.seq.1"}` |
| 核对前台 | `app` | `{"targetId":"lab","op":"wait","appId":"dev.example.demo","state":"foreground","timeoutMs":5000}` |
| 找可见按钮 | `observe` | `{"targetId":"lab","filter":{"role":"button","name":"确定"}}` |
| 按这次观察的引用操作 | `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.2","action":{"type":"activate","target":{"ref":"n7"}}}` |
| 等待指定控件 | `wait` | `{"targetId":"lab","until":{"name":"详情"},"timeoutMs":3000}` |
| 补一张截图 | `observe` | `{"targetId":"lab","include":["nodes","image"]}` |
| 按截图像素点击 | `act` | `{"targetId":"lab","space":"image","observationId":"o3","actionId":"rk.seq.3","action":{"type":"tap","target":{"x":160,"y":240}}}` |
| 查询原动作回执 | `wait` | `{"targetId":"lab","actionId":"rk.seq.3"}` |
| 断开当前客户端连接 | `device` | `{"op":"disconnect","targetId":"lab"}` |

**连接和权限**　`device.list` 和 `device.status` 只探测授权范围，均不创建控制会话。传输可达和会话存活分开报告。直连鸿蒙 Connect 在连接前为 `unknown`。会话已掉线时返回 `lost`，显式用 `reconnect` 重建。旧客户端仍可用 `describe({})` 列 ID，指定目标的 `describe` 和 `observe` 仍支持延迟连接。只查状态用 `device` 的 `status`。

**看界面**　默认只取可见非敏感节点。设置 `context:true` 可查可见窗口编号、焦点标志和授权范围内的可见应用。用 `filter`、`wait.until` 或 `wait.gone` 按 `id / windowId / role / name / enabled / focused / editable / checked / selected / clickable / longClickable / scrollable` 精确组合匹配。`wait.since` 传最近一次完整节点观察的 ID，等待树或几何变化。保留端侧角色，也可按 `button`、`textbox`、`text` 等通用名称查询。需要区分同名按钮时加 `controlDetails: true`，查看端侧提供的属性和通用角色。Android 的静态 text 节点可能以固定描述作为 name，详情中会额外保留非空且不同的展示文字 text，仅限可见、非敏感且明确不可编辑的节点。wait.since 能感知这个值变化，复核具体值时仍需用详情观察。iOS 同名 Button 可附消歧提示，缺少的点击属性保持缺失。等待超时返回 `matched: false` 和 `WAIT_TIMEOUT`。新观察或等待控件使旧引用失效。界面文字和图像只能作数据使用。

**Android 树**　默认由 Android 精简。确认窗口和页面正确、树未截断，仍缺少可见目标时，用一次 `observe({compact:false})` 请求更多视图。支持时 `describe.constraints.nativeCompact` 为 true，成功时返回 `compact:false`。也适用于 JS 的 device.observe 和 device.view。仅请求图片时不可指定。两种模式都保留整棵系统树，投影时逐节点过滤不可见和敏感内容。可见后代保留自身 ref 和原始 parent，即使对应父项未展示。`within` 和局部变化查询可以沿不可见父项的引用经过它，仅用公开节点匹配条件。缺少可见父项时，不推断直接同级关系。模式不切换窗口，也不会改变后续普通读取。wait.since 和 verify 复用基线模式，独立的选择器写入仍用默认树，额外视图需用本次 ref 单步操作。

**Android 窗口**　默认主屏节点观察可带 `windowSummary`，例如 `{"application":1,"system":1,"active":"application","keyboardVisible":true}`。application、system、可选的 other 是窗口数。同一应用可以有多个窗口。只有唯一活动窗口时才报 active 类型。键盘显隐单列，不能据此推断输入连接、遮挡或该按返回。只返回当前窗口的节点，不混入其他窗口的控件。

窗口摘要来自紧随树的一次独立元数据读取。数据不完整或不可用时省略，缺失表示未知。`context:false` 跳过这次读取，纯图和程序写入内部的定位也不查摘要。`context:true` 改为返回 context 详情，可查窗口编号、层级、边界和焦点，不能据此取得其他窗口的节点。默认等待成功才附摘要，`wait.since` 仍比较树与几何。专门等键盘用 `wait.keyboardVisible`，它和 `readBack:true` 沿用详细 context。

**按能力执行**　`describe` 返回当前目标的 `deviceOps`、`actions`、`waitFor`、获准时的 `appOps` 和 `constraints`。混合目标时 `tools/list` 提供可用参数的并集，按设备声明选取。下表为当前实现上限，部署的旧版本可能更少。写入在校验后按次申请和释放控制权。详细输入见[工具定义](../packages/agent/src/schema.ts)。

| 操作 | Android | iOS | 鸿蒙 |
|---|---|---|---|
| 读树、筛选、等待、点击、激活、滑动 | 支持 | 支持 | 需 UITest，引用点按支持可点击节点或普通编辑框 |
| 截图 | `UiAutomation.takeScreenshot()` | `XCUIScreen.main.screenshot()` | UITest `screenCap`，仅离线验证 |
| `typeText` | MCP 最多 4096 | 最多 1024 | 最多 512，字符范围见目标声明 |
| `keyboard.press` | 回车、退格、方向等逻辑键 | 回车和退格 | 未声明 |
| `keyboard.sequence` | 同一编辑框连续按键 | 回车和退格可组合 | 未声明 |
| `clearText / replaceText / submit` | 需文本授权，提交另需活动输入连接 | 需软件键盘，清除原文上限 128 字符，提交为 Return | 未声明 |
| `doubleTap / longPress / drag` | 支持 | 支持 | 未声明 |
| 滚动、查找 | `scroll / scrollTo`，可按容器语义滚动 | `scroll / scrollTo`，容器内纵向滑动 | 未声明 |
| 键盘 | 可见性等待，核对窗口后可 `hideKeyboard` | 根据可见键盘节点判断，不提供通用收起操作 | 未声明 |
| 系统导航和缩放 | `back / home / recents / pressKey / pinch` | `home / recents` | UITest 支持导航键时提供 `home / back / recents` |
| 方向 | 等实际角度，方向配置另需授权 | 未声明 | 未声明 |

长按传 `target` 坐标和 `durationMs`，滑动和拖动传 `start / end / durationMs`。长按和滑动最长 5000 ms，拖动先保持 600 ms，再移动最多 4400 ms。文本输入须单独授权并聚焦可输入的普通编辑框。Android 最新观察有 `imeReady:true` 时，核对目标与光标后即可用这次 observationId 单步 `act`，例如 `action: {type:"typeText",text:"例子"}`，不传 space。只取图或缺少可编辑节点也可用。它只向本次绑定的 ReinKit 输入连接插入，切换窗口或连接后拒绝写入。不能用此标志替代整框改写、清空、提交、按键或 JS 选择器的焦点要求。没有该标志时，仅图像观察后直接输入会返回 EDITOR_NOT_OBSERVED。允许读节点时，用 `wait` 的 `until: {editable:true, focused:true, enabled:true}` 刷新，核对唯一目标，再使用新 observationId。节点结果中缺少可用焦点会返回 NO_FOCUSED_EDITOR。纯视觉下继续按原授权操作可见键盘或停下。鸿蒙编辑内容保持隐藏。Android 需 `constraints.ime` 为 `ready` 才声明 `submit`，派发前重新查询，连接未就绪会拒绝。新动作扩展 `act.action.type`，同时补设备能力声明、参数校验与回归，不增加同义工具。

**查找列表内容**　用 `observe.filter.scrollable:true` 取列表引用。单步滚动用 `scroll`，省略目标时在屏幕中间纵向滑动。按容器查找用 `scrollTo`，必须传列表引用和 `until`，只匹配该列表的可见子孙。方向为 `forward` 或 `backward`。已可见时 `steps:0`，否则默认最多滚动 3 次，`maxScrolls` 可选 1–5。每步重新观察。检查返回的 `matched` 与 `steps`，用 `readBack:true` 取得新引用。受限查找不点击结果，也不自动跨窗口。能力只声明 `scrollTarget:"viewport"` 时，省略容器，仅可单步滑动。

**核实状态**　方向配置会持续到再次修改。修改前保存 `getRotation` 的 `userRotation / auto`，设置后用 `wait.rotation` 核对实际角度，恢复时先写回原角度，原先自动旋转再写 `"auto"`。应用可能锁定方向。先看 `windowSummary.keyboardVisible`，需要范围再查 `observe.context:true`，或用 `wait.keyboardVisible` 等待。Android 收起前须有新观察中的唯一输入法窗口和焦点窗口，派发前再次核对。

**查结果**　每次写入使用新的动作 ID，按 [回执语义](01-agent-protocol.md#回执决定下一步)处理。`dispatched` 表示已派发，效果需重新观察。`act` 可加 `readBack:true`，派发或匹配后附新观察，读回失败不改变原回执。`app` 写入、`device.setRotation` 和 `act` 共用动作 ID 账本，当前会话可用 `wait` 查询回执。应用操作和方向写入不能取消，`scrollTo` 和 `keyboard.sequence` 可在两步之间停止。结果不确定时用原 ID 查询，不能换 ID 重放。`cancel` 只能请求取消。写入期间断开会得到 `CONTROL_BUSY`。重连后旧观察和回执查询失效，同一 MCP 客户端仍记住已提交 ID。关闭整个客户端后调用方仍需自行保留未决动作，不能依赖新进程去重。

## 连续操作和 JS

`make init` 和 `make build-ts` 后，将下面的命令与参数配置为 MCP 客户端的 stdio 服务。只选已授权的目标。将 `--cua` 放在模式与可选的 `--image` 之后、应用选项与设备列表之前。Monitor 保持默认工具。

```sh
node packages/agent/dist/server.js --stdio --text --cua emulator-5554
```

纯移动端可在 `--cua` 后加 `--brief`，例如 `--stdio --text --image --cua --brief emulator-5554`。嵌入式宿主用 `{cua:true,brief:true}`。该选项只改变回复，工具列表、权限、设备动作和脚本内部的返回值保持不变。未开启时保留原格式。

- 成功的 JS 回复给出目标、`ok`、步骤名列表 `ops` 和脚本返回的 `value`。若最后一步是显式观察或等待，且返回值顶层未携带该观察 ID，回复还附 `observationId`。完整步骤在同次 MCP 结果的 `_meta["reinkit/steps"]` 中。客户端若需要审计，请保存这份元数据。失败和未决动作保留原回执。
- 携图回复将 JSON 放在 `content` 的第一个文本块，PNG 放在第二个图片块，省略 `structuredContent`，避免只选择结构化字段的客户端漏掉图片。无图时保留 `structuredContent`。取图仍需 `--image` 和显式请求。Web 和混合接入保持原格式。

启动后用 `tools/list` 确认实际授权。纯移动端 `--control --cua` 或 `--text --cua` 公开五个工具。只读时去掉 act，显式授权应用管理时另有 app。Web 和混合宿主保留独立的 describe、cancel 和 js_reset，按授权提供。嵌入式宿主通过 `new DeviceMcp(bindings, text, {cua:true})` 开启脚本。

| 需求 | 移动端 CUA 调用 |
| --- | --- |
| 找设备、查能力 | `device({op:"list"})`、`device({targetId,op:"describe"})`。查看 program.steps、program.jsActions、constraints 和 imageState。脚本内可用 `await device.describe()` |
| 读一屏 | `observe({targetId})`。按授权可传 include 请求图片 |
| 做一个动作并看结果 | `act({targetId,actionId,observationId,action,readBack:true})`。只需派发时省略 readBack |
| 等界面或查未决回执 | `wait({targetId,until:{name:"预览"}})` 或 `wait({targetId,actionId})` |
| 连续操作、按条件读取 | `js({targetId,code})`，传异步函数体。每步 await，返回下一次判断需要的字段 |
| 请求取消或清脚本状态 | `device({targetId,op:"cancel",actionId})` 或 `device({targetId,op:"js_reset"})`。两者都不能撤回已派发的动作 |

### 从旧配置迁移

移除客户端启动参数中的 `--sequence`，需要脚本时加 `--cua`，同步更新客户端工具白名单。原 `sequence` 工具不再注册。只做一次读、写或等待直接使用对应的单步工具。多步改写成 JS，每步单独校验，失败前的动作可能已经生效。不要把整段脚本自动重试。单步 `act` 内的 `keyboard.sequence` 仍用于同一编辑框的连续按键。

例如在手机上已确认“详情”是唯一可点的入口，下一步需要根据详情页的文字决定如何操作。一次 js 完成点击和读取，返回当前可见文字。若有明确的加载完成标志，可改用 `device.wait`。

```js
await device.tap({name:"详情",clickable:true})
const v = await device.observe()
return {observationId:v.observationId,truncated:v.truncated,
  rows:v.nodes.filter(n=>n.name).map(n=>[n.ref,n.name])}
```

`observe` 支持原来的 filter、context、controlDetails、include 和移动端 region。等待支持 until、gone 或 since 三选一。每个 until 和指定选择器的写入都要求完整观察中有唯一匹配。选择器写入用新观察重新查找，禁止在选择条件内混用旧 ref 或坐标。文本步骤可省略 target 操作当前焦点，见下方示例。wait 超时直接停止。用最后一步 observe 读取新界面，在脚本中返回所需字段。步骤回执保留 `observationId`。

### 移动端 JS 的连续操作

同一次 JS 内，写入收到派发回执后，只有下一步依赖界面时才补足间隔。时间计入脚本总超时，可取消。只重读状态，写入只派发一次。内部重读不消耗脚本步数。

| 下一步 | 默认处理 |
|---|---|
| 连续两次 tap 或两次 activate，选择器内容相同且有非空 name、id、containing 或 sibling | 直接重新定位，不加间隔。若首次点的是尚未聚焦的编辑框，第二次点前留 100 ms。需要双击手势时按能力声明用 doubleTap |
| 点后输入、替换或按键 | 50 ms 后看焦点，缺失时每 50 ms 重读，预算 500 ms。连续文本或键盘步骤不加间隔，沿用编辑框身份检查 |
| 要点另一个目标 | 100 ms 后重新定位，滑动、滚动、拖动、缩放后为 200 ms。找不到才按相同间隔再查，预算 1500 ms。歧义、派发错误、旧引用不重试 |
| 普通 observe 或 view | 同样先留 100 ms 或 200 ms。未筛选、未指定范围的纯树读取遇到空树或只有空根节点，可在 300 ms 预算内重读，最后返回实际结果。不能据此判断加载完成 |

滑动或滚动（swipe、scroll）之后，普通整树读取或重新查找点击目标时，先留 200 ms，再隔 100 ms 比较控件位置。位置不变就继续，仍在移动时最多跟踪到 800 ms，届时使用最近一次实际采样。未出现的点击目标仍按 1500 ms 预算查找。截图、指定 filter 或 scope 的读屏不额外比较位置。

以上预算从上个动作回执计时，最后一次读取本身可能跨过预算。已有明确的业务条件就用 device.wait。显式 wait、带 settleMs 的观察和原子 device.act 本身都不叠加等待。脚本结尾无额外暂停，独立 MCP 工具、Web 和设备 Runtime 保持原时序。

移动端 JS 的 `device.tap(selector)` 或 `device.activate(selector)` 收到 `rejected`、`STALE_NODE` 且未报告已注入时，按同一选择器再观察一次。观察完整时，失败步骤的 `recheck` 给出新观察 ID 和候选数，唯一命中时附新 ref 和控件状态。零个或多个匹配均不选取。旧步骤仍然失败，不继续后续脚本，不自动重发点击。原始 `device.act` 的坐标、原始 ref、输入及状态未决的动作没有这次复查。

### 同名控件、过渡页和回读

列表中有多个“编辑”时，通过本次观察中每个节点的 `parent` 找到所属分组。可用 `{"name":"编辑","within":{"name":"华北"}}` 匹配“华北”分组内的按钮。支持 `observe.filter`、`wait.until`、`wait.gone` 和程序步骤的 `target`。within 用已公开的祖先名称、角色或 id 精确匹配，可跨多层，不能嵌套。目标仍须给出至少一个自身条件。重排后按新树重新定位。有多个结果时写入以 `AMBIGUOUS_TARGET` 停下。没有公开父子关系时不要猜行号。`scrollTo.until` 保持原有平面条件。

标题与按钮处于不同层级时用下面的精确条件。每次只选一种关系，并指定目标自身的条件。

| 当前可见关系 | 选择器 |
| --- | --- |
| 标题是分组名，目标在组内 | `{name:"编辑",within:{name:"华北"}}` |
| 标题与按钮共用同一个直接父项 | `{name:"编辑",sibling:{name:"华北"}}` |
| 文字自身不可点击，外层菜单行可点 | `{clickable:true,containing:{name:"编辑"}}` |

后两种要求当前公开树里名称唯一且非空。只沿同一窗口的公开父链查找，不猜附近控件，不选择标题自己。多个可点祖先同样会阻止程序写入。用这两种条件等 `gone` 时，标题本身已消失会报 TARGET_NOT_FOUND，不能据此认定行内操作成功。重看页面后选择新的证据。`longClickable` 是节点声明，列表也可能在容器层响应长按。

例如 Web 上已观察到“华北”分组和编辑入口，授权后可在一次 JS 中填写备注。

```js
await device.activate({name:"编辑",within:{name:"华北"}})
await device.wait({until:{name:"备注",focused:true,editable:true},timeoutMs:3000})
await device.typeText("Q47")
return (await device.observe({filter:{name:"备注"}})).nodes
```

- 已知目标时优先等待具体条件。比如下一步要点“确认”，先等待唯一可用的“确认”。同一次程序中，`wait.since` 可引用上一次显式观察，中间选择器写入的内部采样不会丢掉这个比较基准。只用于变化比较，已消费的引用仍不能写入。下一次显式读或程序结束后不再保留这份额外基准。
- 先用普通 observe 读取下一页。明确要求界面稳定时，才在点击后用 `await device.observe({settleMs:300})`。仅在程序中支持，默认不要求树稳定。取值 50–1000 毫秒，按完整公开节点树比较，相邻采样间最多等 100 毫秒，结构变化时重新计时。本步最多等待 1500 毫秒与设定值两倍中的较大者，并受整段超时约束。不能同时取图。慢加载也可能暂时静止，仍需核实结果。
- 仅在上述等待稳定的读操作中，遇到空缺或不完整的采样时清空稳定计时，在原预算内最多补读三次。持续不完整返回 `INCOMPLETE_TREE`，持续变化返回 `VIEW_UNSTABLE`。调用者可先单独观察当前界面，核实已派发的操作。补读不重放动作，不放宽选择器写入时的完整性检查。
- JS 用 `return` 选择需要的字段。回执保留每步的动作 ID 或观察 ID。大页面先筛选再返回。
- 一次程序内显式看到聚焦编辑框后，连续输入和按键须仍指向同一框。Web 额外核对宿主跟踪的底层元素和无障碍名称。即使替换后的框名称、位置都相同，底层元素变化也会停止。移动端依赖设备实际提供的窗口、控件标识、位置等信息。点击或跨调用后需要重新确认目标。

### 等一个分组发生变化或稳定

商品 A 这行有个数量和一个加号，另一行有个倒计时。已知目标值就等 `until:{name:"2",within:{name:"商品 A"}}`。目标值未知时，用 `scope` 只比较指定分组。以下 JS 在一次调用中建立基线、点击一次、等行内变化，再读稳定后的内容。

```js
const scope = {name:"商品 A"}
const button = {name:"加",within:scope}
const start = await device.observe({scope,filter:button})
await device.tap(button)
await device.wait({since:start.observationId,scope,timeoutMs:3000})
return device.view({scope,settleMs:200,filter:{role:"text",within:scope}})
```

- JS 的 observe 步骤可用 `scope`，wait 步骤仅在传 since 时可用。只支持节点观察。单步工具、图片裁剪和 act.verify 保持原语义。若只关心稳定，可在动作后接 `await device.observe({scope:{name:"商品 A"},settleMs:200})`。
- 用稳定的 name、role、id 精确组合选中唯一可见锚点。比较锚点及沿公开 parent 连通的后代，包含位置与屏幕几何。分组外独立的时钟不触发变化。filter 只筛选返回内容，省略时仍返回整页公开节点。范围内的变化或稳定本身都无法证明目标值正确。
- 观察和等待需使用相同范围。全局和局部混用、换锚点或换页面表面都会使基线失效。锚点消失报 TARGET_NOT_FOUND，重复报 AMBIGUOUS_TARGET。需等待消失时用 gone。等待失败后先看已有回执，不能重复写入。

### 在同一个编辑框按 Enter

有文本授权时，先核对 `describe.program.steps` 包含 `keyboard.press` 且 `constraints.keyboardKeys` 包含 `Enter`。下面的 Android 示例假设搜索框有固定名称，页面在收到回车并完成搜索后显示 “Result ready”。在一次 js 调用中执行以下代码。

```js
const field = {name:"Search", editable:true}
await device.tap(field)
await device.wait({until:{...field, focused:true}, timeoutMs:3000})
await device.typeText("Amazon")
await device.press("Enter")
return await device.wait({until:{name:"Result ready"}, timeoutMs:5000})
```

- **按当前焦点操作**。已确认目标时，可使用上例的简写。已声明 replaceText 的目标可用 `device.replaceText("Amazon")` 整框替换。紧邻的观察或等待已返回可用焦点时只消费一次，否则先获取当前焦点。写后必须重新取样。Android 树有截断时仍可使用观察中唯一可用的普通焦点框。仅有已绑定的 imeReady 时可插入，不能据此替换或按键。
- **指定控件**。在 JS 中把 selector 作为第一个参数，如 `device.press({editable:true, focused:true}, "Enter")`。每次重新查找，要求完整观察、唯一匹配并已聚焦。
- **两种方式都核对焦点连续性**。同一个程序内，编辑框所在应用、窗口、角色、屏幕几何及可用的宿主身份等仍需一致。完整树中同一应用和窗口内资源 ID 唯一的编辑框允许位置或大小变化。无标识、重复或截断时仍比较位置。换框会停，点击等操作允许重新选择目标。JS 按执行顺序校验。此处只支持编辑框单键，不能用 `device.act` 绕开检查。Enter 不会自动换成 IME 提交或点击按钮，应用也可能只换行或不响应。请按实际页面选择等待条件。

### 条件和循环

例如向 `tools/call` 传 `{"name":"js","arguments":{"targetId":"emulator-5554","code":"return await device.describe()"}}`。调用 `js` 时传相同的 targetId 和字符串 code。code 是异步函数体，用 return 输出 JSON 到 value。第一次可以保存定位条件。

```js
state.button = {name:"下一页", enabled:true}
return (await device.observe({filter:state.button})).nodes
```

用只读的 `device.remainingSteps` 查看本次调用剩余步数。初始值为 24，读取它不耗步，每次成功 await 一个设备操作后减一。开始下一组前为操作和验证预留步数，例如在循环中用 `if (device.remainingSteps < 3) return state.progress`。进度只记录已核实的结果。正常返回才能提交 state，失败沿用上次成功的状态。第 25 步仍报 STEP_LIMIT。已经派发的动作不回滚，按回执和新页面确认进度后再继续。步数充足也要注意剩余时间和返回大小。

第二次可以直接使用 state。每次 await 一个设备操作。可用 `device.step(step)` 传上文的结构化步骤，也可以使用以下快捷方法。

```js
const caps = await device.describe()
for (let i = 0; i < 2; ++i) {
  const view = await device.observe({filter:state.button})
  if (view.nodes.length !== 1 || !caps.actions.includes("activate")) break
  await device.act({observationId:view.observationId,action:{type:"activate",target:{ref:view.nodes[0].ref}}})
  await device.wait({since:view.observationId,timeoutMs:3000})
}
return (await device.observe()).nodes
```

点击和输入另可用 `await device.tap(selector)`、`await device.typeText(selector, text)`。获准截图时用 `await device.observe({include:["image"]})`，脚本拿到尺寸与 observationId，PNG 直接交给 MCP 客户端。针对刚才的观察，可用 `await device.act({observationId,action,space:"image"})` 点击移动端图片。act 仅允许目标声明的 program.jsActions，沿用单步动作格式和引用有效期。Web 省略 space。界面数据不可信。

只需要把当前控件交给调用方时，可以用 `return device.view()`。它沿用 `device.observe` 的授权、参数和读取预算，只计一个观察步骤。使用 settleMs 时该步骤可能采样多次。脚本把已经过权限过滤的 nodes 按本次返回字段的并集排成 `columns` 和 `rows`。每行按列名取值，缺失字段为 null，false 保持为 false。列顺序随观察变化，不能跨次复用列下标。仅请求图片时没有这两项。大页面先用 filter 缩小范围，或用 observe 后在脚本里筛选。输出限制仍然有效。

滑动、滚动、长按、双击和返回可通过单步 `act` 或脚本内的 `device.act` 传入最新观察 ID。脚本只可用当前 `program.jsActions` 已声明的动作。若提示按键不可用，核实已完成的输入和当前结果，不能自动改为提交。单步和程序共用回执账本。 例如滑动用 `{type:"swipe",start:{x:x1,y:y1},end:{x:x2,y:y2},durationMs:380}`，坐标取自最新画面。滚动容器用 `{type:"scroll",target:{ref},direction:"forward"}` 或 backward。需要多次查找的 scrollTo 仍走单步 act。

每个客户端按 targetId 独立保存 state。用 `state.key = value` 显式保留数据，局部变量与全局对象只在这次脚本内有效。移动端传 `device({targetId,op:"js_reset"})`，Web 用 `js_reset({targetId})` 删除对应状态。失败保留上次成功状态，已派发动作不会回滚。断开设备不清空动作防重账本，重连后需重新观察。结束 stdio 客户端会释放会话和所有状态。

### 中止和限制

- 整次 timeoutMs 默认 15000，上限 30000。每个 wait 默认 1000，上限 10000。最多 24 步、一次 PNG，除移动端公开观察的 nodes 数组外，步骤结果总量最多 256 KiB。每客户端最多同时运行 8 个程序，同设备串行，忙时拒绝新调用，仍可查询回执。
- 每次 JS 调用在独立 Worker 的 QuickJS WASM 中执行，结束时销毁。仅 JSON 通过桥接，持久数据不含函数和宿主句柄。无 Node、文件、网络、定时器或模块加载器。脚本最多 16384 字符，QuickJS 堆 16 MiB，栈 512 KiB，每次交回设备前最多排空 4096 个作业，每个请求 32 KiB，state 仍限 64 KiB。state 与 value 合计的 64 KiB 基础额度另加这次程序实际读取的移动端公开节点数组字节数，支持直接返回完整观察。大树占用堆和时间，超过资源限制会失败。并发请求或脚本结束时仍排队的设备写入会被拒绝。
- 程序返回 `INVALID_ARGUMENT` 时，先看 `failedStep`。可识别的步骤会附 `hint`，用固定示例说明调用格式，不回显被拒绝的参数。根据已完成的步骤重新观察，避免重复前面的写入。提示不代表目标具备某项能力，仍以 describe 为准。
- 用 MCP 通知 `notifications/cancelled` 和原请求的 `params.requestId` 中止。任何步骤失败都停止整次调用，脚本无法捕获设备失败后继续派发。返回 ok、steps、pending，失败另有 code 和从 1 开始的 failedStep。若先前有确认回执，lastDispatchedStep 给出最近一次确认写入的序号。显式观察或等待失败时另有 readError。例如点击后等超时，ok 为 false，已确认的点击仍保留 dispatched。写入查看 actionId 和 status。每个写入步骤使用服务端生成的独立 UUID，占用原账本的普通 ID 配额（每目标每客户端上限 4096），当前步骤校验失败则不派发该步。没有派发确认时不得推断已经生效。取消或超时无法撤回已发送动作，未决 ID 用原 wait 查询，禁止重放。单步手势参数错误也可收到 hint。

## 验证结果与连续按键

Android、iOS 和 Web 目标有文本授权且支持单键时，MCP 在 `describe.actions` 中提供 `keyboard.sequence`。对已聚焦的普通编辑框，一次 `act` 可发送 2 到 `constraints.maxSequenceKeys` 个按键（上限 16）。整组按键必须在 `constraints.keyboardKeys` 内。以下示例适用于支持空格和退格的目标，iOS 可将数组换成 `["Backspace","Backspace","Enter"]`。

```json
{
  "targetId": "lab",
  "observationId": "o1",
  "actionId": "rk.seq.1",
  "action": {
    "type": "keyboard.sequence",
    "version": "1",
    "params": { "keys": ["Space", "Space", "Backspace"] }
  },
  "verify": true
}
```

MCP 先校验整组按键，只申请一次写权，依次派发已有的 `keyboard.press`。每键有独立的内部动作 ID，沿用原有的观察时效、权限、控制权和去重检查。每次写入会消费观察，因此两键之间必须更新节点树，按上文的编辑框身份规则核对焦点。这个多键动作仍要求完整观察。中间观察不返回给模型，也不替换整段开始时的验证基线。

只用外层 `actionId` 查询回执或请求取消。观察不完整、焦点丢失或变更、单键失败或结果不明就停止。`completedKeys` 只统计已经确认派发的键。即使返回 `rejected` 或 `cancelled`，前面的键也可能已经生效。单键结果仍待确认时返回 `unknown`。禁止重放整段或自动补发剩余按键。

所有动作都可在 `act` 顶层指定 `verify`。省略或 `false` 不增加验证取样。`true` 最多等 500 ms，`"verify":{"timeoutMs":2000}` 最多等 2 秒。上限须为 0–10000 的整数，0 只立即取样一次。参数错误在申请写权前拒绝。旧服务只声明布尔值时仅传布尔值，未声明时省略。

仅在收到 `dispatched` 或 `matched` 后开始计时，按键序列以整段确认为准。释放写权后立即读取同一表面的节点，完整且未见变化时才间隔重读，观察到变化就返回。上限不影响派发回执等待。取样失败、超时仍在读取、断连或被新观察取代时停止，迟到的结果不能更新引用。

以动作前的完整节点观察为基线，不截图。例如返回 `"verification":{"changedFromBefore":true,"beforeNodes":8,"afterNodes":8}`。节点数按完整可见投影统计，忽略调用方的 `filter` 和每次更新的引用。比较沿用 `wait.since` 的树和几何摘要，另在文本授权下比较可用的非敏感焦点编辑框文本。验证结果不含文本、摘要值或控件引用。

| `verification.changedFromBefore` | 能确认的事实 |
|---|---|
| `true` | 相对动作前观察到变化。变化可能来自别处，业务结果由调用方判断 |
| `false` | 等待期间的有效取样均未见变化。异步渲染、光标移动或被隐藏的内容可能无法观察到 |
| `null` | 证据不足。`verification.code` 区分 `NO_BASELINE`、`INCOMPLETE_TREE`、`OBSERVATION_UNAVAILABLE` 和 `DISPATCH_NOT_CONFIRMED` |

单独验证保留原 `wait.since` 基线，动作已消费的观察不能再次写入。需要新引用时加 `readBack:true`，回读复用验证的最后一次节点取样，Android 另读一次窗口上下文。单独回读只取一次。回读失败保留派发回执并附 `readBackError`。明确要等某个控件出现或消失时用 `wait.until` 或 `wait.gone`。

## 截图怎样避免误点

[Host](../packages/host/src/snapshot.ts) 只为截图申请 `display.snapshot`，通过 `observe` 获得节点和图片引用，读取一次性 PNG 的同时再读一次树。即使 MCP 只请求 `["image"]`，也需要读树权限和可用的主屏观察。图像来自系统截图 API，`image.source` 为 `display.snapshot`，不依赖视频驱动、订阅、编码器和 FFmpeg。系统可能屏蔽受保护窗口。独立截图不可用时可继续读树。

- `width / height` 是动作坐标空间，Android 和鸿蒙为像素，iOS 为逻辑点。`image.width / image.height` 是收到的 PNG 尺寸。使用 `space: "image"` 时按两个轴分别换算，节点引用始终使用默认坐标空间。
- 传入 `region:{"x":20,"y":100,"width":200,"height":80}` 可只取屏幕的一部分。该范围用屏幕单位，需包含至少一个完整图片像素且不越界。返回的 `image.region` 是向内取整后的实际范围。点图时直接传局部 PNG 像素及 `space:"image"`，不要自行叠加偏移。随图返回的节点仍使用整屏坐标。
- 移动端 `--brief` 附带 `image.observationId`、`image.space` 和 `image.actionable`，即使 JS 只返回自选字段也能查到该图片的尺寸与来源。只按可用的最新图片操作。若同段脚本在截图后又读或写，图片会标为不可用于点击。控件树的 bounds 始终是整屏单位。
- 图片坐标原点为 PNG 左上角，x 向右，y 向下，取整数，右边界和下边界不包含在内。用户侧直接给图内坐标。ReinKit 用 `floor(region.x + x × region.width / image.width)` 换算横坐标，纵坐标同理。无裁剪时使用完整屏幕范围。旋转、缩放或换页后需重新取得图片。
- `image.alignment = bracketed` 表示截图前后两次读到的界面结构及几何一致。它不能证明树和像素原子同步，也无法排除两次采样之间的短暂变化。无法对齐时返回 `UI_CHANGED` 和 `actionable: false`，几何不匹配时返回 `GEOMETRY_CHANGED`。两种情况均需重新观察。
- 鸿蒙 `partial` 只容许固定小容器内的单个无交互图片叶片居中缩放。`image.excludedBounds` 使用屏幕坐标，拒绝区内点按、重叠引用、滑动包围框相交和文本输入，派发前复核。详见[截图判读](20-mcp-matrix.md#观察与定位)。
- 图片只放一次，位于 MCP 的 image 内容块。移动端原图传输上限为 8 MiB。移动端 MCP 先按 region 取原图区域，再等比限制长边到 1440 像素，不放大小图。单独调用 Host captureView 不默认启用这个长边上限。输出 PNG 超过 2 MiB 时从原图区域重新缩到最多 48 万像素，仍超限返回 `IMAGE_TOO_LARGE`。树坐标、设备 Runtime 和投屏不受影响。Android 图树同取时单独检查 PNG，不按响应总字节裁剪或拒绝节点。外部客户端仍可能限制大响应。
- 无论是否正在投屏，都走同一条截图路径。旧版 Android Runtime 若在协商时拒绝可选截图权限，Host 仅用其余权限重新建连，未升级前截图不可用。Android 需要重新部署 Runtime，iOS 需要使用新版 Runner。

## 设计取舍

| 参考 | 吸收的设计 |
|---|---|
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | 用结构化快照和节点引用定位，类似 `browser_tabs` 的相关操作用一个枚举参数区分。设备接入放入 `device`，吸收等待文字消失的用法，弹窗走显式操作 |
| [Mobile MCP](https://github.com/mobile-next/mobile-mcp) | 参考应用列表、控件定位和坐标交互。ReinKit 将两种观察合到 `observe.include` |
| [Cua Driver](https://cua.ai/docs/cua-driver/reference/mcp-tools) | 应用和窗口分开看，动作可以读回现场。ReinKit 按授权区分前台、焦点窗口与可见包名 |
| [MobileBuildMCP](https://github.com/getsentry/MobileBuildMCP/blob/main/CHANGELOG.md) | 参考增量观察和动作后快照。`wait.since` 比较安全树变化，`act.readBack` 显式请求新观察 |
| [agent-device 的 press / click](https://github.com/callstack/agent-device/blob/main/website/docs/docs/commands.md) | 参考 `--verify` 的轻量变化证据。ReinKit 只返回比较结果和节点数，摘要留在本地 |
| [Chrome DevTools MCP Slim](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/slim-tool-reference.md) | 精简模式只留导航、求值、截图。这里保留小工具集和类型化动作，设备权限边界内不提供任意脚本 |
| [MCP 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) | 用 JSON Schema 约束输入，返回结构化结果、兼容文本和独立的图像块 |

下表为一台 Android 设备实测的 `tools/list`，按 `JSON.stringify(tools)` 的 UTF-8 字节数计。体积只衡量工具定义。每个会话实际使用的 token 还受模型、缓存、调用次数和返回内容影响。仅 iOS 时不列出 Android 专属按键、缩放和转屏等参数。

| stdio 授权 | 工具数 | 无图 | 加 `--image` |
|---|---:|---:|---:|
| `--view` | 4 | 5631 B | 6151 B |
| `--view --app` | 5 | 6475 B | 6995 B |
| `--view --rotation` | 4 | 5659 B | 6179 B |
| `--control` | 6 | 11950 B | 12574 B |
| `--text` | 6 | 13613 B | 14237 B |
| `--control --app` | 7 | 12988 B | 13612 B |
| `--text --app` | 7 | 14651 B | 15275 B |
| `--text --app --link` | 7 | 14848 B | 15472 B |
| `--text --rotation --app --link` | 7 | 15293 B | 15917 B |
| `--view --cua` | 4 | 6809 B | 7329 B |
| `--control --cua` | 5 | 13459 B | 14083 B |
| `--text --cua` | 5 | 15357 B | 15981 B |

## 验证

在已启动 Runtime 的专用模拟器执行。脚本会打开 Android Companion 测试页，或安装并打开 iOS 测试应用。每次调用通过真实 stdio 收发，根据[跨端样例](../protocol/fixtures/mcp.json)核对工具和动作，再核对截图尺寸、坐标换算、一次生效、回执、重连、拒绝重复动作、长按和拖动。仅打印汇总。

```sh
make verify-mcp TARGET=emulator-5554
make verify-mcp TARGET="ios:$UDID"
make verify-mcp-matrix TARGET=emulator-5554
make verify-mcp-matrix TARGET="ios:$UDID"
```

`verify-mcp-matrix` 额外验证受限应用管理、状态等待、编辑与提交、读回、焦点、键盘和滚动查找。Android 额外验证双指、导航键、转屏与恢复。在专用模拟器安装随机包名的测试 APK，临时选择测试输入法并恢复原设置，不自动卸载，建议使用 `-read-only` 临时 AVD。iOS 会安装测试应用。

2026-12-22 在独立 Android API 34 模拟器上，以已有观察开始，三键样例每轮调用 1 次 MCP `act`，申请和释放写权各 1 次。Host 发出 3 次单键 `act`、3 次回执 `wait`，两键之间共 2 次安全观察。测试页收到 3 次按键、3 次编辑。默认或 `verify:false` 时无额外观察。当时的单次取样版本开启验证后，单独验证和同时回读各 5 轮，每轮仅追加 1 次节点观察。10 轮第二键 Tab 移走焦点都停在 `completedKeys:2`。过期观察收到 0 键。iOS 27.3 模拟器连续退格 7 次后回读确认清空。Chromium 实测编辑键生效，Web 隐藏输入值时仅凭树摘要可能看不到变化。

2026-12-21 在专用模拟器上的抽样结果如下。Android ADB 和 Runtime 均为 shell UID 2000，Companion 为独立应用 UID。iOS 27.3 使用本工作区构建的 Runner。

| 目标 | 屏幕 → 图片 | 过滤前 → 后的节点和结构化字节 | 测试页收到点击 |
|---|---|---|---|
| Android API 26 | 1080×1920 → 1080×1920 | 8 → 1，2145 → 431 B | 全图与局部图各 1 次 |
| Android API 29 | 1080×1920 → 1080×1920 | 8 → 1，2146 → 431 B | 全图与局部图各 1 次 |
| Android API 37 | 1080×2424 → 1080×2424 | 8 → 1，2144 → 431 B | 全图与局部图各 1 次 |
| iOS 模拟器 | 402×874 → 1206×2622 | 10 → 1，2358 → 414 B | 全图与局部图各 1 次 |

两端还实测了长按和拖动。Android 测试页记录两次按下和抬起、移动且无额外点击，iOS 测试页分别显示 `Held` 和 `Down`。此前独立实验用一个客户端同时连接两台设备，按 `textbox` 匹配焦点并输入测试文本，两端测试页都确认收到输入。打包后的 Monitor 转接进程经隔离的本地 socket 验证了只读四工具、截图和拒绝 `act`。

首次 Android 取图因编码器按 16 像素对齐误报几何变化。改为允许半个编码网格的舍入误差，仍拒绝旋转和版本变化。另用合成大图验证缩放及前后界面变化拒绝写入。

独立的 `reinkit-e2e` 样本来自 `9652d60`。观察投影对照中，默认能区分 2/4 组变化，开启详细字段后为 4/4，与基线逐字节一致。Cards H001–H010 在 Android 专用模拟器上用确定性规则读取节点及 PNG，覆盖同名、长按、颜色、图文组合和前后变化。测试应用记录 10 次正确点击，无额外点击。这个实验衡量可用信息和实际输入，未测模型成功率。

鸿蒙专项只读真机用 stdio 取图 6 次，1 次完整对齐，3 次局部对齐，2 次 `UI_CHANGED`。普通框输入、密码拒绝和局部禁区的派发校验仅在模拟 HDC 上验证。Android 物理机、USB iPhone 与鸿蒙真机写入均未验。
