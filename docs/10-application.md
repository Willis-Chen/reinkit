# Android 应用管理

应用管理位于 Shell，面向受信任的 Host。通过 `android.invoke` 发送 `app.*`，要求 `app.manage`。所有写操作还需要当前控制权。Host 的 `AndroidApplications` 保存调用方给定的绑定和 controlEpoch，失去控制权后不会自动重试。设备端仅允许 Android 用户 0。命令通过固定的二进制和独立参数执行，不开放命令行、任意 Intent 或任意文件路径。

```ts
import { AndroidApplications } from "@reinkit/host"

const apps = new AndroidApplications(client, binding, controlEpoch)
await apps.launch(pkg)
await apps.wait(pkg, "foreground", { timeoutMs: 5000 })
const foreground = await apps.current()
```

| 操作 | 结果与约束 |
| --- | --- |
| current | 优先取 topResumedActivity，另从 mCurrentFocus 读取可识别的窗口组件。两者可能不同，缺少焦点时省略窗口字段 |
| list、info | 用户 0 的应用、UID、版本、启用状态、标签、启动入口、目标 SDK 和安装时间。列表按包名分页，filter 可选 all、system、thirdParty。info 另含最低 SDK、默认进程名、基础 APK 路径和分包路径。路径属于设备上的安装元数据，不授予文件访问权限 |
| launch、restart、stop | 通过启动入口打开、强停后重开或强停。无启动入口时返回 NO_LAUNCHER |
| start | 显式包名和 Activity，最多 16 个字符串 extras |
| open | 打开可浏览 URL 或应用 Scheme，可指定目标包。拒绝 file、content、intent、javascript、data |
| share | 发送文本或单个 MediaStore URI 至指定包。仅接受外部集合上的媒体、文件或下载项 ID，附带 MIME 和临时读权限。接收应用和系统都可能拒绝 |
| install | 先以 files 权限上传单 APK，再传工作区相对路径和预期包名。Shell 将该文件复制到工作区外，核对包名后交给系统安装。替换和测试包需显式传 replace 和 testOnly |
| clear、uninstall | 清除数据和卸载。拒绝系统包与 ReinKit 本身。不会自动清理已上传的 APK |
| permissions、grant、revoke | 查询声明及授予状态，只能更改清单已声明的运行时危险权限。遵循系统策略并回查实际授予状态 |
| processes | UID 和进程名匹配的进程、系统可见的运行中服务。独立 UID 和自定义进程名可能不在列表内 |
| wait | 限时等待 foreground、background、running 或 stopped。前两种可指定 Activity，超时返回 WAIT_TIMEOUT |
| monitor、failures | 主动开启或停止事件监听，查询系统事件日志最近 500 条中的崩溃和 ANR 元数据 |

先订阅 `app.changed`，再调用 `apps.monitor(true, pkg)` 开启监控。省略包名会观察所有可识别的用户 0 事件。控制权释放后停止。仅转发包名、种类、时间、可用的 PID 与 Activity。前台、后台、退出、崩溃和 ANR 是系统事件提示，ROM 可能缺失或重复。启动成功只代表 Activity Manager 接受请求，验证页面仍需观察 UI。长操作期间 Host 需要续租，超时或断线后先查状态。

## 回归

在 ReinKit 专用 ARM64 模拟器启动调试 Runtime 后，配置项目的 ANDROID_HOME、JAVA_HOME 和 JDK PATH，运行 `node tools/application-regression.mjs emulator-5558`，替换序列号。脚本用临时签名和随机包名构建最小测试 APK，经文件协议上传，覆盖权限拒绝、路径校验、安装与替换、授权回查、启动、进程、事件、深链及文本分享的数据接收、清除和卸载。测试不录制音频。清理阶段删除测试包与上传文件。媒体分享的实际读取依赖设备授权，测试只覆盖非法 URI 拒绝。
