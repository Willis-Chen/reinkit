# 功能提案

[返回设计索引](../README.md) · [项目目标与边界](../README.md#项目目标与边界)

这里放待评审的功能设计。两篇提案以 `28a3a39` 为研究基线，接口、数据格式和预算均为建议。已实现的能力仍以源码、测试和[现有协议](../03-runtime-protocol.md)为准。

| 要解决的问题 | 建议的最小交付 | 最需要审阅的取舍 |
| --- | --- | --- |
| [交互记录](interaction-recording.md) · 这次操作发生了什么？ | Host 按需输出可关联的设备事实，外部框架自行归档和判定 | 允许在过载时显式丢记录，优先让设备控制和停止操作保持可用 |
| [GUI 记忆](gui-memory.md) · 下次怎样少探索？ | 用当前观察核对一条经审阅的导航经验，向 Agent 指出候选控件及预期变化 | 先覆盖可核验的常用入口，控件不唯一或证据不足时不给提示 |

## 用同一次操作审阅两份方案

以虚构阅读器为例，用户想打开阅读偏好。主页面有两个同名的设置按钮，一个管理账号，一个调整阅读选项。

1. **第一次使用**。Agent 通过普通观察找到阅读设置。SDK 返回已派发，另一条观察显示偏好页出现。若打开记录，测试框架能把几条事实关联到自己的用例。研发人员也可以只查这次操作的回执。
2. **选择复用**。宿主可拿操作前后的两份临时观察和回执，提取一条待审阅的导航经验。默认记录没有原始控件树，单靠日志无法还原这条经验。也可直接提供经审阅的条目，全程关闭记录。
3. **再次使用**。只有在当前页重新找到唯一、安全的阅读设置入口时，Agent 才收到提示。Agent 决定是否执行，执行后用新观察核实。若应用更新后两个入口共用同一标识，仍走普通观察。

| 调用方的选择 | 记录关闭 | 记录开启 |
| --- | --- | --- |
| 记忆关闭 | 现有观察与操作 | 只关联本次事实，不产生跨会话经验 |
| 记忆开启 | 使用已授权的已有经验，支持专门示教 | 可以核查提示是否有用，保存经验仍需单独授权 |

两项功能可以独立实现和关闭。评审时建议分别决定下面两件事。

- [交互记录的试点范围](interaction-recording.md#7-怎样决定是否交付)是否先限于 SDK 和 MCP，验证两个调用方能否根据相同的设备事实复原故障，再接入 Monitor？
- [GUI 记忆的试点门槛](gui-memory.md#8-怎样证明比现有方案更好)是否先用离线样本比较记忆、现有观察和手写选择器，确认有收益再扩展观察协议？

## 现有接口的离线核查

最初的提案基于 `28a3a39`。以下断言已按 `a32875c` 工作区更新，使用 Node.js 24.19.0、真实协议解析器和 `DeviceMcp`，设备会话为内存替身。没有连接设备、模拟器或外部模型，也没有实现这两项提案。

| 输入 | 实际结果 | 设计影响 |
| --- | --- | --- |
| 同一次观察分别模拟 `truncated` 为真、假和缺失 | 解码器保留三种状态，MCP 只在为真时返回标记 | 在 Host 检查覆盖范围，客户端不能从字段缺失推断完整 |
| 同一节点分别用默认观察和 `controlDetails: true` | 后者增加了资源 ID、窗口 ID 和 `longClickable`，两者均未返回节点包名 | 使用原树检查歧义，再核实建议的引用是否允许投影 |
| `act` 返回 `accepted`，内部 `wait` 得到 `dispatched`，模拟撤权报错 | 工具返回 `unknown / CHECK_RECEIPT`，随后显式 `wait` 得到 `dispatched`，写调用计数为 1 | 分开保存设备事实和工具结果。查询沿用原动作 ID |

<details>
<summary>复跑这三个断言</summary>

在仓库根目录完成 `make init` 和 `npm run build`，用 `node --input-type=module` 从标准输入运行以下代码。脚本只依赖仓库的公开包入口。将来如果正式扩展了这些字段，应按新版契约更新预期。

```js
import assert from "node:assert/strict"
import { decodeServerMessage } from "@reinkit/protocol"
import { DeviceMcp } from "@reinkit/agent"

const node = {
  ref: "n7", name: "设置", role: "button", clickable: true, enabled: true,
  sensitive: false, visible: true, editable: false, longClickable: false,
  package: "org.example.reader", id: "org.example.reader:id/settings", windowId: 7
}
const raw = {
  surfaceId: "main", geometryVersion: 1, width: 432, height: 768,
  observationId: "o1", nodes: [node]
}
let view
let writes = 0
const target = { targetId: "lab" }
const action = { ...target, actionId: "a1" }
const session = {
  describe: async () => ({
    capabilities: { "input.touch": { state: "ready", actions: ["activate"] } },
    surfaces: [{ surfaceId: "main", geometryVersion: 1 }]
  }),
  observe: async () => view,
  acquireControl: async () => ({ controlEpoch: 1 }),
  act: async ({ actionId }) => {
    writes++
    return { actionId, status: "accepted" }
  },
  wait: async ({ actionId }) => ({ actionId, status: "dispatched" }),
  releaseControl: async () => { throw Error("synthetic release failure") },
  close: async () => {}
}
const open = Object.assign(async () => session, { platform: "android" })
const mcp = new DeviceMcp(new Map([["lab", open]]))
let id = 0
const rpc = (method, params) => mcp.receive({ jsonrpc: "2.0", id: ++id, method, params })
const call = async (name, args) =>
  (await rpc("tools/call", { name, arguments: args })).result.structuredContent
await rpc("initialize", { protocolVersion: "2025-11-25" })
await mcp.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
for (const truncated of [true, undefined, false]) {
  const reply = { jsonrpc: "2.0", id: "q1", result: { ...raw, truncated } }
  view = decodeServerMessage(JSON.stringify(reply), () => "observe").result
  assert.equal(view.truncated, truncated)
  assert.equal(view.nodes[0].id, node.id)
  const v = await call("observe", target)
  assert.equal(v.truncated, truncated ? true : undefined)
}
for (const controlDetails of [false, true]) {
  const v = await call("observe", { ...target, controlDetails })
  assert.equal(v.nodes[0].id, controlDetails ? node.id : undefined)
  assert.equal(v.nodes[0].windowId, controlDetails ? node.windowId : undefined)
  assert(!("package" in v.nodes[0]))
  assert.equal("longClickable" in v.nodes[0], controlDetails)
}
const result = await call("act", {
  ...action, observationId: "o1", action: { type: "activate", target: { ref: "n7" } }
})
assert.equal(result.status, "unknown")
assert.equal(result.code, "CHECK_RECEIPT")
assert.equal((await call("wait", action)).status, "dispatched")
assert.equal(writes, 1)
await mcp.close()
console.log("OK")
```

</details>
