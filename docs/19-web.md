# 桌面 Web 接入

Host 通过 [BrowserProvider](../packages/host/src/browser/provider.ts) 将 Playwright 浏览器上下文绑定为 ReinKit Target，每个可操作标签页或弹窗对应一个 Surface。浏览器运行在 Host 或调用方提供的环境中，无须手机、ADB、HDC、Xcode 或 Monitor。任意 Agent 可以通过 stdio MCP 调用，已有 Playwright 工程也可以直接使用 SDK。

## 快速验证

在仓库根目录使用 Node.js 22+ 和 npm 10+。浏览器二进制单独安装，普通构建与离线检查不启动浏览器，也不下载引擎。

```sh
make init
make check-web
make install-web
make verify-web
```

`make install-web` 安装 Playwright 对应的 Chromium headless shell。已有对应版本时可直接验证。需要可见窗口时运行 `node node_modules/playwright-core/cli.js install chromium`。额外引擎使用工作区的忽略目录。

```sh
make install-web-engines
make verify-web-engines
```

- `check-web` 编译 TS、检查 stdio 入口、校验依赖和[共享动作样例](../protocol/fixtures/browser.json)。已进入 `make check`。
- `verify-web` 在临时回环 HTTP 服务上启动 Chromium，验证 [SDK、stdio MCP、表单、局部滚动、借用页面的 SSE、断连与资源释放](../web/test/browser.verify.mjs)。跨进程用例连接本机 Playwright Server，用完后由启动者关闭。混合目标用例使用移动端替身，不连接真实手机。
- `verify-web-engines` 先执行上述 Chromium 验证，再用 Firefox 和 WebKit 做输入、按引用选择并核实选项、点击、截图和多页验证。Playwright WebKit 不代表 Safari 实机。

## 接入 Coding Agent

先启动自己的开发服务。假设应用地址为 `http://127.0.0.1:3000`，在仓库根目录运行 `make build-web`，将下列命令作为 Agent 的 stdio MCP 启动命令。工作目录应为仓库根目录，也可通过客户端配置传入脚本的绝对路径。进程等待 JSON-RPC 输入，默认在首次访问目标时启动浏览器，stdin 关闭时回收。

```sh
node web/mcp.mjs --url http://127.0.0.1:3000 --text
```

| 参数 | 含义 |
|---|---|
| `--url` | 操作方指定的 HTTP(S) 起始页面，自动授权它的 origin。请勿在命令行放登录凭证 |
| `--origin` | 逐个追加明确的 origin，例如独立 API 服务。协议、主机和端口须匹配 |
| `--engine` | 默认 chromium。使用工作区缓存的 firefox 或 webkit 时，为进程设置 `PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/web-browsers"` |
| `--viewport` | 创建托管浏览器时设置视口，例如 `--viewport 1920x1080`。默认 1280 × 720，单位为 CSS 像素 |
| `--headed` | 使用可见浏览器。人工操作前先让 Agent 停止写入，外部输入不会自动取得或撤销 ReinKit 控制权 |
| `--text` | 开放输入、填表、选项选择和受限按键。默认关闭 |
| `--sequence` | 开放单个目标和标签页内的结构化连续操作，默认关闭 |
| `--cua` | 开放受限 QuickJS 的 js 和 js_reset，默认关闭。两种模式均沿用现有授权 |
| `--image` | 允许按需取当前视口 PNG。默认关闭。使用 `include:["image"]` 或 `include:["nodes","image"]`，旧版 `image:true` 仍可取图和节点。图片字节只走 MCP image 内容块 |
| `--monitor` | 在本机 Monitor 共享未遮罩画面，默认只读。开启后立即启动目标 |
| `--allow-takeover` | 与 `--monitor` 一起使用，允许操作员显式接管 |

