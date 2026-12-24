# 12　文件传输与测试数据

[总览](README.md) · [会话](03-runtime-protocol.md) · [Host SDK](../packages/host/src/files.ts) · [Android 实现](../android/shell/src/main/kotlin/dev/reinkit/shell/files/FileOps.kt)

Host 通过已鉴权控制 WS 上的 `android.invoke` 操作文件。会话申请 `files`，写设备时另需 `control` 和当前 `controlEpoch`。设备使用 shell UID 2000，工作区固定为 `/data/local/tmp/reinkit/files`。传输不启动新端口。Agent 不应直接获得 Host 路径、下载地址、文件系统或设备令牌。

## 1. Host 调用

```ts
import { pushFile, pullFile, pushUrl, pushDirectory, pullDirectory } from "@reinkit/host"

const invoke = (operation: string, params: Record<string, unknown>) =>
  client.request("android.invoke", { runtimeId, sessionId, controlEpoch, operation, params })

const uploaded = await pushFile(invoke, "fixtures/app.apk", localApk, { signal, onProgress })
await invoke("app.install", { path: "fixtures/app.apk", package: expectedPackage })
await pushUrl(invoke, "fixtures/data.zip", approvedUrl, { size, sha256 })
const bytes = await pullFile(invoke, "fixtures/small.bin")
await pullFile(invoke, "fixtures/data.zip", { to: newLocalFile })
await pushDirectory(invoke, "fixtures/cases", localFolder)
await pullDirectory(invoke, "fixtures/cases", newLocalFolder)
```

`pushFile` 接受 Host 文件路径或 Uint8Array。上传默认拒绝覆盖，指定 `replace: true` 才替换已有普通文件。下载至内存限 32 MiB，更大文件使用 `to` 指向尚不存在的文件，校验通过后发布。目录逐文件处理，失败时已经完成的文件会保留。安装另外需要 `app.manage` 和预期包名。长任务期间保持会话续租。

## 2. 目录和文件

路径相对于工作区，斜杠分隔，允许字母、数字、空格、点、下划线和短横。拒绝绝对路径、符号链接、空段及单独的 `.` 或 `..`。最多 32 层，每段最多 240 UTF-8 字节，路径最多 1024 个字符。设备上的工作区由授权的测试会话共享，传输句柄只属于创建它的会话。

| 操作 | 参数与行为 |
|---|---|
| `files.exists`、`files.stat`、`files.hash` | 传 `path`。分别返回存在性、名称与大小等元数据、附加 SHA-256 和兼容用 MD5 的元数据 |
| `files.list` | 可省略 `path` 查询根目录。按名称排序，`offset` 与 `limit` 分页，单页最多 256 条。存在 `nextOffset` 时可继续 |
| `files.mkdir` | 传 `path`，同时建立父目录 |
| `files.copy`、`files.move` | `path` 到新位置 `to`。目录必须显式传 `recursive: true`，每次最多检查 10,000 项 |
| `files.delete` | 传 `path`，删除目录也需 `recursive: true`。不支持删除工作区根目录 |

## 3. 进度、取消、恢复与 URL

每次最大 8 GiB，单块最多 128 KiB 原始数据。块在控制消息中使用 Base64，按响应顺序发送，限制同时在途的内存占用。每会话最多 8 个活跃句柄，Runtime 总计最多 32 个。

- 上传先用 `files.push.open` 传 `path`、`size`、小写十六进制 `sha256` 和可选 `replace`。每次 `files.push.chunk` 提交 `transferId`、`offset` 与 `data`。只接受服务端当前偏移。最后调用 `files.push.commit`，核对长度、SHA-256 和写权后发布。
- 下载先用 `files.pull.open` 传 `path`。通过 `files.pull.chunk` 指定 `transferId`、`offset` 和 `length`。读取时检查文件大小和修改时间，Host 校验完整 SHA-256 后调用 `files.pull.close`。
- 可订阅 `transfer.changed` 或调用 `files.status` 查询状态。通过 Host 的 `onProgress` 保留 transferId。连接中断后，若原会话仍可恢复，先恢复会话，写入前重新取得控制权，再以 `resumeId` 调用同一 Host 方法。下载到文件时需保留同路径的临时文件。传输完成后的回执丢失应先核对目标文件哈希，禁止盲目重放提交。
- `files.cancel` 或 Host 的 AbortSignal 取消未发布传输。会话到期释放句柄并清理未完成的上传。当前不支持跨 Runtime 重启或跨会话续传。
- `files.push.url` 在设备侧下载，传上传元数据和 `url`。只允许 HTTPS 及测试用 `http://127.0.0.1`。只对受信任来源开放，不接收自定义认证头或用户信息，不跟随重定向。状态 `ready` 后按同样规则提交。URL 打断后需要重新下载。使用真实网络时依赖设备的证书和连接策略。

## 4. 受限导入

`files.import` 将工作区 `path` 复制到用户 0 的 `Pictures/ReinKit`，`name` 为单个文件名，同扩展名且禁止覆盖。支持 jpg、jpeg、png、webp、gif、heic、mp4、webm、3gp。`files.scan` 可按同一 `name` 单独触发扫描。API 26–29 发送文件扫描广播，API 30 起调用 MediaProvider 的 scan_file。两条路径都按完整路径核对 MediaStore 对应行，确认后才返回 URI。若文件已经发布但扫描失败，可单独重试扫描。

`files.debug.push`、`files.debug.pull` 只允许 Android 的 run-as 已授权的可调试应用。每次需显式提交 `allowDebugApp: true`、`package`、`name`、工作区 `path`。只支持该应用私有目录下的 `files/reinkit/<name>`，单个普通文件最多 32 MiB。系统禁止 run-as 时返回失败。

## 5. 验收

在启动了 Runtime 的专用 ReinKit ARM64 模拟器上执行 `node tools/file-verify.mjs SERIAL`。脚本使用随机测试目录、内存数据和本地 HTTP 测试服务，ADB reverse 仅连接测试服务。覆盖写权、路径越界、分块与恢复、取消、坏哈希、递归目录、URL、debug 应用私有测试文件、相册导入和扫描。API 26、29 和 34 在 UID 2000、SELinux Enforcing 下通过，三者都验证了实际 MediaStore 行。未用公网地址或用户文件验证。
