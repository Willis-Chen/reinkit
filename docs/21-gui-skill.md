# ReinKit GUI Skill

[reinkit-gui](../skills/reinkit-gui/SKILL.md) 只有一个文件。ReinKit MCP 自身提供可用工具、参数和设备能力。Skill 帮调用者决定单步还是连续执行、在哪一步交回控制、如何验证和恢复，另有纯视觉与多机协作规则。无需交互记录或 GUI Memory。

## 安装和加载

将 ZIP 解压到 `~/.agents/skills/`，或在 ReinKit 仓库根目录执行以下命令。已有同名目录时先核对版本，命令会在覆盖前停止。

```sh
(
  set -eu
  parent="$HOME/.agents/skills"
  mkdir -p "$parent"
  mkdir "$parent/reinkit-gui"
  cp skills/reinkit-gui/SKILL.md "$parent/reinkit-gui/"
)
```

重开 Codex 会话，选择 `reinkit-gui` 或在请求开头写 `$reinkit-gui`。其他客户端可加载同一份 `SKILL.md`。

## 接通设备

先在已授权的专用模拟器上[启动 Android Runtime](../README.md#在-android-上验证进程与会话)。已有 [Monitor MCP](16-monitor.md#本机-mcp-服务) 时直接共享目标并按需授权。独立 [stdio MCP](19-mcp.md) 可在仓库根目录注册一次，替换示例序列号，单机只填一台。

```sh
make init
make build-ts
codex mcp add reinkit -- "$(command -v node)" "$PWD/packages/agent/dist/server.js" \
  --stdio --text --image emulator-5690 emulator-5696
```

仅点图可用 `--control --image`，只读用 `--view`。MCP 只传图时，[Host 仍会读树校验截图对齐](19-mcp.md#截图怎样避免误点)。若底层也禁止读树，可用 Skydive 等宿主截取 Monitor 整窗并按图操作，关闭 AX 和语义提示。

## 配合单步和 CUA

使用 [独立 stdio](19-mcp.md#连续操作和-js) 时，可在模式和可选的 `--image` 之后、设备列表之前加 `--cua`。比如把上面注册命令最后一行换成下面的参数，单独授权一台设备。

```sh
  --stdio --text --cua --brief emulator-5690
```

这里的 `--brief` 让移动端成功脚本只展示动作列表和返回值等必要字段。完整步骤由客户端从同次响应的 `_meta["reinkit/steps"]` 读取。需要图片时在 `--cua` 前加 `--image`，再显式请求取图。已有客户端依赖 `structuredContent.steps` 时，省略 `--brief` 即可保留原格式。

已授权截图时，树和图可以随时切换。列表文字和所属行通常看树即可，辨认图标、遮挡、空间位置或图片时可以直接取图，无需先等操作失败。要让 Agent 优先看图，可以在任务中说明“首屏和进入陌生页面时先看截图，需要读文字、精确定位或输入时再看树”。这仍允许使用控件，不受下文纯视觉模式的限制。

同一段 JS 最多取一张图。比如打开相册后要核对缩略图与文件名，可以在最后一步用 `return device.observe({include:["nodes","image"]})` 一起返回。若之后又读屏或操作，先检查图片的 `actionable`，不要用旧图坐标点击。

Web 使用 [web/mcp.mjs](19-web.md)，也可加 `--cua`。只加载 Skill 不会打开任何新工具。检查工具列表和当前目标的 `program`。移动端 CUA 可用 `device({op:"describe",targetId})` 查看，Web 用 `describe({targetId})`。入口无连续操作支持时沿用现有单步能力。不要为了使用程序模式切换到未经授权的连接。

| 请求示例 | Skill 应该如何影响操作 |
|---|---|
| “把华北仓库的备注改成‘待盘点’，停在预览，别保存” | 先确定是哪一行。若入口和字段都已知，可在一次 js 内打开、等目标框聚焦、填入、进入预览、核对对象与备注。不要把保存写进本批。 |
| “找出每一页缺少负责人信息的记录，只报名称” | 页数、条目由当前内容决定时，用 js 读一页、按稳定标识去重、判断是否翻页。检测到重复页面或即将用尽步骤时返回进度。不得填写或提交。 |
| “只需点击已确认的按钮一次” | 单步 act 即可。还需看下一屏时同次加 readBack:true。 |
| “查看这行记录还有什么操作，停在菜单” | 确认行和所属对象。在支持长按的移动端，可用单步 act 的 longPress 打开菜单并用 readBack:true 一起取回选项。菜单内容交给用户，不能自行选中。 |
| “把勾选条目的原文转到同机草稿” | 在源行核对勾选状态，仅暂存授权的非敏感短文本。确认目标空框和焦点后复用原值，逐条对照后删除暂存数据。不要发出草稿。 |
| “全程纯视觉” | 继续执行纯视觉规则。不因存在 js 而读取控件。 |

调用者可以明确指定模式，也可以只给目标与停止点。示例中的名称是说明，实际选择器来自当前观察。脚本失败时，先读 `failedStep`、`hint` 和 `pending`。例如打开、输入都已派发，等待预览超时，先重看当前页。若已在正确预览页就结束，不能从第一步再输入一次。写入结果不确定时先查回执。

脚本中点击或翻页后，尽量在同一轮读取下一屏并返回必要信息。确有加载过程且已知明确标志时才等对应控件。页面持续变化时慎用整树等待。若这一步报 `INCOMPLETE_TREE` 或 `VIEW_UNSTABLE`，先不带 `settleMs` 读一次当前页，在授权范围内结合截图确认现状。不要把一次缺失的节点当成目标已经消失的证据。

## 单机搜索 · 同一起点，两种模式

准备英文 Android 13 模拟器，打开 Settings 首页，搜索框为空。用两个独立会话分别发送下面的请求，每次恢复同一起点。

> $reinkit-gui 结构化模式。在 emulator-5690 的 Settings 搜索 battery，报告一个结果，停在列表。

先核对共享目标和当前控件。点开搜索入口后，若读回已确认目标框聚焦，可直接输入。焦点切换延迟且已观察到唯一标识时，可用 `wait({"targetId":"emulator-5690","until":{"id":"<目标框 ID>","editable":true,"focused":true,"enabled":true},"timeoutMs":3000})`。标识不可靠时重新观察窗口和控件。核对输入回显及本次结果，联想词和旧列表不算结果。

> $reinkit-gui 全程纯视觉。在 emulator-5690 的 Settings 搜索 battery，报告一个结果，停在列表。

只看设备截图或 Monitor 整窗，等光标和英文软键盘出现后逐键点按，每步复看新图。移动端 MCP 用 `observe({"targetId":"emulator-5690","include":["image"]})`，以下示意坐标按实际 PNG 替换。全程省略 `verify` 和 `readBack`。

```json
{"targetId":"emulator-5690","observationId":"<本图 ID>","actionId":"rk.seq.1","space":"image","action":{"type":"tap","target":{"x":120,"y":240}}}
```

## 设备墙 · 换位后分机操作

两台模拟器都从 Settings 首页开始，Monitor 关闭群控，确保编号可读。先发送第一条，在暂停时[拖动卡片交换位置](16-monitor.md#设备墙与群控)，再发送第二条。

> $reinkit-gui 纯视觉，只看 Monitor 整窗。先打开 emulator-5690 的搜索框，确认焦点后暂停，不输入。

> 重新看整窗。emulator-5690 搜 battery，emulator-5696 搜 display。逐台报告搜索词和一个可见结果，不点开结果。

换位后核对 5690 仍在空搜索框，5696 仍在首页。一台加载时只等该机的新画面，已完成的设备不再操作。

<details>
<summary>可选示例 · 结构化模式一次纠正两个多余字符</summary>

仅在目标框聚焦、光标在末尾且无选区时使用。确认该机 `actions` 有 `keyboard.sequence`，`constraints.keyboardKeys` 含 Backspace，`maxSequenceKeys` 至少为 2。仅在 `tools/list` 的 `act.inputSchema.properties` 声明 `verify` 时保留该字段。新版 `true` 最多等 500 ms，见变化即返回。只有声明支持对象时才可用 `"verify":{"timeoutMs":2000}` 改上限。

```json
{"targetId":"emulator-5690","observationId":"<最新完整观察>","actionId":"rk.seq.3","action":{"type":"keyboard.sequence","version":"1","params":{"keys":["Backspace","Backspace"]}},"verify":true,"readBack":true}
```

Agent 只提交一次 `act`。底层可在按键间复查焦点，整段结束后 `verify` 与 `readBack` 共用最后一次观察。核对 `completedKeys` 和实际文本，未变化或部分派发都不能直接重放。提交前已知只支持单键时，用 `{"type":"keyboard.press","version":"1","params":{"key":"Backspace"}}`，逐键核实。

</details>