默认目标名为 `web`。下列五个工具始终可用。需要[连续操作和 JS](19-mcp.md#连续操作和-js)时，在启动命令中追加 `--sequence`、`--cua` 或两者。Web 点击用 activate，文本和按键还需 `--text`。JS 通过设备接口读取页面，无法直接访问 DOM、页面脚本、网络或宿主文件。

1. `describe({targetId:"web"})` 查看允许的动作和当前 surfaces。省略 targetId 列出授权目标。
2. `observe({targetId:"web",surfaceId:"main"})` 获取视口内控件、状态、坐标和 observationId。标签页 ID 按会话分配，已关闭的 ID 不复用。省略 surfaceId 指向最初的 main。新开或关闭页面后再 describe，明确选择下一页。
3. `act({targetId:"web",actionId:"a1",observationId,action:{type:"activate",target:{ref}}})` 提交一次。ref 必须来自该观察，模型侧不可使用 Playwright 的裸引用。
4. `wait({targetId:"web",actionId:"a1",timeoutMs:1000})` 查询同一动作。`cancel({targetId:"web",actionId:"a1"})` 只能取消尚未派发的操作。
5. 操作后重新 observe，或在 act 里传 `readBack:true` 读回原标签页。dispatched 表示派发完成。异步页面可用 wait 的 `until`、`gone` 或 `since` 等待可见控件或界面变化，非 main 页需指定同一个 surfaceId。unknown 时查询现场和原回执，禁止自动重放。

浏览器与移动端共用 `observe` 的 `surfaceId`、`include`、`filter` 和 `context`，以及 `activate`、`typeText` 和按能力开放的 `keyboard.press`。浏览器截图保留网页隐私遮罩，不支持移动端区域裁剪。扩展动作采用 `{type, version:"1", params}`，例如 `{type:"browser.fill",version:"1",params:{ref,value:"demo"}}`。参数以[共享定义](../packages/protocol/src/browser.ts)和当前目标声明为准。混合目标的 tools/list 汇总可用类型，执行时按各自授权再次校验。

| 扩展 | params |
|---|---|
| browser.navigate、browser.newTab | url 为完整 HTTP(S) URL |
| browser.selectTab | surfaceId。将指定标签置前，后续 observe 仍按明确的 surfaceId 取页 |
| browser.closeTab、browser.back、browser.forward、browser.reload | 空对象。只允许关闭托管目标的非最后一个可见页面 |
| browser.fill | ref 和 value，替换可编辑输入框的内容 |
| browser.selectOption | ref 为原生选择框引用。用 optionRef 选择本次观察中的一项。已知 HTML value 的调用方也可传 value，两者只能选一个 |
| pointer.hover、pointer.doubleClick | ref 为控件引用 |
| pointer.click | x、y 为视口 CSS 像素 |
| pointer.scroll | deltaX、deltaY，单轴绝对值不超过 10000。可传 ref，先悬停到容器内的可见控件再滚动。滚轮由浏览器分发，抵达边缘后可能继续滚动外层页面 |
| keyboard.press | key 从已声明的键名枚举中选择 |

对可访问性树中能识别的滚动面板，观察会标出 `scrollable` 并按面板裁剪子节点边界。传面板或其中可见控件的 ref 进行滚动，等页面更新后再次观察。未出现在树中的容器、浮层遮挡和复杂 CSS 变换仍需结合画面核实。

## 让 Agent 自己识别选项

原生 `select` 在观察节点的 `options` 中返回每项的 `ref`、`label`、`enabled`、`selected` 和可选的分组 `group`。同名选项可按分组区分。标签和分组最多各 256 个字符。单个控件最多返回 256 项，并与页面节点共享 1024 项的预算。截断时有 `optionsTruncated: true`，优先保留已选项。只看到部分列表时，不能断言某项不存在。自绘下拉菜单仍需先展开，再观察弹出的控件。

下面的 SDK 片段假设会话已取得控制权并获得文本权限。MCP 使用相同的 action 内容。选项引用与控件引用必须来自同一次观察。普通复选框和单选框返回 `checked`，未勾选为 `false`，部分选中为 `"mixed"`。标签文字和控件可能同名，选择时应同时看角色和名称。重复控件可沿 `parent` 查找所在列表项或表格行。

```ts
const before = await session.observe({ surfaceId: "main" })
const sizes = before.nodes?.filter(n => n.role === "combobox" && n.name === "Size" && n.options)
const size = sizes?.length === 1 ? sizes[0] : undefined
const choices = size?.options?.filter(o => o.label === "Large" && o.enabled)
if (!size || size.optionsTruncated || choices?.length !== 1) throw new Error("需要唯一的可用选项")
const result = await session.act({
  actionId: "choose-size",
  observationId: before.observationId,
  action: { type: "browser.selectOption", version: "1",
    params: { ref: size.ref, optionRef: choices[0]!.ref } },
})
if (result.status === "dispatched") {
  const after = await session.observe({ surfaceId: "main" })
  const updated = after.nodes?.filter(n => n.role === "combobox" && n.name === "Size" && n.options)
  const selected = updated?.length === 1 ? updated[0]?.options?.filter(o => o.selected) : undefined
  // 调用方核实实际效果。控件不唯一时 selected 为 undefined。
}
```

## 页面关闭与断连

`BrowserProvider.list()` 查看当前状态。`watch(signal)` 先给出初始状态，之后每 250 ms 查看本地 Playwright 状态，只报告变化。取消 signal 可停止。未打开的托管目标显示为可启动，列举时不启动浏览器。会话内通过 `surface.changed` 通知标签变化，收到后调用 `describe` 重新获取可用页面。

| 现象 | 调用方处理 |
|---|---|
| `INVALID_SURFACE` | 目标还有可用页面。从 `describe` 选择新的 surfaceId，再观察。原 main 关闭后不会自动指向其他页面 |
| `NO_SURFACES` | 当前范围没有打开的页面。借用 Context 时，宿主打开授权页面后可重新选择。借用单页时需要宿主显式换页并建立新会话 |
| `ORIGIN_DENIED` | 当前没有符合来源限制的页面。检查宿主授权和页面内嵌来源 |
| `CONTEXT_CLOSED`、`BROWSER_DISCONNECTED` | 查询尚未确认的回执后关闭旧会话。托管目标可重新 openSession 或重启 stdio 进程。借用模式由宿主提供新的 Page 或 Context |

没有可操作页面时，MCP 的 `describe` 返回 `ui: "unavailable"`、`reason` 和空动作列表。旧观察失效，已持有的控制权被撤销。同一会话仍可用 `wait` 查原回执。新会话不继承旧引用、控制权或动作记录，调用方不得自动重放结果不明的写入。

## 在 Monitor 中观看和接管

操作员在受信宿主上决定是否共享。SDK 和 stdio 默认不发布会话。普通 Web 操作不需要安装 Monitor 或 FFmpeg。共享时使用 Playwright 1.64 的 `page.screencast`，要求**运行 Web 会话的进程**可以通过受校验的本机缓存或 PATH 找到带 libx264 的 FFmpeg。macOS 客户端复用现有 H.264 播放器。

**从界面创建。** 打开 Monitor，按 ⌘N 或点「添加设备」，选择「Web」。运行 `make install-web` 可安装默认无窗口的 Chromium。双击启动的 Monitor 使用 Playwright 的用户缓存。要在该模式下使用三种引擎和独立浏览器窗口，在仓库根目录运行 `PLAYWRIGHT_SKIP_BROWSER_GC=1 node node_modules/playwright-core/cli.js install chromium firefox webkit`。应用包带有驱动。创建会话时缺少引擎会按需下载，投屏时会准备 FFmpeg。SDK 默认不下载，托管 URL 可显式传入 `installMissing: true`。可通过 `reinkit install web [引擎名]` 提前准备。详见[安装与发布](20-distribution.md)。前文 `make install-web-engines` 的工作区缓存仅供指定了 `PLAYWRIGHT_BROWSERS_PATH` 的进程使用。

1. 填写完整的 HTTP(S) 起始网址。默认「普通浏览」允许公网跳转、跨站资源、内嵌页和 WebSocket，本机和内网仅允许起始来源。要锁定来源或明确允许其他本机端口，切换为「受限浏览」，在「额外来源」填写协议、主机和可选端口，用逗号分隔。切回普通浏览时不提交额外来源。
2. 选择引擎和视口预设，或直接编辑宽、高。默认 1280 × 720，每一边为 2 到 8192 的整数，单位为 CSS 像素。预设中的窄视口只改变布局尺寸。浏览器使用桌面环境。
3. 本窗口创建浏览器时默认勾选「选中时接管」和「允许文本输入」。取消文本权限后仍可点击和导航。取消接管后仅可观看。勾选「显示浏览器窗口」会额外显示单独的浏览器窗口。
4. 点击「创建并投屏」会在新上下文中打开页面，并在设备墙选中新卡片。停止投屏保留会话，重新投屏沿用原视口。可在「已发现」中关闭本窗口创建的浏览器。退出 Monitor 时一起回收。外部共享的浏览器由原进程控制生命周期。

**先试本机演示。** 已完成 `make init` 和 `make install-web` 后，运行 `make demo-web-wall`，或用 `make demo-web-wall VIEWPORT=1920x1080` 指定视口。已构建 Monitor 时也可直接运行 `node web/demo.mjs --viewport 1920x1080`。演示使用隔离目录，初始只列出本次共享的 Chromium。「添加设备 → Web」已预填本地演示网址，可直接修改参数，另建浏览器。点左侧 Web 条目，在卡片或齿轮里切换 main 和 tab2，点击「接管」后操作页面上的计数器或在输入框内直接打字，再点「交还」。两个标签页独立计数。退出该窗口会回收演示浏览器和本地 HTTP 服务。

**接自己的会话。** 启动 `make run-macos`，在 Agent 的 stdio 启动命令里选择授权范围。例如允许观看和人工接管时使用下面的命令。

```sh
node web/mcp.mjs --url http://127.0.0.1:3000 --monitor --allow-takeover
```

- `--monitor` 立即启动并发布该目标，默认只读。按 stderr 给出的六位尾号在设备列表匹配浏览器。每个共享会话一张卡片，标签页、弹窗在卡内选择。观看不调 `observe`、不切浏览器焦点，也不改变 Agent 的写权。
- `--allow-takeover` 允许操作员主动点击「接管」。支持点击、滚轮和已授权来源内的导航。网页上方显示当前网址，省略查询参数和片段。接管后可返回、前进、刷新或输入完整的 HTTP(S) 网址后按回车。另加 `--text` 时，点击普通编辑框即可用 Mac 键盘直接输入，设置面板也可发送文本和受限按键。密码框、文件框与 iframe 不作为直接点击和文字输入目标。Web 不支持拖动、音频、群控或在移动设备 MCP 面板再次共享。
- **画面未遮罩**，可能显示输入值和其他敏感内容。只对可信本机用户和页面开启。同一系统账号下的进程可观看并按上述授权申请接管。此授权与模型的 `--image` 分开。模型仍只能按原权限读取有遮罩的观察图。
- 接管时先撤销会话写权、取消尚未派发的动作，等待已发动作结束。Agent 的 `describe` 会报告 `HUMAN_CONTROL`，新的观察和写入受阻，已有回执仍可查询。交还、切换设备、移除卡片或观看连接断开后，需要重新观察再发新动作。Host 不重放旧操作，也不替调用方恢复业务流程。
- 接管范围是当前 ReinKit 会话。外部 Playwright 脚本、可见窗口中的真实用户或其他客户端仍可能操作页面。借用模式下，宿主应先协调其他写入方。对于外部共享的会话，关闭 Monitor 只停止观看和人工控制。停止 stdio 进程会关闭它托管的浏览器。

**SDK 入口。** 在 `BrowserDevice` 的来源中传入 `monitor: "watch"` 或 `monitor: "takeover"`，也可以对已打开的 `BrowserSession` 调用 `await session.share("watch")`。接管要求原会话有 `control` 权限。通过 `session.monitorId` 匹配共享目标，`await session.unshare()` 可单独撤回共享。借用 Page 时仅该页可见，借用 Context 时仅列出来源检查通过的页面。导航、标签切换或尺寸变化会使原输入流失效。既有录屏占用可能导致该页无法共享。

Host 在用户私有目录 `~/.reinkit/run/web` 下创建随机 Unix socket。测试可用 `REINKIT_WEB_DIR` 指定双方共用的 0700 目录。发现只检查此目录，不探测浏览器端口、个人配置或页面 URL。Monitor service 通过 Host 公开的 `BrowserDevice` 创建并持有本窗口的会话，通过 `sharedBrowsers()` 和 `watchBrowser()` 发现和观看会话。首个观看者到来才开启采集和编码。同页观看者共享编码器，只保留最近画面。视频通道单向传输 H.264，控制请求走独立通道并绑定观看者和流。无观看者时释放采集与编码资源。

`make verify-web-monitor` 验证 Chromium 的跨进程共享、双观看者、授权、撤回、视口变化、控制交接和编码器缺失。`make verify-web-wall` 在真实 macOS 窗口上验证两个 Chromium Context 同屏显示、切页、点击命中、按自定义宽高创建第三个浏览器、独立关闭及退出交还。两项均只使用本机合成页面。

## SDK 与已有 Playwright 工程

```ts
import { BrowserProvider } from "@reinkit/host"

const provider = new BrowserProvider({
  web: { url: "http://127.0.0.1:3000", viewport: { width: 1920, height: 1080 } },
})
const device = await provider.ensureReady("web")
const session = await device.openSession({
  permissions: ["ui.observe", "control"],
  required: ["ui.observe", "input.activate"],
})
try {
  const view = await session.observe({ surfaceId: "main" })
  const buttons = view.nodes?.filter(n => n.role === "button" && n.name === "查询" && n.enabled)
  if (buttons?.length !== 1) throw new Error("需要唯一的查询按钮")
  await session.acquireControl()
  try {
    const result = await session.act({
      actionId: "a1",
      observationId: view.observationId,
      action: { type: "activate", target: { ref: buttons[0]!.ref } },
    })
    console.log(result.status)
  } finally {
    await session.releaseControl()
  }
} finally {
  await session.close()
}
```

托管目标可指定 `viewport: { width: 1920, height: 1080 }` 或 `viewport: "1920x1080"`。宽高各为 2 到 8192 的整数。页面首次加载前就使用指定视口，后续新标签页继承同一尺寸。观察、截图和点击坐标使用 CSS 像素。Monitor 跟随页面采集，H.264 画面按偶数像素对齐，窗口缩放不改变网页布局。此参数只在创建时生效，不能通过 Agent 工具动态更改。借用 Page 或 Context 时沿用已有视口，额外传入 `viewport` 会返回 `BORROWED_VIEWPORT`。

只读会话只授予 `ui.observe`。需要视口图时显式授予 `display.snapshot`，并调用 `session.observe({surfaceId:"main",include:["nodes","image"]})`。通过 `session.readBlob(view.image.blobId)` 取最近一次观察的图片。下一次观察或关闭会话时清除。Web 的连续观看通过独立的本机共享入口提供，通用 `openMedia` 仍不可用。

把上例的目标配置换成 `{page,origins:[origin]}` 即可限定为调用方给出的一个 Playwright Page。传入 `{context,origins:[origin]}` 可以操作该 BrowserContext 下已获授权的页面。远程场景由受信宿主先通过 Playwright 连接，再传入已有对象。关闭会话只移除 ReinKit 监听和本地占用，借用的浏览器、页面、上下文与远程连接均由调用方释放。

宿主可以把 `provider.bindings(allowText,allowImage)` 与 `await bindAgentTargets(mobileIds,allowText)` 返回的映射合并后，交给 `new DeviceMcp(bindings,allowText)`。目标名应唯一。Web 独立入口无需调用移动端发现。SDK 的设备对象、调试句柄、启动参数、原始页面和文件路径不交给模型。

## 约束与失败处理

- 托管目标每次 openSession 启动隔离浏览器和 Context。一个 BrowserDevice 同时接受一个会话。借用同一 Context 时，Host 在当前进程内阻止重复绑定。外部脚本、其他进程和人工操作需由宿主协调。
- 观察只返回当前视口的摘要。省略密码、文件、富文本编辑区域和 iframe 子树，不输出输入框原值、选项的 HTML value 字段和链接 URL。截图遮罩输入区域及 iframe。页面文字和选项标签仍可能含私人信息，截图仅授权给可信环境。
- 观察有效期 30 秒。导航、重新观察、控制释放和标签关闭会使旧引用失效。派发前重新取快照，核对目标、标题、行或分组等相关上下文以及视口。坐标和键盘动作还会比较整页语义摘要。页面仍可能在检查和实际输入之间变化，Canvas 纯像素变化也可能不反映在语义树中。
- 普通浏览仅供操作员在 Monitor 中新建浏览器。`openMonitorPreview` 只返回共享标识和关闭方法。常规 `openSession`、外部共享和 MCP 绑定仍按授权来源访问，不自动扩大权限。受限托管会话阻止 WebSocket。所有托管会话阻止 Service Worker。
- 每个托管 Context 使用独立、临时认证的回环代理。浏览器会自行跟随连续重定向，Host 在 HTTP 转发和 HTTPS 建立隧道时检查目标。普通浏览对起始来源之外的域名检查解析结果，拒绝含非公网地址的结果，并连接到核验过的地址。代理不解密 HTTPS，关闭会话时一起释放。macOS 上 WebKit 跟随跳转时可能直接访问回环地址，因此 Host 对 WebKit 逐次读取响应并检查跳转。当前只跟随 GET 文档跳转，依赖子资源重定向、表单重定向或流式响应的站点建议使用 Chromium 或 Firefox。内嵌页地址尚未确定时，首次加载最多再等 5 秒，然后复核页面及子页面来源。借用模式不修改原上下文的路由或网络策略，宿主负责网络隔离，尤其是脚本、点击跳转、弹窗和子资源。来源检查不能代替独立的网络沙箱。
- 未提供任意脚本、Cookie 读写、宿主文件访问、自动扫描个人 Chrome 或云资源分配。

## 公开页面验证记录

2026-12-21 在隔离的 Chromium 中使用 `node web/mcp.mjs --url <页面地址> --text`。仅凭 MCP 返回的控件和选项引用操作，按新观察核实页面变化。以下页面依赖外部网络，未放入默认检查。

| 页面 | 实测结果 |
|---|---|
| [Selenium Web form](https://www.selenium.dev/selenium/web/web-form.html) | 按标签选择 Two，观察到该项 selected 为 true。分别操作复选框和单选框，观察到勾选变化。未提交表单 |
| [Playwright TodoMVC](https://demo.playwright.dev/todomvc/) | 新建待办、双击编辑、改名、勾选、切换 Active 和 Completed、清理本次待办。切换筛选时，两次都在追加一次观察后读到了更新结果 |

上述结果仅覆盖公开演示页。SSE 在本机回环的借用页面上验证，未覆盖登录态业务系统或托管模式的流式服务。
