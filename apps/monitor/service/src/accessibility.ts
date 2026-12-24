import { type DeviceSession, type RuntimeSession, uiActionHints, uiViewport } from "@reinkit/host"
import type { Send } from "./video.js"

type View = Awaited<ReturnType<RuntimeSession["observe"]>>

// The bridge transports only the semantics needed for the visible native AX subtree.
const iosControls = new Set([
  "Button",
  "Switch",
  "Link",
  "Icon",
  "TextField",
  "SearchField",
  "TextView",
])

export function accessibleNodes(view: View, ios = false) {
  const viewport = uiViewport(view)
  if (viewport.shifted) return []
  const hints = uiActionHints(view.nodes)
  return (view.nodes ?? []).flatMap((node) => {
    const {
      ref,
      parent,
      name,
      role,
      bounds,
      visible,
      sensitive,
      enabled,
      clickable,
      focused,
      checked,
      selected,
    } = node
    if (
      visible !== true ||
      sensitive !== false ||
      !Array.isArray(bounds) ||
      bounds.length !== 4 ||
      !bounds.every(Number.isSafeInteger) ||
      bounds[2] <= bounds[0] ||
      bounds[3] <= bounds[1] ||
      bounds[2] <= 0 ||
      bounds[3] <= 0 ||
      bounds[0] >= view.width ||
      bounds[1] >= view.height
    )
      return []
    const hint = hints.get(ref)
    return [
      {
        ref,
        parent: typeof parent === "string" ? parent : undefined,
        name: hint ? `${name} · ${hint}` : name,
        role,
        bounds,
        enabled: enabled === true,
        clickable:
          (ios ? iosControls.has(role) : clickable === true) &&
          viewport.center(bounds) !== undefined,
        focused: focused === true,
        checked:
          checked === true ||
          (ios && role === "Switch" && (node.value === "1" || node.value === "true")),
        selected: selected === true,
      },
    ]
  })
}

export class Accessibility {
  private revision = 0
  private reading: Promise<void> | undefined
  private pressing = false
  private latest?: { observationId: string; refs: Set<string> }
  private ended = false

  constructor(
    private readonly session: DeviceSession & { nextActionId?: () => string },
    readonly stream: string,
    private readonly geometry: number,
    private readonly send: Send,
    private readonly iosSize?: { width: number; height: number },
  ) {}

  invalidate() {
    this.revision++
    delete this.latest
  }

  stop() {
    this.ended = true
    delete this.latest
  }

  async refresh(treeRequest?: string) {
    // A query reads the current screen, even if an earlier background read is still pending.
    if (treeRequest && this.reading) await this.reading
    if (this.reading || this.ended || this.pressing) return
    this.reading = this.read(treeRequest)
    try {
      await this.reading
    } finally {
      this.reading = undefined
    }
  }

  private async read(treeRequest?: string) {
    const header = { type: treeRequest ? "snapshot" : "tree", treeRequest, stream: this.stream }
    const revision = this.revision
    try {
      const view = await this.session.observe({ surfaceId: "main", include: ["nodes"] })
      if (this.ended || this.revision !== revision) return
      if (
        view.surfaceId !== "main" ||
        view.geometryVersion !== this.geometry ||
        !view.nodes ||
        (this.iosSize &&
          Math.abs((view.width * this.iosSize.height) / view.height / this.iosSize.width - 1) >
            0.02)
      )
        throw new Error("Stale")
      if (treeRequest && !view.nodes.length && !this.iosSize) {
        const shell = (await this.session.describe()).capabilities["ui.shell"]
        if (this.ended || this.revision !== revision) return
        if (shell?.state === "unavailable") {
          delete this.latest
          const message =
            shell.reason === "automation_busy"
              ? "其他自动化服务占用了 UiAutomation，释放后请刷新。"
              : shell.reason === "automation_denied"
                ? "系统拒绝 Shell 读取节点树。"
                : "Shell 未能连接 UiAutomation，请稍后刷新。"
          return this.send({ ...header, nodes: [], message })
        }
      }
      const nodes = accessibleNodes(view, !!this.iosSize)
      const { observationId, width, height } = view
      this.latest = {
        observationId,
        refs: new Set(nodes.filter((n) => n.enabled && n.clickable).map((n) => n.ref)),
      }
      await this.send({ ...header, observationId, width, height, nodes })
    } catch {
      if (this.ended || this.revision !== revision) return
      delete this.latest
      await this.send({
        ...header,
        nodes: [],
        message: treeRequest ? "读取失败，请检查前台应用后重试。" : undefined,
      })
    }
  }

  async press(observationId: string, ref: string) {
    if (this.latest?.observationId !== observationId || !this.latest.refs.has(ref))
      throw new Error("Stale")
    this.invalidate()
    this.pressing = true
    try {
      await this.activate(observationId, ref)
    } finally {
      this.pressing = false
    }
  }

  private async activate(observationId: string, ref: string) {
    await this.session.acquireControl()
    try {
      const actionId = this.session.nextActionId?.() ?? crypto.randomUUID()
      const first = await this.session.act({
        observationId,
        actionId,
        action: { type: "activate", target: { ref } },
      })
      const receipt =
        first.status === "accepted" ? await this.session.wait({ actionId, timeoutMs: 8000 }) : first
      if (receipt.status !== "matched" && receipt.status !== "dispatched")
        throw new Error("Unconfirmed")
    } finally {
      await this.session.releaseControl()
    }
  }
}
