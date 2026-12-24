# Android 网络管理

Host 用 `AdbTransport` 管理 ADB forward 和 reverse。设备端只接收有明确参数的 `android.invoke` 操作。会话需有 `network` 权限，写入系统设置、弹窗、启动、续期及停止网络共享还要有控制权和当前 `controlEpoch`。以下方法均带 `network.` 前缀。[Shell](../android/shell/src/main/kotlin/dev/reinkit/shell/network/NetworkSource.kt) 负责鉴权后的分发和系统命令，[Companion](../android/platform/src/main/kotlin/dev/reinkit/platform/network/NetworkOps.kt) 提供 Android 网络视图、连通性检查和 VPN 生命周期。

| 操作 | 参数与结果 |
| --- | --- |
| `status` | 返回连接、互联网能力、系统验证、按量计费、Wi-Fi / 蜂窝 / 有线 / VPN、接口、地址、DNS、代理和飞行模式。可获得时返回 SSID。默认网络的 internet 能力不保证具体域名可达 |
| `check` | `url` 和可选 `method`，支持 HEAD（默认）或 GET。仅 HTTP(S)，不接受凭据或片段，不跟随重定向，不返回正文。明文请求受系统策略约束。返回响应码和耗时或错误类型，4xx 也证明服务有响应 |
| `wifi.list` | 已保存网络的 networkId、SSID，系统支持时带安全类型，同一网络可能有多种类型。不会返回密码 |
| `wifi.add`、`wifi.connect` | `ssid`、`security`（open、wpa2，API 30+ 另支持 wpa3、owe），有密码时带 `password`。前者保存，后者请求连接。密码由受信任 Host 提供，不应写入日志、Agent 上下文或测试数据 |
| `wifi.remove`、`wifi.enable`、`wifi.disconnect` | 分别传 networkId、enabled 或空参数。API 29+ 断开操作打开系统设置 |
| `wifi.proxy` | 传 networkId 和 host、port，或 `clear:true`。API 26–28 尝试修改保存项，权限受限或 API 29+ 时打开 Wi-Fi 设置 |
| `proxy.set`、`proxy.clear` | 传 host 和 port 或空参数，操作全局 HTTP 代理 |
| `airplane.set` | 传 enabled，API 30+ 使用系统连接服务命令，旧版打开设置 |
| `vpn.disconnect` | 结束 ReinKit 的网络共享。其他 VPN 交由用户从系统设置断开 |

写请求的 `accepted:true` 表示系统接口受理。状态变化异步，调用方应再次查状态。打开系统设置返回 `accepted:false,state:"needsConsent",reason:"system_settings"`，不要当作已完成。厂商命令、Wi-Fi 权限、旧版 API 和策略可能阻止变更，禁止用 Root 或 Device Owner 绕过。

## 通过电脑上网

只有显式启动共享时需要额外工具。运行 `node tools/network-relay.mjs` 从 [Gnirehtet v2.5.1 发布页](https://github.com/Genymobile/gnirehtet/releases/tag/v2.5.1) 下载 Java 版本，按 [上游校验值](https://github.com/Genymobile/gnirehtet#java) 验证 ZIP，再提取和校验 relay JAR。需要 curl、unzip 和 Java。仅使用 Host 端 relay，设备上使用 ReinKit 自己的 Companion。缓存位于 `.cache/network`，不提交第三方二进制。

```ts
import { AdbTransport, startReverseTether } from "@reinkit/host"

const transport = new AdbTransport(serial)
const handle = await startReverseTether(transport, client, { runtimeId, sessionId, controlEpoch }, {
  relayJar: ".cache/network/relay.jar",
  dns: "8.8.8.8", // 可换成该电脑网络能访问的 IPv4 DNS
})
try {
  console.log(await handle.status())
  // 调用方维持会话，在用户确认后等待 running。完成实际网络任务再关闭。
} finally {
  await handle.close()
}
```

1. Host 每次校验 JAR 摘要，在回环地址启动 relay。通过随机设备端抽象套接字建立独立 ADB reverse，避免占用控制和媒体通道。
2. Companion 显示流量范围、DNS 和替换已有 VPN 的提示。确认后调用 [VpnService.prepare](https://developer.android.com/reference/android/net/VpnService#prepare(android.content.Context))，需要时由用户再次在系统弹窗同意。Android 14+ 使用[已授权 VPN 的前台服务类型](https://developer.android.com/develop/background-work/services/fgs/service-types#system-exempted)。
3. 服务校验套接字对端 UID、读取 relay 握手并重新检查 VPN 授权，随后建立 IPv4 默认路由。仅支持 IPv4 TCP / UDP。设备可能发出 IPv6 链路发现包，必须在写入 IPv4 数据流前丢弃。设备流量经电脑转发，电脑可见目标和未加密内容。只在可信电脑和授权设备上使用。上游会把 10.0.2.2 映射到电脑回环地址。
4. `tether.status` 区分 needsConsent、connecting、running 和 stopped。running 提供 sent / received 包计数。Host 每 3 秒按套接字和当前控制权续期。未授权 120 秒、失去续期 15 秒、Binder 死亡、用户撤销、通知停止、relay 断开或正常 close 都会结束或取消 VPN。正常关闭回收 relay 和 reverse。若强制终止 Host，仍需检查电脑残留子进程和 ADB 映射。

## 验证

部署到专用非 Root ARM64 模拟器后运行 `node tools/network-verify.mjs emulator-5560 status`。可选 `wifi` 新增并删除随机测试配置，`deny` 和 `tether` 需要 relay 及人工授权操作。

API 31 实测权限拒绝、错误参数、状态、已保存网络的新增/查询/清理、VPN 取消、确认、双向传输和关闭后清理均通过。回环测试在 Host 收到 TLS ClientHello 后主动返回拒绝握手的告警，设备应报告握手失败，同时 VPN 收发计数都大于零。一次复测记录为 8 发 7 收。此测试不依赖外网，不证明公共 DNS 可达。测试环境对公共域名的额外探测未取得成功响应。其他版本、真实接入点、代理改写、飞行模式切换及厂商定制需另验。
