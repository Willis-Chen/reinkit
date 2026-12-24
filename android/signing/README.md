# Android 调试签名

`reinkit-debug.keystore` 是仅用于 ReinKit 实验室调试的共享测试密钥库。它使用 PKCS12，别名为 `androiddebugkey`，口令是公开的 Android 调试约定 `android`。任何能读仓库的人都能生成具有此调试身份的 APK。仅用于受控的调试环境，不用于生产发布、其他应用或鉴权。

Shell 和 Companion 的 Debug 构建共用它，独立于开发机的 `~/.android/debug.keystore`。不要在首次检出时重新生成。证书的 SHA-256 固定在 [debug.sha256](debug.sha256)。`make build-android` 和 `make check-android` 用 Android Build Tools 的 apksigner 验证两份 APK，要求都由该证书签名。npm 和 Monitor 只带签好的 APK，不带密钥库。

从旧版迁移时，Android 可能拒绝使用不同签名覆盖已安装的 Companion。卸载会删除应用数据，先处理要保留的内容。在专用设备上手动卸载旧 Companion 后，可执行 `reinkit android companion TARGET` 安装，再执行 `reinkit android restart TARGET` 重新部署 Shell。需要重新授予相关权限。两份组件必须来自同一版本。构建不会主动连接设备或卸载应用。

[实验室发行包](../../docs/20-distribution.md#发布者操作)默认沿用两个 Debug APK，包括发布到 npm 的版本。可选的 Android Release 构建使用仓库外的正式密钥签名，拒绝使用此测试证书。正式密钥、个人调试密钥和发布密码不得放入仓库。
