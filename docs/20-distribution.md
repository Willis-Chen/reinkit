# 安装与发布

## 从同一个版本安装

- 只需要桌面应用时，下载匹配 Mac 架构的 DMG，把 ReinKit Monitor 拖到应用程序目录，再从那里打开。macOS 14.4 起支持。发行应用自带 Node、CLI、MCP 和对应版本的 SDK。应用菜单中的「启用 reinkit 命令行工具…」会按确认创建 `~/.local/bin/reinkit` 链接，保留现有文件，不编辑 shell 配置。移动应用后需要重新设置链接。
- npm 发布后，`npm install -g reinkit` 安装 CLI。npm 包不含 Monitor 应用。GitHub Release 私有时，全局安装不会触发 Monitor 安装或请求私有仓库。
- 项目内 `npm install reinkit` 提供 SDK 和命令行，不写应用程序目录。npm 方式需要 Node.js 22+ 和 npm 10+。构建和发布能否成功需要分开验证，公开包以实际发布为准。

### 本地或私有版本

在浏览器中登录有读取权限的 GitHub 账号，从私有 Release 下载匹配版本和架构的 DMG 或 ZIP。DMG 可直接安装。使用 ZIP 时，先安装对应版本的 CLI，再执行以下命令。本地演练可直接在产物目录操作。

```sh
npm install -g --offline ./reinkit-0.1.0.tgz
reinkit doctor
reinkit install monitor ./ReinKit-Monitor-0.1.0-arm64.zip
reinkit monitor
```

安装器优先使用命令行指定的 ZIP，其次使用 `REINKIT_MONITOR_ARCHIVE`。ZIP 的字节数和 SHA-256 固定在对应 TGZ 中。安装前核对来源，可以用 `shasum -a 256 文件名` 与 `checksums.json` 比对。安装器验证包标识、版本和代码签名，先在目标目录暂存再移动。用户目录和系统应用程序目录中同版本的有效应用会直接复用。已有不同版本或校验失败时保留原应用。升级请先退出旧版，再使用新 DMG 手动替换。卸载 npm 包保留桌面应用和个人数据。需要移除命令行链接时先确认它指向该应用。

