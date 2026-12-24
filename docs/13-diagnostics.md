# Android 进程诊断

诊断由 Shell 提供，Host 使用 `AndroidDiagnostics`。每次 `android.invoke` 要求 `diagnostics` 权限。监控和读取日志正文还需当前控制权。仅接收 Android 用户 0 的明确包名。进程列表同时校验 UID 与进程名，只匹配主进程和包名加冒号的子进程。隔离进程或使用自定义名字的服务可能不在列表内。

| 操作 | 数据及边界 |
| --- | --- |
| `diagnostics.health` | 包的运行状态、进程列表与近期崩溃和 ANR 记录 |
| `diagnostics.process` | `ps` 报告的状态、CPU 百分比、存活秒数、RSS 和虚拟内存，选择的 PID 另含 `dumpsys meminfo` 的 PSS、Java 堆、本地堆和图形内存摘要。内存单位为 KiB |
| `diagnostics.frames` | 系统 `gfxinfo` 统计的总帧、卡顿帧、错过垂直同步次数和帧耗时分位数。无可解析数据时返回 FRAME_STATS_UNAVAILABLE |
| `diagnostics.failures` | 与 `app.failures` 共用解析器，读取系统事件缓冲最近 500 条，返回该包的崩溃和 ANR 元数据，无原始堆栈或异常正文 |
| `diagnostics.logs` | 在 main、system、crash 的最近 500 行中按 PID、最低级别和可选标签筛选，最多返回 100 条 |
| `diagnostics.monitor` | 按指定 PID 限时采样进程状态和可选日志，事件发送到当前控制者发起监控的会话 |

省略 PID 时优先选择主进程，其次选择唯一的子进程。未知字段省略。CPU 是系统 `ps` 报告的用量，不能将相邻读数解释为时间间隔内的负载。图形统计属于应用渲染，与视频编码器帧率分开。系统版本、厂商日志策略与缓冲容量都会影响可见性。无记录不能证明应用从未出错。

## 日志与事件

默认只取时间、PID、TID、级别和标签。需要正文时必须显式传 `includeMessage: true` 和精确标签。正文只保留单行最多 512 个字符，疑似令牌、凭证或 URL 等内容整行替换为 `[redacted]`。此检测可能漏掉私有数据，Host 必须限制读者和留存范围。诊断不提供命令执行、全局日志导出或清空日志。进程身份变化时停止读取。无法确认进程存活时间时拒绝读取日志。

```ts
import { AndroidDiagnostics } from "@reinkit/host"

const diagnostics = new AndroidDiagnostics(client, binding, controlEpoch)
await client.request("events.subscribe", { ...binding, types: ["diagnostics.changed"] })
await diagnostics.monitor(pkg, {
  intervalMs: 1000,
  durationMs: 10000,
  includeLogs: true,
  minLevel: "W",
})
// 通过连接的 onEvent 接收 sample 和 ended。需要提前结束时执行 await diagnostics.stop()。
```

采样间隔 500 至 10000 毫秒，最长 120 秒。Host 需要在会话有效期内续租。每轮最多附带 32 条新日志，`truncated` 表示本轮过滤后超出 32 条。系统日志的合并、轮转、时间戳精度及采样间隔都可能造成缺失。新监控替换同一控制者的旧监控。主动停止、释放控制权、会话失效时终止后台任务。到期或目标进程消失时发送 `ended`。

## 验证

启动 ReinKit 调试 Runtime 后，运行 `node tools/diagnostics-regression.mjs emulator-5558` 并替换序列号。仅允许专用 ARM64 模拟器和非 Root 身份。测试在调试 Activity 生成计数标记，不记录实际按键。覆盖进程和内存、帧统计、日志过滤、正文授权、超时终止、主动停止，以及另一订阅会话收不到诊断事件。解析器单测覆盖旧版与新版内存摘要、禁止通配标签、跨 PID、级别过滤和敏感行遮蔽。
