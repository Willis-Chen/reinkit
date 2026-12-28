import type { Action, Binding, Observation } from "@reinkit/protocol"
import type { RuntimeClient } from "./transport.js"

export type UiNode = {
  ref: string
  name: string
  role: string
  package: string
  className: string
  id: string
  text: string
  description: string
  windowId: number
  depth: number
  parent?: string
  bounds: [number, number, number, number]
  visible: boolean
  editable: boolean
  acceptsText?: boolean
  clickable: boolean
  longClickable: boolean
  enabled: boolean
  focused: boolean
  accessibilityFocused: boolean
  selected: boolean
  checked: boolean
  sensitive: boolean
  scrollable: boolean
}
type Predicate = Partial<Omit<UiNode, "bounds">> & { textContains?: string; textRegex?: string } & (
    | { x: number; y: number }
    | { x?: never; y?: never }
  )
export type UiSelector = Predicate & { index?: number; ancestor?: Predicate }
export type UiRule = {
  package: string
  selector: UiSelector
  action: "ui.activate" | "ui.longClick" | "ui.focus"
}
export type UiOptions = {
  surfaceId?: string
  backend?: "shell" | "app" | "auto"
  /** Android's accessibility hierarchy (default true). False requests non-important views too. */
  compact?: boolean
  allWindows?: boolean
}
export type UiSnapshot = { backend: string; truncated: boolean; nodes: UiNode[] }
export type UiDelta = { added: UiNode[]; removed: string[]; order: string[] }
type NodeAction = "activate" | "longClick" | "check" | "setText" | "focus" | "clearFocus" | "scroll"

function rectangle(bounds: unknown): bounds is UiNode["bounds"] {
  return (
    Array.isArray(bounds) &&
    bounds.length === 4 &&
    bounds.every(Number.isSafeInteger) &&
    bounds[2] > bounds[0] &&
    bounds[3] > bounds[1]
  )
}

/** Inspect a single observation. Re-observe a moving window before deriving any tap point. */
export function uiViewport({ width, height, nodes }: Observation) {
  const shifted =
    nodes?.some((node) => {
      if (
        node.parent != null ||
        node.visible !== true ||
        node.scrollable === true ||
        !rectangle(node.bounds)
      )
        return false
      const [left, top, right, bottom] = node.bounds
      // A sliding activity can have a plausible back-button center even while its root is displaced.
      return (
        right - left >= width * 0.9 &&
        bottom - top >= height * 0.75 &&
        ((left > 0 && right > width) || (left < 0 && right < width))
      )
    }) ?? false
  return {
    shifted,
    center(bounds: unknown) {
      if (shifted || !rectangle(bounds)) return
      const [left, top, right, bottom] = bounds
      const x = Math.floor((left + right) / 2)
      const y = Math.floor((top + bottom) / 2)
      return x >= 0 && x < width && y >= 0 && y < height ? { x, y } : undefined
    },
  }
}

/** Local context for duplicate controls, scoped to one observation. Never use a hint as a ref. */
export function uiActionHints(nodes: Observation["nodes"]) {
  const actions =
    nodes?.filter(
      (n) =>
        n.visible === true &&
        n.sensitive === false &&
        n.enabled === true &&
        n.editable !== true &&
        ((n.clickable === true && (n.role === "button" || n.role === "image")) ||
          (n.clickable === undefined && n.role === "Button")) &&
        n.name.trim(),
    ) ?? []
  const hints = new Map<string, string>()
  function groupBy(key: "name" | "parent") {
    const groups = new Map<string, typeof actions>()
    for (const n of actions) {
      const value = n[key]
      if (typeof value !== "string" || !value) continue
      const group = groups.get(value)
      if (group) group.push(n)
      else groups.set(value, [n])
    }
    return groups
  }
  const byName = groupBy("name")
  const byParent = groupBy("parent")
  for (const group of byName.values()) {
    if (group.length < 2) continue
    group.forEach((n, i) => {
      const siblings = typeof n.parent === "string" ? byParent.get(n.parent) : undefined
      const context = siblings
        ?.filter(
          (s) =>
            s.name !== n.name &&
            (s.role === "button" || s.role === "Button") &&
            s.name.length <= 40,
        )
        .slice(0, 2)
        .map((s) => s.name)
      const position = `${i + 1}/${group.length}`
      hints.set(n.ref, context?.length ? `${position} · ${context.join(" / ")}` : position)
    })
  }
  return hints
}