**首次打开** 默认构建使用临时签名，无法证明开发者身份，也没有 Apple 公证。确认来源可信且校验通过后，如果 macOS 提示无法验证开发者，可按 [Apple 的说明](https://support.apple.com/zh-cn/102445) 在系统设置的「隐私与安全性」中选择「仍要打开」。仅在系统提供该选项时操作。若系统提示文件损坏、含有恶意软件或受管理策略限制，请停止并联系发布者。安装器不修改系统安全设置。

### 单独分发云真机插件

标准 Monitor 无需内置任何云服务地址或插件。将符合 [v1 清单](02-host-sdk.md#外置插件-v1) 的 ESM 包单独发布到 npm 仓库，或提供已构建的目录、TGZ。安装和更新需要本机 PATH 中可用的 npm，安装脚本不会运行。依赖若未随包提供，仍需 npm 缓存或仓库访问权限。请在可信来源核对包和依赖后再启用，外置代码不属于应用签名覆盖范围。

```sh
reinkit plugin install ./example-cloud.tgz --disabled
reinkit plugin list
reinkit plugin enable example-cloud
reinkit doctor
```

插件由当前用户管理，应用升级不会覆盖 `~/.reinkit/plugins/<id>/` 和 `~/.reinkit/config/plugins.json`。指定仓库用 `plugin install <spec> --registry <url>`，认证沿用 npm 配置，不要在 URL 中放凭据。更新、切换和卸载见 [CLI 说明](../apps/cli/README.md#管理外置云真机插件)。重启 Monitor 后生效。定制发行包若随应用提供 `Contents/Resources/cloud-provider/index.mjs`，该入口优先。发行构建的云设备连接与 CLI 共用 `Contents/Resources/android/` 内的两份 APK。

## 每个平台准备什么

`reinkit doctor` 只检查本机文件、可执行程序和缓存，列出外置插件的配置状态，不执行插件代码、连接设备或验证授权。各入口保留独立的代码和权限，复用本机兼容资源，不启动常驻管理服务。安装器不会创建模拟器、启动 ADB/HDC Server 或自动部署手机端应用。

| 平台 | 运行条件与准备入口 |
|---|---|
| Android | SDK 内置 ADB 协议，复用已有授权的 Server 或直连目标。用 `reinkit android start TARGET` 启动或复用 Shell。需要 Companion 时显式执行 `reinkit android companion TARGET`。两份 APK 随包提供。 |
| HarmonyOS | SDK 内置 HDC 协议。基础交互只需可达的已授权 Server 和系统 UITest。远程投屏需要设备已有兼容扩展及可达转发端口。`reinkit install harmony` 从 HOScrcpy 上游下载并校验 `1.0.20-beta`，可加版本号或离线 JAR 路径。仅写入本机缓存，不修改设备。专用本地 USB 实验还需 HDC、JDK 17 和[显式准备](18-harmony.md)。 |
| Web | `reinkit install web` 预装 Chromium 和投屏编码器，可指定 firefox 或 webkit。Monitor 创建、Web MCP 首次打开时按需补所选引擎，普通 Web 操作不下载投屏编码器。SDK 默认不联网安装。Playwright 使用自身按版本管理的用户缓存，支持 `PLAYWRIGHT_BROWSERS_PATH`。无头 Chromium 与完整浏览器可以分开安装，doctor 显示完整浏览器。 |
| FFmpeg | 投屏需要 libx264。复用按摘要校验的缓存或 PATH 中的可用版本。缺失时在 macOS、Linux 的 arm64 和 x64 主机下载 [ffmpeg-static b6.1.1](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1) 的对应程序，校验大小、SHA-256 及编码能力后放入 `~/.reinkit/cache/ffmpeg/`。其他平台请自行安装。 |
| iOS | 需要本机完整 Xcode 和已开机的模拟器。Runner 按需构建，复用本机缓存。真机另见 [iOS 接入](17-ios.md)。 |

设置 `REINKIT_OFFLINE=1` 禁止自动联网下载组件。该开关不会拦截用户指定的网页导航、设备访问或 npm 自己的网络请求。

## 发布者操作

### 从 GitHub 发版

打开 [Releases → Draft a new release](https://github.com/Willis-Chen/reinkit/releases/new)，新建稳定版本标签（例如 `v0.1.2`），Target 选择 `main`，写好说明并点击 **Publish release**。也可以在本地给当前已推送的 main 提交打同样的标签并单独推送。任选一种即可。**创建标签会触发公开发布**，不要用正式版本号测试预发布。

[Release 工作流](../.github/workflows/release.yml)只接受当前 main 上的 `vX.Y.Z` 稳定标签，版本必须高于公共 npm 的 latest。CI 只在构建副本中设置版本号，仓库里的开发版本不变。macOS arm64 构建运行 `make check`，生成 DMG、ZIP、TGZ 和校验清单，使用 ReinKit 调试 APK 和临时签名的 Monitor。若已从网页创建 Release，工作流保留现有说明并补齐附件。若只推送了标签，工作流会自行创建 Release。发布期间请保持 main 和标签指向同一提交。

- **演练** 在 [Actions → Release](https://github.com/Willis-Chen/reinkit/actions/workflows/release.yml) 选择 Run workflow，填写预览标签。只生成临时构建产物，不创建标签、GitHub Release 或 npm 版本。
- **一次性授权** 在 GitHub 的 `npm` 环境只允许 `v*.*.*` 标签部署。在 [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) 配置 GitHub Actions，填写 `Willis-Chen`、`reinkit`、`release.yml`、环境 `npm`，允许直接 `npm publish`。首次成功发布要在绑定后两天内完成。只有发布 npm 的任务能请求 OIDC 凭据，无需保存 npm Token。请限制可写仓库和创建发布标签的人员。
- **重试** 如果构建失败，先检查 Actions 日志。若 GitHub 附件已上传，选择原运行的 **Re-run failed jobs**，沿用原始包和校验值。npm 已接受但仍为 Validating 时，等待审核，必要时只重跑 verify。不要移动旧标签、覆盖附件或重复发布同版本。需要修复代码时使用新标签。

### 本地构建与发布

在目标架构的 Mac 上准备 README 中的构建环境。首次运行 `make init`。使用独立 Node 发行版，避免把依赖本机 Homebrew 动态库的 Node 放进应用。版本取自 `apps/cli/package.json`。每个版本脚本生成当前 Mac 的单一架构产物。

| 命令 | 行为 |
|---|---|
| `make pack-npm` | 快速制作独立 CLI / SDK 开发包，无 Monitor 下载清单 |
| `npm run build:release` | 运行 `make check`，构建 DMG、ZIP 和 TGZ，校验镜像、应用签名及隔离安装，执行离线 npm 发布演练，写入 `dist/v版本-架构-dry-run/`，不上传 |
| `npm run release` | 完成检查后在源码仓库创建 GitHub Release，沿用仓库可见性，不上传 npm |
| `npm run release -- --npm` | 同时发布 GitHub Release 和公共 npm 包，支持源码仓库保持私有 |

**同一个版本选择一条上传命令。** `npm run release` 现在会上传，旧的本地演练命令 `npm run release -- --dry-run` 仍可用。`--private` 兼容旧的仅私有仓库上传方式，`--publish` 是 `--npm` 的别名。上传需要干净工作区，当前提交已推送到来源仓库 main，GitHub CLI 有写权限。脚本不修改仓库可见性，不覆盖同名 Release。

### 私有 GitHub 和公共 npm

默认使用源码仓库创建 Release。私有 Release 的 DMG 和 ZIP 由 GitHub 控制访问。发行 TGZ 会写入目标仓库名、版本、架构、大小、SHA-256 和公证状态。即使仓库私有，其名称也会随 npm 包公开。公共 npm 只发布一个包 `reinkit`，内部工作区随包提供。包内文件任何人都能下载，包括 CLI 和 SDK 的 JavaScript、Android APK、iOS 模拟器和鸿蒙所需的部分源码。发布前请检查实际 TGZ 内容。

未安装且未指定本地 ZIP 时，`reinkit install monitor` 按版本和架构生成固定的 GitHub Release 地址，匿名下载一次。安装器不查询仓库可见性，不使用 GitHub 令牌、Cookie 或 GitHub CLI。附件不可访问时会提示手动安装。以后开放仓库并保留同一份 ZIP，用户可重试该命令，无需重新发布 npm 包。

仅在发布时目标仓库已经公开的版本才会启用 Mac 顶层全局安装时的自动下载。CI、`REINKIT_SKIP_MONITOR=1` 和禁用安装脚本时跳过自动下载。需要独立制品库时，`--npm` 模式可通过 `REINKIT_RELEASE_REPO=组织名/仓库名` 指定目标仓库。

### 签名与账号

默认发布实验室版本。两个 Android Debug APK 使用 [ReinKit 专用调试签名](../android/signing/README.md)，构建时核对证书指纹。npm 包和 Monitor 只带 APK，不带密钥库。Android 正式签名和 Mac Developer ID 可独立选配。凭据只从本机安全环境提供。

- 发布 npm 前先为公共 npm registry 完成登录，确认有 `reinkit` 包名和发布权限。按账户设置可能还需要二次验证。脚本指定公共 registry，避免误发到本机默认私库。
- 如需改用 Android Release APK，请在发布 npm 或公开 GitHub Release 时同时设置 `REINKIT_KEYSTORE`、`REINKIT_KEY_ALIAS`、`REINKIT_STORE_PASSWORD`、`REINKIT_KEY_PASSWORD` 和递增的 `REINKIT_ANDROID_CODE`。只提供部分配置时会停止，避免意外换回调试签名。正式密钥库放在仓库外，密钥变化会影响已安装 Companion 的升级。构建会校验两份 APK 的签名一致，并拒绝使用仓库调试证书发布。
- **Mac Developer ID 可选**。默认只做本地临时签名。需要正式验证开发者身份时，同时设置 `REINKIT_MAC_IDENTITY` 和 `REINKIT_NOTARY_PROFILE`。脚本将调用 codesign 和 notarytool，验证并装订公证结果。

GitHub 和 npm 分两步发布。若 GitHub 已成功而 npm 失败，保留原始产物，检查 TGZ 摘要和 npm 上版本状态，使用远程 ZIP 时还需检查公开下载。确认该版本未发布后，可对已验证的同一份 TGZ 单独执行 `npm publish 文件名.tgz --registry=https://registry.npmjs.org/ --access public --ignore-scripts`，不要重新构建同一版本。
