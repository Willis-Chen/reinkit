# 安装与发布

## 从同一个版本安装

- 只需要桌面应用时，下载匹配 Mac 架构的 DMG，把 ReinKit Monitor 拖到应用程序目录，再从那里打开。macOS 14.4 起支持。发行应用自带 Node、CLI、MCP 和对应版本的 SDK。应用菜单中的「启用 reinkit 命令行工具…」会按确认创建 `~/.local/bin/reinkit` 链接，保留现有文件，不编辑 shell 配置。移动应用后需要重新设置链接。
- 已公开发布时，`npm install -g reinkit` 安装 CLI。Mac 上安装脚本还会尝试从该版本的 GitHub Release 获取 Monitor，放到 `~/Applications/ReinKit Monitor.app`。仅全局顶层安装执行。CI、`REINKIT_SKIP_MONITOR=1` 和禁用安装脚本时跳过。下载失败不影响 CLI，执行 `reinkit monitor` 可重试并打开，`reinkit install monitor` 只安装。
- 项目内 `npm install reinkit` 提供 SDK 和命令行，不写应用程序目录。npm 方式需要 Node.js 22+ 和 npm 10+。构建和发布能否成功需要分开验证，公开包以实际发布为准。

### 本地或私有版本

私有 GitHub Release 的附件需要仓库读取权限。使用已登录且有访问权限的 GitHub CLI 下载，或在浏览器中取得同一版本的 ZIP 与 TGZ。本地演练可直接进入输出目录，跳过下载。

```sh
gh release download v0.1.0 --repo Willis-Chen/reinkit --pattern '*.tgz' --pattern '*-arm64.zip' --pattern checksums.json
export REINKIT_MONITOR_ARCHIVE="$PWD/ReinKit-Monitor-0.1.0-arm64.zip"
npm install -g --offline ./reinkit-0.1.0.tgz
reinkit doctor
reinkit monitor
```

ZIP 的字节数和 SHA-256 固定在对应 TGZ 中。安装前核对来源，可以用 `shasum -a 256 文件名` 与 `checksums.json` 比对。安装器验证包标识、版本和代码签名，先在目标目录暂存再移动。用户目录和系统应用程序目录中同版本的有效应用会直接复用。已有不同版本或校验失败时保留原应用。升级请先退出旧版，再使用新 DMG 手动替换。卸载 npm 包保留桌面应用和个人数据。需要移除命令行链接时先确认它指向该应用。

