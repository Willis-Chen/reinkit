# GUI MCP 能力矩阵与实测

2026-12-21 · 基于 `850c81c` 的工作区构建 · [接入说明](19-mcp.md) · [参数定义](../packages/agent/src/schema.ts) · [复验命令](#复验命令)

**本轮在 Android API 29 和 iOS 27.3 专用模拟器复验。** 两端均跑通应用切换、定位、全图与局部图点按、滚动查找、键盘显隐等待、编辑和重连。Android 另测了转屏与恢复、系统窗口、收起键盘、导航键和双指手势。仍为 4–7 个工具。Android API 26 和 37 另做截图专项。鸿蒙独立截图仅经模拟 HDC 验证，其余鸿蒙数据来自此前记录。本轮未连鸿蒙设备。

| 常见任务 | Android | iOS 模拟器 | 鸿蒙 |
|---|---|---|---|
| [选机与连接](#选机与连接) | 实测 | 实测 | 实测，只读 |
| [查应用、当前前台、启停和切回](#应用管理) | 实测，另可限制链接 | 实测，无定向链接 | 仅可在树里查获准包名，不能确认前台 |
| [查控件、焦点、窗口和截图](#观察与定位) | 实测，含窗口 ID 和弹窗 | 实测，逻辑点，缺系统窗口 ID | 读树实测，新截图仅离线验证 |
| [局部图与键盘](#观察与定位) | 实测，可收起 | 实测，可等待显隐 | 本轮未验 |
| [列表滚动与查找](#操作与编辑) | 实测，按节点语义 | 实测，按列表可见范围滑动 | — |
| [方向配置](#选机与连接) | 实测，单独授权 | — | — |
| [手势与文字](#操作与编辑) | 实测，提交依赖输入法 | 实测，替换前核实已清空 | 点击、滑动和普通框输入仅离线 |
| [等待与恢复](#等待回执与恢复) | 实测 | 实测 | 等出现和重连实测，动作回执仅离线 |

**读表规则**　“实”表示本轮真实 `tools/list` 和 `tools/call`，包括专用模拟器。鸿蒙“实”仅指此前在远程真机执行的只读请求。“离”是自动化单测、回环服务或假设备，“史”是此前样本，“SDK”是宿主专用能力，“未验”表示已有实现但本端未实测，“阻”表示已复现阻塞，“—”表示没有该 MCP 能力。单元格里的“派发”只证明回执。Android 厂商真机和 USB iPhone 均未纳入设备结果。

## 授权与调用

由宿主选择模式，顺序为 `--stdio`、`--view / --control / --text`、可选 `--image`、按设备显式授予的 `--rotation 目标`、重复的 `--app 目标 应用` 和 `--link 目标 应用 精确URL`，最后列出全部共享目标。下面的设备、包名和链接均为示例。应用须由宿主预装并能处理该链接。

```sh
make build-ts
node packages/agent/dist/server.js --stdio --text --image \
  --rotation emulator-5554 \
  --app emulator-5554 dev.example.demo \
  --link emulator-5554 dev.example.demo demo://details/42 \
  emulator-5554

node packages/agent/dist/server.js --stdio --control \
  --app "ios:$UDID" dev.reinkit.inputfixture "ios:$UDID"
```

| 授权 | 工具数 | 允许范围 |
|---|---:|---|
| `--view` | 4 | `device / describe / observe / wait` |
| `--view --app …` | 5 | 另加 `app` 的四种读取 |
| `--control` 或 `--text` | 6 | 另有 `act / cancel`，后者模式允许编辑 |
| 控制或文本加 `--app …` | 7 | `app` 可写，精确链接需补 `--link` |
| `--image` | 数量不变 | 授权独立截图，返回完整或局部 PNG，可能包含敏感信息。无需投屏与 FFmpeg |
| `--rotation 目标` | 数量不变 | 只读可查询设置，控制和文本可更改。仅指定 Android 目标 |

`--rotation`、`--app` 和 `--link` 只用于独立 stdio。Monitor 面板和本机 socket 中继提供 4 或 6 个工具。只有鸿蒙目标时，`--app` 仅限定可报告的窗口包名，工具数仍为 4 或 6。混用时以每台设备的 `describe` 返回的 `deviceOps / appOps / actions / waitFor / constraints` 为准。授权清单控制应用管理操作，用户已共享的屏幕、系统导航和触控仍可跨应用。

下表第二列是可复制的 MCP `arguments`。将 `lab` 换为 `device.list` 返回的目标，`dev.example.demo` 换为该机授权的 Android 包名或 iOS bundle ID，`o1 / n1` 换为本次观察的 ID 和引用。每个新的写意图都要换 `actionId`。例如完整请求为

```json
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"app","arguments":{"targetId":"lab","op":"list"}}}
```

## 选机与连接

| 任务和工具 | arguments | Android | iOS | 鸿蒙 | 结果与限制 |
|---|---|---|---|---|---|
| 列设备 `device` | `{"op":"list"}` | 实 | 实 | 实 | 仅返回预选目标，含 transport 与 session，不建会话 |
| 看状态 `device` | `{"op":"status","targetId":"lab"}` | 实 | 实 | 实 | 区分离线和已有会话掉线，直连 Connect 初始为 unknown |
| 建连 `device` | `{"op":"connect","targetId":"lab"}` | 实 | 实 | 实 | 返回平台、主屏、动作、坐标单位、输入与截图限制 |
| 刷新能力 `describe` | `{"targetId":"lab"}` | 实 | 实 | 实 | 可延迟建连，旧客户端传 `{}` 列共享 ID |
| 读取旋转配置 `device` | `{"targetId":"lab","op":"getRotation"}` | 实 | — | — | 需 `--rotation lab`，返回当前角度、自动旋转开关、可用时的用户锁定角度以及主屏尺寸 |
| 锁定屏幕方向 `device` | `{"targetId":"lab","op":"setRotation","rotation":90,"actionId":"rk.seq.20"}` | 实 | — | — | 需控制与方向授权。取 0、90、180、270 度，相对设备自然方向。随后等实际角度和新尺寸 |
| 开启自动旋转 `device` | `{"targetId":"lab","op":"setRotation","rotation":"auto","actionId":"rk.seq.21"}` | 实 | — | — | 修改会保留，断开不还原。恢复原状态应先写回原 userRotation，仅在原 auto 为真时再开启自动旋转 |
| 关闭 `device` | `{"op":"disconnect","targetId":"lab"}` | 实 | 实 | 实 | 只释放该客户端的该目标 |
| 重连 `device` | `{"op":"reconnect","targetId":"lab"}` | 实 | 实 | 实 | 旧引用和回执查询作废，同进程不重发旧写入 |

转屏成功派发后，`display` 只是当时的采样。用 `wait.rotation` 查实际角度，再读界面。锁定方向的应用可能不跟随设置。若只想知道当前角度，Android 的 `describe.surface.rotation` 和 `observe.rotation` 有数据时无需额外授权。

同一只读 stdio 客户端实测同时共享 Android 与 iOS，返回 5 个工具。两台各自核对已安装应用。仅 Android 获准读取方向配置，iOS 查询、只读写入与跨机应用访问均在开会话前被拒。鸿蒙地址以 `harmony-1` 等别名返回，Android 和 iOS 的目标 ID 仍可能包含地址或设备编号。

## 应用管理

前四行只需 `--view --app`，写操作需 `--control` 或 `--text` 加 `--app`。所有请求按设备逐个核对 `appId`，每台最多 32 个授权应用，不接受通配符。授权以外的前台只返回 `outsideGrant:true`，不会列出未授权应用。Android 另可返回独立获准的焦点窗口。

| 任务和工具 | arguments | Android | iOS | 鸿蒙 | 核对方式 |
|---|---|---|---|---|---|
| 查授权应用 `app` | `{"targetId":"lab","op":"list"}` | 实 | 实 | — | `apps[].installed`，Android 还给标签、版本、启用状态、启动入口是否存在及授权链接 |
| 当前前台 `app` | `{"targetId":"lab","op":"current"}` | 实 | 实 | — | Android 取恢复中的 Activity，缺失时回退焦点窗口，另给可识别的 `window`。iOS 用 Runner 取前台 bundle |
| 查状态 `app` | `{"targetId":"lab","op":"status","appId":"dev.example.demo"}` | 实 | 实 | — | 安装状态和 `foreground / background / stopped`，iOS 还可能是 `unknown` |
| 等状态 `app` | `{"targetId":"lab","op":"wait","appId":"dev.example.demo","state":"foreground","timeoutMs":5000}` | 实 | 实 | — | 也可等 `background / running / stopped`，四种均已实测，超时看 `matched:false` |
| 启动或切前台 `app` | `{"targetId":"lab","op":"launch","appId":"dev.example.demo","actionId":"rk.seq.1"}` | 实 | 实 | — | Android 走 Launcher，iOS 用 activate。实测 Home 后再拉回并等待前台 |
| 停止 `app` | `{"targetId":"lab","op":"stop","appId":"dev.example.demo","actionId":"rk.seq.2"}` | 实 | 实 | — | 强停或 terminate，均另查 stopped，可能丢失未保存内容 |
| 重启 `app` | `{"targetId":"lab","op":"restart","appId":"dev.example.demo","actionId":"rk.seq.3"}` | 实 | 实 | — | Android 复核进程 ID 改变和回前台，iOS 复核 launch 后前台，未核对进程 ID |
| 打开限定链接 `app` | `{"targetId":"lab","op":"open","appId":"dev.example.demo","url":"demo://details/42","actionId":"rk.seq.4"}` | 实 | — | — | 只接受预先绑定到包的原串。测试 APK 核对收到的 URL，越权路径拒绝 |

Android 的进程判据来自 UID 和包名或包名前缀，自定义进程可能漏检。后台要求有可见进程且当前不在前台。iOS 用 `simctl appinfo` 查安装、XCTest 查状态，挂起归后台。鸿蒙只有 `observe.context.visibleAppIds` 与授权包名的交集，不能据此断言安装列表或前台。链接只适用 Android 定向打开，接受简单 HTTPS 或自定义 scheme，不接受用户信息、查询串、片段、任意 Intent、文件和明文 HTTP。已授权应用收到链接后的行为由该应用决定。

## 观察与定位

| 任务和工具 | arguments | Android | iOS | 鸿蒙 | 注意 |
|---|---|---|---|---|---|
| 可见节点 `observe` | `{"targetId":"lab"}` | 实 | 实 | 实 | 名称、角色、边界、父引用、端侧提供的状态。密码和受保护子树被过滤 |
| 查窗口和焦点 `observe` | `{"targetId":"lab","context":true,"controlDetails":true}` | 实 | 实 | 离 | `context.windowIds` 只含本次树可见的 ID，`focused` 表示存在聚焦节点。iOS 无系统窗口 ID。获准后附 `visibleAppIds` |
| 查键盘与系统窗口 `observe` | `{"targetId":"lab","context":true}` | 实 | 实，键盘 | 未验 | Android 的 windows 包括层级、边界、焦点和输入法标记，不含标题。windowsComplete 表示列表是否完整。iOS 依赖可见 Keyboard 节点 |
| 查可滚动列表 `observe` | `{"targetId":"lab","filter":{"scrollable":true}}` | 实 | 实 | 未验 | 取本次 ref，供 scroll 或 scrollTo 使用。iOS 从 ScrollView、Table、CollectionView 角色识别容器，未必有更多内容 |
| 角色和名称 `observe` | `{"targetId":"lab","filter":{"role":"button","name":"确定"}}` | 实 | 实 | 实 | 精确组合，保留原始角色，兼容 button、textbox、text、list 等通用角色 |
| 原生 ID 定位 `observe` | `{"targetId":"lab","filter":{"id":"entry"}}` | 实 | 实 | 离 | Android 资源 ID、iOS accessibilityIdentifier、鸿蒙 UITest ID。值可能为空或重复，动作仍用当次 ref |
| 同名消歧 `observe` | `{"targetId":"lab","controlDetails":true,"filter":{"role":"button"}}` | 实 | 离 | 未验 | 有数据才返回 `id / windowId / longClickable / text / commonRole`。iOS Button 可有同名序号及邻近按钮提示，不伪造点击属性 |
| 组合状态 `observe` | `{"targetId":"lab","filter":{"enabled":true,"role":"textbox"}}` | 实 | 实 | 离 | 还可按 `editable / focused / checked / selected / clickable / windowId` 筛选。缺失属性不等同于 false，组合未逐项实测 |
| 图文一起取 `observe` | `{"targetId":"lab","include":["nodes","image"]}` | 实 | 实 | 离 | 独立 PNG，先核对 `image.alignment` 和 `actionable` |
| 单图 `observe` | `{"targetId":"lab","include":["image"]}` | 实 | 实 | 离 | 同样需读树，不返回节点，不能直接输入文字。需重新观察编辑框 |
| 局部截图 `observe` | `{"targetId":"lab","include":["image"],"region":{"x":20,"y":100,"width":200,"height":80}}` | 实 | 实 | 未验 | 用屏幕单位裁剪，image.region 是实际范围。按局部 PNG 像素点击传 space=image，自动还原偏移和比例。节点仍用完整屏幕坐标 |

**截图来源**　Android 调用 `UiAutomation.takeScreenshot()`，iOS 使用 XCTest 截图，鸿蒙探测 UITest `screenCap`。MCP 仅申请 `display.snapshot` 和读树等已获准能力，取到的 `image.source` 为 `display.snapshot`。投屏开启、未开启或视频驱动不可用时都走同一条路径。不会自动回退到视频取帧。

**截图判读**　`bracketed` 表示截图前后的树和几何一致。鸿蒙 `partial` 只容忍一个无文字、无 ID、不可交互的 Image 叶片在固定、占屏不超过 1% 的父容器中居中缩放。该叶片被去掉，`image.excludedBounds` 是父容器的**屏幕坐标**。区内点击、与禁区重叠的引用、穿越禁区的滑动包围框及文本动作均拒绝，派发前重读复核。`UI_CHANGED` 时图片仅供查看，`actionable:false`，无可用引用。任何对齐都无法保证帧与节点原子同步。

## 操作与编辑

`act` 至少需要控制授权。下表给出完整写入参数，各行独立使用最新观察。`readBack:true` 在已派发或已匹配后附一次新观察，失败给 `readBackError` 并保留原回执。动画尚未结束时另用 `wait`。

| 任务和工具 | arguments | Android | iOS | 鸿蒙 |
|---|---|---|---|---|
| 引用激活 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.5","action":{"type":"activate","target":{"ref":"n1"}}}` | 实，语义点击 | 实，取可见中心 | 离 |
| 引用点按 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.6","action":{"type":"tap","target":{"ref":"n1"}}}` | 实，语义点击 | 实，取可见中心 | 离，普通可编辑框或可点节点 |
| 屏幕点按并读回 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.7","action":{"type":"tap","target":{"x":60,"y":160}},"readBack":true}` | 离 | 离 | 离 |
| 按 PNG 像素点按 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.8","space":"image","action":{"type":"tap","target":{"x":60,"y":160}}}` | 实 | 实 | 离 |
| 双击 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.9","action":{"type":"doubleTap","target":{"x":60,"y":160}}}` | 实，计数 +2 | 实，计数 +2 | — |
| 长按 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.10","action":{"type":"longPress","target":{"x":60,"y":160},"durationMs":800}}` | 实 | 实 | — |
| 滑动并读回 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.11","action":{"type":"swipe","start":{"x":100,"y":500},"end":{"x":100,"y":200},"durationMs":350},"readBack":true}` | 实 | 实 | 滑动离，读回未验 |
| 拖动 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.12","action":{"type":"drag","start":{"x":100,"y":200},"end":{"x":100,"y":500},"durationMs":400}}` | 实 | 实 | — |
| 回主屏 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.13","action":{"type":"home"}}` | 实 | 实 | 离 | 以设备声明的导航键为准 |
| 返回 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.14","action":{"type":"back"}}` | 实，弹窗消失 | — | 离 |
| 最近任务 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.15","action":{"type":"recents"}}` | 实，派发 | 离 | 离 | 旧 Runtime 可能没有此动作 |
| 滚动一次 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.22","action":{"type":"scroll","direction":"forward","target":{"ref":"n1"}}}` | 实，语义滚动 | 实，滑动 | — |
| 滚动查找 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.23","action":{"type":"scrollTo","target":{"ref":"n1"},"direction":"forward","until":{"name":"设置"},"maxScrolls":3},"readBack":true}` | 实，3 步 | 实，1 步 | — |
| 导航按键 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.24","action":{"type":"pressKey","key":"tab"}}` | 实，Tab | — | — |
| 双指缩放 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.25","action":{"type":"pinch","target":{"x":180,"y":360},"direction":"out"}}` | 实，双触点 | — | — |
| 收起键盘 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.26","action":{"type":"hideKeyboard"}}` | 实 | — | — |
| 输入 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.16","action":{"type":"typeText","text":"demo"}}` | 实 | 实 | 离 |
| 替换 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.17","action":{"type":"replaceText","text":"demo"}}` | 实 | 实 | — |
| 清空 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.18","action":{"type":"clearText"}}` | 实 | 实 | — |
| 提交 `act` | `{"targetId":"lab","observationId":"o1","actionId":"rk.seq.19","action":{"type":"submit"}}` | 实，有条件 | 实，Return | — |

- `scroll` 可省略目标，改为屏幕中部纵向滑动。传容器引用时看 `constraints.scrollTarget`，Android 的 `semantic` 使用无障碍滚动，iOS 的 `gesture` 在可见范围内纵向滑动。只有 `viewport` 时不能指定容器。方向取 `forward / backward`。
- `scrollTo` 只查指定列表可见子孙，匹配后不自动点击。已有目标时滚动 0 次，默认上限为 3 次，可设 1–5 次。每步重新核对容器、窗口和几何，9 秒后不发新步骤。原回执可查 `matched` 和 `steps`。加 `readBack:true` 以取得新的节点引用。取消仅阻止后续步骤。
- `pressKey` 仅支持 `up / down / left / right / center / tab / pageUp / pageDown`。首次导航可能从触控模式切换为焦点导航。双指以指定坐标为中心向内 `in` 或向外 `out`，靠近水平边缘会拒绝。实测确认两根手指到达应用，缩放效果由应用决定。
- `hideKeyboard` 可用默认 Android 节点观察中 `windowSummary.keyboardVisible:true` 对应的新观察 ID，也可用 `observe` 加 `context:true` 或 `wait` 加 `keyboardVisible:true`。需完整且唯一的输入法窗口、当前树中的聚焦窗口，派发前再核对两者，避免误退页面。
- 屏幕坐标在 Android、鸿蒙是像素，iOS 是逻辑点。图片坐标由 Host 分轴换算。长按和滑动 1–5000 ms，拖动先按住 600 ms，再移动 1–4400 ms。鸿蒙滑动速度 200–40000 像素/秒。
- 编辑需 `--text`、最新树包含唯一已聚焦且启用的普通编辑框。Android 最多 4096，`typeText` 优先走输入法，无输入连接时可能整框替换。清空和替换用 `ui.setText` 绑定引用。`submit` 需要活动的 ReinKit 输入法编辑连接，`describe.constraints.ime` 为 `ready` 且动作列出 `submit` 时可用，派发前再次确认。MCP 不切换系统输入法。
- iOS 需软件键盘，输入最长 1024。清空或替换仅处理原内容最多 128 字符的编辑框。从光标向前删除后复核同应用、同框、仍聚焦且为空，失败不继续追加，可能已部分删除，需重新观察。提交是 Return，多行编辑器可能换行。鸿蒙普通编辑框只给空名、引用、位置和状态，不传草稿。输入最多 512 个 Unicode 字母、数字、空格或 `.,_@+-`。

## 等待、回执与恢复

| 任务和工具 | arguments | Android | iOS | 鸿蒙 |
|---|---|---|---|---|
| 等出现 `wait` | `{"targetId":"lab","until":{"role":"button"},"timeoutMs":3000}` | 实 | 实 | 实 |
| 等焦点 `wait` | `{"targetId":"lab","until":{"role":"textbox","focused":true}}` | 实 | 实 | 离 |
| 等消失 `wait` | `{"targetId":"lab","gone":{"name":"确定"},"timeoutMs":3000}` | 实，弹窗 | 实，标签 | 未验 |
| 等树变化 `wait` | `{"targetId":"lab","since":"o1","timeoutMs":3000}` | 实 | 实 | 未验 |
| 等键盘显隐 `wait` | `{"targetId":"lab","keyboardVisible":false,"timeoutMs":3000}` | 实 | 实 | — |
| 等屏幕旋转 `wait` | `{"targetId":"lab","rotation":90,"timeoutMs":5000}` | 实 | — | — |
| 查原回执 `wait` | `{"targetId":"lab","actionId":"rk.seq.8","timeoutMs":1000}` | 实 | 实 | 离 |
| 取消 `cancel` | `{"targetId":"lab","actionId":"rk.seq.9"}` | 实，已派发 | 实，已派发 | 离 |

每次只传一个条件，按设备的 `waitFor` 选择，默认 1000 ms，范围 0–10000 ms。轮询和单次设备请求会占时间。`gone` 只表达当前可见树未匹配，空树、已知截断或旧 Android 缺截断信息时不认定消失。`since` 用最近完整节点观察的 ID，比对整棵可见安全树和几何，忽略每次变化的引用，不比较图片。可在 `act` 后使用，若要求 `readBack` 则该次读回已经成为新基线。超时返回 `matched:false` 和 `WAIT_TIMEOUT`。新的界面观察或条件等待会使旧引用失效。

`act`、`device.setRotation` 和 `app` 共用每目标的 ID 账本。`dispatched` 表示已派发，效果应重新观察。`cancel` 不能撤回已派发的动作，应用操作和方向写入返回 `NOT_CANCELLABLE`。应用、方向和滚动查找回执只保留在当前 MCP 会话，最多 4096 个。结果不确定时用原 ID 查询，应用还要查状态，禁止换 ID 重试。重连后旧 ID 仍拒绝提交，原回执可能已不可查询。关闭进程后调用方自行保留未决动作。

## 诊断与边界

| 信号或需求 | 处理方式与实测边界 |
|---|---|
| `TARGET_NOT_SHARED / APP_NOT_GRANTED / LINK_NOT_GRANTED` | 用 `device.list` 和 `app.list` 复查。应用操作没有扩权接口，非法请求在开会话前拒绝 |
| `SESSION_LOST / CONTROL_BUSY` | 先查 `device.status`，掉线才显式重连。写入期间不能断开。断线与并发竞争经离线验证 |
| `STALE_OBSERVATION / STALE_NODE / UI_CHANGED / GEOMETRY_CHANGED` | 重新取树或图，按新引用重新判断。禁止静默降级为坐标点击 |
| `IMAGE_NOT_GRANTED / SNAPSHOT_UNAVAILABLE` | 检查宿主截图授权、端侧 Runtime 版本及 `describe.image`，Android 核对 UiAutomation，iOS 核对 Runner，鸿蒙检查 UITest 是否有 screenCap |
| `SNAPSHOT_BUSY / BLOB_UNAVAILABLE / IMAGE_TOO_LARGE` | 另一次截图尚未完成、凭证过期或结果过大。只可重新观察，不可复用失效图片引用 |
| `NO_FOCUSED_EDITOR / IME_NOT_READY` | 重新读含编辑框的节点树，检查焦点和输入法，单图不能授权编辑 |
| `SCROLL_NO_PROGRESS / SCROLL_LIMIT / SCROLL_TIMEOUT` | 列表未变化、达到步数或时间限制。读回现场后再判断，不自动重复 |
| `SCROLL_CONTEXT_CHANGED / INCOMPLETE_TREE` | 找不到同一容器或树不完整，重新观察和选取列表 |
| `KEYBOARD_NOT_VISIBLE / STALE_KEYBOARD` | 重新检查输入法和焦点窗口，不能直接改发返回键 |
| `CHECK_ROTATION / CHECK_SCROLL_STATE` | 写入结果不明。查原回执，再读方向配置或列表现场 |
| 任意按键、任意多指轨迹、连续视频、运行时健康、崩溃和 ANR | Android SDK，见 [UI](09-ui.md)、[输入](14-input.md)、[诊断](13-diagnostics.md)、[应用](10-application.md)。视频订阅另见[媒体](07-media.md)。MCP 无通用系统诊断命令 |
| 安装、卸载、清数据、授权权限、剪贴板、文件、原始命令、音频和凭证 | 无模型入口。本轮未做清数据、卸载或录音。弹窗走普通观察、操作和等待，无自动确认和业务判定 |

## 复验命令

只选已启动对应 Runtime 的专用模拟器。`verify-mcp-matrix` 会在 Android 安装随机包名的测试 APK，短暂选择测试输入法并转屏，在结束时恢复原设置，推荐使用 `-read-only` 启动的临时 AVD。不会自动卸载测试包。iOS 两个入口均安装和启动测试应用。

```sh
make check
make check-macos
make verify-mcp TARGET="$SERIAL"
make verify-mcp TARGET="ios:$UDID"
make verify-mcp-matrix TARGET="$SERIAL"
make verify-mcp-matrix TARGET="ios:$UDID"
```

| 本轮证据 | 核对结果 |
|---|---|
| 合并检查 | `make check` 通过，含架构检查、TS 157 项、Android 构建与 lint 和测试、互通 1 项、鸿蒙 27 项、iOS 27 项与 USB 模拟 2 项。`make check-macos` 通过，79 项 |
| [六工具 stdio](../tools/mcp-verify.mjs) | Android API 26、29 返回 1080×1920，API 37 返回 1080×2424，三台局部图均 1016×126。iOS 402×874 → 全图 1206×2622，局部图 1038×168。四台均按全图和局部图分别点中一次，拒绝旧观察和重放，长按、拖动及重连通过 |
| 投屏与截图独立性 | 从 PATH 移除 FFmpeg。Android API 29 和 iOS 27.3 各在开流前取图 5 次、低档投屏时 3 次、关流后 1 次，均成功。原视频订阅继续出帧，Android 额外检查编码器数量，截图前后无投屏时为 0，投屏时保持 1。三台 Android 横屏截图长宽均符合预期 |
| 鸿蒙独立截图 | [模拟 HDC 测试](../harmony/test/snapshot.test.mjs) 在视频驱动不可用时，用 UITest 路径读回 PNG 并校验前后观察。此前投屏取帧的真机记录仅供历史参考 |
| [七工具 stdio](../tools/mcp-matrix.mjs) | Android API 29，ADB 和 Runtime UID 2000，Companion UID 10146。合并时复核工具定义为 Android 11281 B（`--text --rotation --app --link`）、iOS 9894 B（`--text --app`），均未开图。应用管理、滑动读回、双击和四种编辑动作均通过 |
| 调用示例 | 开启对应端全部可选授权，读取 stdio 的 `tools/list`，用 JSON Schema 2020-12 逐条检查。Android 56 个示例均符合参数定义，iOS 47 个符合，另 9 个专属示例被排除。此项只验证参数，设备效果见各行 |
| 本轮滚动与输入 | 80 行列表中，已有目标均 0 步命中，Android 第 31 行用 3 步，iOS 第 17 行用 1 步，均复核原回执和新观察。两端均等到键盘显示、隐藏。Android 核对了收键盘、Tab 键或焦点变化、双触点、90 度旋转和尺寸互换，复核自动旋转开关、用户角度和输入法均已恢复 |
| 此前鸿蒙视频取帧，只读真机 | 早期 3/3 `UI_CHANGED`。专项改前 2/2 同样变化，8233、7199 ms。改后 6/6 收到 608×1344 PNG，1 次 `bracketed`、3 次 `partial`、2 次 `UI_CHANGED`。中位 7716 ms（n=2）→ 6530.5 ms（n=6）。读树 176 节点，局部图文保留 175。小样本，不能外推稳定性或写入成功率 |
| [此前鸿蒙局部对齐验证](../harmony/test/snapshot.test.mjs) | 假 HDC 复核禁区、身份变化和旧观察。另 5 次真机 SDK 取图均 partial，未计入前述 6 次 MCP |
| [上一版独立复核后回归](../packages/agent/test/groups.test.mjs) | agy 首轮 54 项，第二轮 65 项离线通过。旧版鸿蒙普通框等待超时，修复后可发现、点按、等焦点和输入，密码拒绝。iOS 同名 Button 从无提示到两个不同提示。未授权截图从先建连失败变为直接拒绝。拖动定义从 5000 修到 4400，实测 4500 拒绝、4400 派发 |
| 应用与编辑修正 | iOS 全选偶发失效导致替换变追加，改为有界删除并核实空框，连续 3 轮及最终构建复验通过。Android 原先静态声明提交，改为实时检查，验证系统输入法时不暴露且拒绝、切换并聚焦后提交成功 |
| 此前外部评测 Cards H001–H010 | Android 当时用 stdio 复跑，按节点和 PNG 的确定性规则，10/10 命中，每例只增加一次点击。历史观察投影实验为默认 2/4、详细 4/4（史），与模型任务成功率分开 |

本轮只计算设备行为。源码入口为 [Host 白名单](../packages/host/src/agent-targets.ts)、[应用适配](../packages/host/src/agent-apps.ts)、[工具执行](../packages/agent/src/mcp.ts)、[iOS Runner](../ios/native/Observer.swift) 和[共享样例](../protocol/fixtures/mcp.json)。竞品取舍和按授权量出的工具体积见[接入说明](19-mcp.md#设计取舍)。
