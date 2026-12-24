import { BrowserDevice, type BrowserSession } from "@reinkit/host"

export type CreateBrowser = {
  type: "webCreate"
  mode?: "public" | "restricted"
  url: string
  origins: string[]
  engine: "chromium" | "firefox" | "webkit"
  width: number
  height: number
  headed: boolean
  takeover: boolean
  text: boolean
}

// Ownership is separate from watching. A viewer can only destroy contexts
// it created itself, even if another process explicitly shared write access.
export class BrowserOwner {
  private readonly sessions = new Map<string, Pick<BrowserSession, "close">>()
  private closed = false
  private opening: Promise<string> | undefined

  create(request: CreateBrowser) {
    if (this.closed || this.opening) throw new Error("BUSY")
    this.opening = this.start(request).finally(() => {
      this.opening = undefined
    })
    return this.opening
  }
  private async start(request: CreateBrowser) {
    const {
      url,
      origins,
      engine,
      width,
      height,
      headed,
      takeover,
      text,
      mode = "restricted",
    } = request
    const site = URL.parse(url)
    if (
      !site ||
      !["http:", "https:"].includes(site.protocol) ||
      site.username ||
      site.password ||
      !site.hostname
    )
      throw new Error("INVALID_URL")
    if (
      !["chromium", "webkit", "firefox"].includes(engine) ||
      !Array.isArray(origins) ||
      (mode !== "public" && mode !== "restricted") ||
      (mode === "public" && origins.length !== 0) ||
      !origins.every((o) => typeof o === "string") ||
      ![headed, takeover, text].every((o) => typeof o === "boolean")
    )
      throw new Error("INVALID_OPTIONS")
    const device = new BrowserDevice("monitor", {
      url: site.href,
      installMissing: true,
      engine,
      headed,
      viewport: { width, height },
      origins: [site.origin, ...origins],
      monitor: takeover ? "takeover" : "watch",
    })
    const options: Parameters<BrowserDevice["openSession"]>[0] = {
      permissions: [
        "ui.observe",
        ...(takeover ? ["control" as const] : []),
        ...(takeover && text ? ["input.text" as const] : []),
      ],
      required: ["ui.observe"],
    }
    const session =
      mode === "public"
        ? await device.openMonitorPreview(options)
        : await device.openSession(options)
    const id = session.monitorId
    if (!id || this.closed) {
      await session.close()
      throw new Error("CLOSED")
    }
    this.sessions.set(id, session)
    return id
  }
  async destroy(serial: string) {
    const session = this.sessions.get(serial)
    if (!session) throw new Error("NOT_OWNED")
    await session.close()
    this.sessions.delete(serial)
  }
  async close() {
    this.closed = true
    await Promise.allSettled([...this.sessions.values()].map((s) => s.close()))
    this.sessions.clear()
    await this.opening?.catch(() => {})
  }
}
export function creationError(error: unknown) {
  switch (error instanceof Error ? error.message : "") {
    case "INVALID_VIEWPORT":
      return "宽度和高度须为 2 到 8192 的整数。"
    case "INVALID_URL":
      return "请输入完整的 HTTP 或 HTTPS 网址，不能包含账号密码。"
    case "ORIGIN_DENIED":
      return "跳转或内嵌页面超出访问范围。请检查网址，或在受限浏览中补充可信来源。"
    case "BROWSER_LOAD_TIMEOUT":
      return "页面或内嵌内容加载超时，请检查网络后重试。"
    case "INVALID_ORIGIN":
      return "请检查额外授权来源，每项只填写协议、主机和端口。"
    case "FFMPEG_REQUIRED":
      return "缺少带 libx264 的 FFmpeg。请检查网络或手动安装后重试。"
    case "BROWSER_REQUIRED":
      return "无法安装浏览器。请检查网络和可用空间，或用 reinkit install web 引擎名 预装。"
    case "BUSY":
      return "已有浏览器正在启动，请稍候。"
    case "BROWSER_START_FAILED":
      return "页面加载失败。请检查网址、网络和站点服务状态。"
    default:
      return "浏览器启动失败。请检查所选 Playwright 引擎是否已安装，以及本机共享目录是否可用。"
  }
}
