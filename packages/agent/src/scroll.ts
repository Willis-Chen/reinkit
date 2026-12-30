import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import type { DeviceSession } from "@reinkit/host"
import { project, signature } from "./observation.js"

type View = Awaited<ReturnType<DeviceSession["observe"]>>
type Node = NonNullable<View["nodes"]>[number]
type Receipt = Awaited<ReturnType<DeviceSession["act"]>>
type Input = Record<string, unknown>

function identity(node: Node) {
  return JSON.stringify([node.windowId, node.id, node.role, node.bounds, node.name])
}

function children(nodes: Node[], root: Node) {
  // Native trees are in preorder. Do not match a sibling list or a fixed header.
  const refs = new Set([root.ref])
  return nodes.filter((node) => {
    if (typeof node.parent !== "string" || !refs.has(node.parent)) return false
    refs.add(node.ref)
    return true
  })
}

export type Search = {
  target: { ref: string }
  direction: "forward" | "backward"
  until: Input
  maxScrolls: number
}

// One bounded intent. Never retry an uncertain gesture, rebind a stale ref by position,
// or follow a moving list into another window. Only the outer action ID is public.
export async function scrollTo(
  session: DeviceSession,
  actionId: string,
  request: Search,
  initial: { view: View; platform: "android" | "ios" },
  gesture: (view: View, ref: string) => Parameters<DeviceSession["act"]>[0]["action"],
  signal: AbortSignal,
) {
  let steps = 0
  const finish = (status: Receipt["status"], code?: string) => ({ actionId, status, code, steps })
  const stop = (code: string) => finish(steps ? "dispatched" : "rejected", code)
  const deadline = performance.now() + 9000
  let anchor: string | undefined, scope: string | undefined, previous: string | undefined
  for (;;) {
    if (signal.aborted) return finish("cancelled", "SCROLL_STOPPED")
    if (performance.now() >= deadline) return stop("SCROLL_TIMEOUT")
    const view =
      steps === 0
        ? initial.view
        : await session.observe({
            surfaceId: "main",
            ...(initial.view.compact !== undefined ? { compact: initial.view.compact } : {}),
          })
    if (
      !view.nodes?.length ||
      view.compact !== initial.view.compact ||
      view.truncated ||
      (initial.platform === "android" && view.truncated !== false)
    )
      return stop("INCOMPLETE_TREE")
    const visible = view.nodes.filter((n) => n.sensitive === false)
    const nodes = project(visible, true)
    const currentScope = JSON.stringify([
      view.surfaceId,
      view.geometryVersion,
      view.width,
      view.height,
      [...new Set(visible.map((n) => n.package))],
      [...new Set(nodes.map((n) => n.windowId))],
    ])
    if (steps === 0) {
      const first = nodes.find((n) => n.ref === request.target.ref)
      if (!first?.scrollable) return stop("STALE_NODE")
      anchor = identity(first)
      scope = currentScope
    }
    if (scope !== currentScope) return stop("SCROLL_CONTEXT_CHANGED")
    const matches = nodes.filter(
      (n) => n.scrollable === true && n.enabled === true && identity(n) === anchor,
    )
    const list = matches[0]
    if (!list || matches.length !== 1) return stop("SCROLL_CONTEXT_CHANGED")
    const items = children(visible, list).filter((n) => n.visible === true)
    const ids = new Set(items.map((n) => n.ref))
    if (project(visible, true, request.until).some((n) => ids.has(n.ref))) return finish("matched")
    const content = signature({ ...view, nodes: visible.filter((n) => ids.has(n.ref)) })
    if (!items.length || previous === content) return stop("SCROLL_NO_PROGRESS")
    if (steps >= request.maxScrolls) return stop("SCROLL_LIMIT")
    previous = content
    if (signal.aborted) return finish("cancelled", "SCROLL_STOPPED")
    if (performance.now() >= deadline) return stop("SCROLL_TIMEOUT")
    const childId = randomUUID()
    const pending = await session.act({
      actionId: childId,
      observationId: view.observationId,
      action: gesture({ ...view, nodes }, list.ref),
    })
    const result =
      pending.status === "accepted"
        ? await session.wait({ actionId: childId, timeoutMs: 3000 })
        : pending
    if (result.status === "accepted" || result.status === "unknown")
      return finish("unknown", "CHECK_SCROLL_STATE")
    if (result.status !== "dispatched" && result.status !== "matched")
      return stop(result.code ?? "SCROLL_REJECTED")
    steps++
    // Accessibility scrolls can report delivery before their animation settles.
    await sleep(450)
  }
}