function nodes(raw: unknown): UiNode[] {
  if (
    !Array.isArray(raw) ||
    raw.some(
      (n) =>
        typeof n?.ref !== "string" ||
        typeof n?.role !== "string" ||
        typeof n?.name !== "string" ||
        !Array.isArray(n.bounds) ||
        n.bounds.length !== 4 ||
        !n.bounds.every(Number.isInteger),
    )
  )
    throw new Error("Invalid UI nodes")
  return raw
}

/** A query result alone cannot authorize a write. Bind to the exact observation shown to the caller. */
export class AndroidUi {
  constructor(
    private readonly client: Pick<RuntimeClient, "request">,
    private readonly binding: Binding,
  ) {}
  private async read(operation: string, params: Record<string, unknown>) {
    const result = await this.client.request("android.invoke", {
      ...this.binding,
      operation,
      params,
    })
    if (result.ok !== true)
      throw new Error(typeof result.code === "string" ? result.code : "UI_UNAVAILABLE")
    if (params.compact !== undefined && result.compact !== params.compact)
      throw new Error("UNSUPPORTED_TREE_MODE")
    return result
  }
  async status() {
    return this.read("ui.status", {})
  }
  async tree(options: UiOptions = {}): Promise<UiSnapshot> {
    const raw = await this.read("ui.tree", options)
    if (typeof raw.backend !== "string" || typeof raw.truncated !== "boolean")
      throw new Error("Invalid UI tree")
    return { backend: raw.backend, truncated: raw.truncated, nodes: nodes(raw.nodes) }
  }
  async changes(known: string[], options: UiOptions = {}): Promise<UiDelta> {
    const raw = await this.read("ui.tree", { ...options, known })
    if (raw.truncated !== false) throw new Error("PARTIAL_TREE")
    const delta = raw.delta as UiDelta
    if (
      !Array.isArray(delta?.removed) ||
      !Array.isArray(delta.order) ||
      [...delta.removed, ...delta.order].some((ref) => typeof ref !== "string")
    )
      throw new Error("Invalid UI delta")
    return { added: nodes(delta.added), removed: delta.removed, order: delta.order }
  }
  async findAll(selector: UiSelector, options: UiOptions = {}) {
    const result = await this.read("ui.find", { ...options, selector })
    if (result.truncated !== false) throw new Error("PARTIAL_TREE")
    return nodes(result.nodes)
  }
  async find(selector: UiSelector, options: UiOptions = {}) {
    const found = await this.findAll(selector, options)
    if (found.length > 1) throw new Error("AMBIGUOUS_NODE")
    return found[0]
  }
  async wait(
    selector: UiSelector,
    options: UiOptions & { gone?: boolean; timeoutMs?: number } = {},
  ) {
    const raw = await this.read("ui.wait", { ...options, selector })
    return nodes(raw.nodes)
  }
  async stable(options: UiOptions & { quietMs?: number; timeoutMs?: number } = {}) {
    return nodes((await this.read("ui.stable", options)).nodes)
  }
  static rules(rules: UiRule[]): Action {
    return { type: "ui.rules.set", version: "1", params: { rules } }
  }
  static action(
    observation: Observation,
    ref: string,
    action: NodeAction,
    params: Record<string, unknown> = {},
  ): Action {
    if (!observation.nodes?.some((n) => n.ref === ref)) throw new Error("STALE_NODE")
    if (action === "activate") return { type: "activate", target: { ref } }
    return {
      type: `ui.${action}`,
      version: "1",
      params: { ...params, surfaceId: observation.surfaceId, ref },
    }
  }
}