**首次打开** 默认构建使用临时签名，无法证明开发者身份，也没有 Apple 公证。确认来源可信且校验通过后，如果 macOS 提示无法验证开发者，可按 [Apple 的说明](https://support.apple.com/zh-cn/102445) 在系统设置的「隐私与安全性」中选择「仍要打开」。仅在系统提供该选项时操作。若系统提示文件损坏、含有恶意软件或受管理策略限制，请停止并联系发布者。安装器不修改系统安全设置。

## 每个平台准备什么

`reinkit doctor` 只检查本机文件、可执行程序和缓存，不连接设备或验证授权。各入口保留独立的代码和权限，复用本机兼容资源，不启动常驻管理服务。安装器不会创建模拟器、启动 ADB/HDC Server 或自动部署手机端应用。

| 平台 | 运行条件与准备入口 |
|---|---|
| Android | SDK 内置 ADB 协议，复用已有授权的 Server 或直连目标。用 `reinkit android start TARGET` 启动或复用 Shell。需要 Companion 时显式执行 `reinkit android companion TARGET`。两份 APK 随包提供。 |
| HarmonyOS | SDK 内置 HDC 协议。基础交互只需可达的已授权 Server 和系统 UITest。远程投屏需要设备已有兼容扩展及可达转发端口。`reinkit install harmony` 从 HOScrcpy 上游下载并校验 `1.0.20-beta`，可加版本号或离线 JAR 路径。仅写入本机缓存，不修改设备。专用本地 USB 实验还需 HDC、JDK 17 和[显式准备](18-harmony.md)。 |
| Web | `reinkit install web` 预装 Chromium 和投屏编码器，可指定 firefox 或 webkit。Monitor 创建、Web MCP 首次打开时按需补所选引擎，普通 Web 操作不下载投屏编码器。SDK 默认不联网安装。Playwright 使用自身按版本管理的用户缓存，支持 `PLAYWRIGHT_BROWSERS_PATH`。无头 Chromium 与完整浏览器可以分开安装，doctor 显示完整浏览器。 |
| FFmpeg | 投屏需要 libx264。复用按摘要校验的缓存或 PATH 中的可用版本。缺失时在 macOS、Linux 的 arm64 和 x64 主机下载 [ffmpeg-static b6.1.1](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1) 的对应程序，校验大小、SHA-256 及编码能力后放入 `~/.reinkit/cache/ffmpeg/`。其他平台请自行安装。 |
| iOS | 需要本机完整 Xcode 和已开机的模拟器。Runner 按需构建，复用本机缓存。真机另见 [iOS 接入](17-ios.md)。 |

设置 `REINKIT_OFFLINE=1` 禁止自动联网下载组件。该开关不会拦截用户指定的网页导航、设备访问或 npm 自己的网络请求。

## 发布者操作

在目标架构的 Mac 上准备 README 中的构建环境。首次运行 `make init`。使用独立 Node 发行版，避免把依赖本机 Homebrew 动态库的 Node 放进应用。版本取自 `apps/cli/package.json`。每个版本脚本生成当前 Mac 的单一架构产物。

| 命令 | 行为 |
|---|---|
| `make pack-npm` | 快速制作独立 CLI / SDK 开发包，无 Monitor 下载清单 |
| `npm run release` | 运行 `make check`，构建 DMG、ZIP 和 TGZ，校验镜像、应用签名及隔离安装，执行离线 npm 发布演练，写入 `dist/v版本-架构-dry-run/`，不上传 |
| `npm run release -- --private` | 同样检查，使用 Android Debug APK 和 Mac 临时签名，上传私有 GitHub Release，不发 npm |
| `npm run release -- --publish` | 生成带签名的 Android Release APK 和可公开发布的 TGZ，上传公开 GitHub Release，匿名回读 ZIP 并对照摘要，随后发布至公共 npm |

上传需要干净工作区，当前提交已推送到来源仓库 main，GitHub CLI 有写权限。版本号和标签不能重复使用。脚本不会提交、推送分支、变更仓库可见性或覆盖同名 Release。私有模式产物仅供内部试用。开发包、本地演练和私有版本的 Shell 与 Companion 统一使用[仓库调试密钥](../android/signing/README.md)。换构建机不会切换调试身份。调试密钥对仓库读者可见，不能作为发行身份。

公开模式另需以下配置，凭据只从本机安全环境提供。

- GitHub 源码库可以保持私有。用 `REINKIT_RELEASE_REPO=组织名/公开制品库` 指定单独的、已初始化的公开仓库。公开仓库的标签基于其默认分支。未指定时检查源码库是否公开。
- 先为公共 npm registry 完成登录，确认有 `reinkit` 包名和发布权限。按账户设置可能还需要二次验证。脚本指定公共 registry，避免误发到本机默认私库。
- Android 的两份 APK 共用长期保管的密钥。设置 `REINKIT_KEYSTORE`、`REINKIT_KEY_ALIAS`、`REINKIT_STORE_PASSWORD`、`REINKIT_KEY_PASSWORD` 和递增的 `REINKIT_ANDROID_CODE`。正式密钥库放在仓库外，密钥变化会影响已安装 Companion 的升级。构建会校验两份 APK 的签名一致，并拒绝使用仓库调试证书发布。
- **Mac Developer ID 可选**。默认只做本地临时签名。需要正式验证开发者身份时，同时设置 `REINKIT_MAC_IDENTITY` 和 `REINKIT_NOTARY_PROFILE`。脚本将调用 codesign 和 notarytool，验证并装订公证结果。

GitHub 和 npm 分两步发布。若 GitHub 已成功而 npm 失败，保留原始产物，检查公开下载、摘要和 npm 上版本状态。确认该版本未发布后，可对已验证的同一份 TGZ 单独执行 `npm publish 文件名.tgz --registry=https://registry.npmjs.org/ --access public --ignore-scripts`，不要重新构建同一版本。
