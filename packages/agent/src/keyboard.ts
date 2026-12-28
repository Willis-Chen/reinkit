import { randomUUID } from "node:crypto"
import { type DeviceSession, isKeyboardKey, KeyboardInput } from "@reinkit/host"
import { check, type Input, keys, type Observation, record } from "./arguments.js"

export const maxSequenceKeys = 16
type Key = Parameters<typeof KeyboardInput.press>[0]
type Receipt = Awaited<ReturnType<DeviceSession["act"]>>

export function sequenceKeys(raw: Input, supported: readonly Key[]) {
  keys(raw, ["type", "version", "params"])
  check(raw.version === "1" && record(raw.params))
  keys(raw.params, ["keys"])
  const list = raw.params.keys
  check(Array.isArray(list) && list.length >= 2 && list.length <= maxSequenceKeys)
  const copy = [...list]
  check(
    copy.every(isKeyboardKey) && copy.every((key) => supported.includes(key)),
    "UNSUPPORTED_KEY",
  )
  return copy
}

// Frame refs and text change on every edit. A unique resource ID in the same
// app/window survives relayout. Keep bounds for anonymous or repeated IDs.
export function editorAnchor(
  view: Observation,
  allowRedacted = false,
  identityOf?: DeviceSession["editorIdentity"],
) {
  const nodes = view.nodes ?? []
  const editors = nodes.filter((n) => n.focused === true && n.editable === true)
  const field = editors[0]
  if (
    editors.length !== 1 ||
    !field ||
    (field.sensitive !== false && !(allowRedacted && field.acceptsText === true)) ||
    field.visible !== true ||
    field.enabled !== true ||
    (!field.id && !field.bounds)
  )
    return
  const uniqueId =
    !!field.id &&
    !!field.package &&
    field.windowId !== undefined &&
    view.truncated === false &&
    !nodes.some(
      (n) =>
        n !== field &&
        n.editable &&
        n.package === field.package &&
        n.windowId === field.windowId &&
        n.id === field.id,
    )
  const identity = (n: typeof field) =>
    JSON.stringify([n.package, n.windowId, n.id, n.role, uniqueId ? null : n.bounds])
  const editor = identityOf?.(view.observationId, field.ref)
  if (identityOf && !editor) return
  const key = identity(field)
  if (nodes.some((n) => n !== field && n.editable === true && identity(n) === key)) return
  return JSON.stringify([
    view.surfaceId,
    view.geometryVersion,
    view.width,
    view.height,
    nodes[0]?.package,
    key,
    editor,
  ])
}

// Only the parent intent is public. A child receipt must confirm dispatch before
// we refresh the consumed observation and attempt the next key.
export async function pressSequence(
  session: DeviceSession,
  actionId: string,
  list: Key[],
  initial: Observation,
  anchor: string,
  complete: (view: Observation) => boolean,
  signal: AbortSignal,
) {
  let completedKeys = 0
  let injected: boolean | undefined
  const finish = (status: Receipt["status"], code?: string) => ({
    actionId,
    status,
    code,
    injected,
    completedKeys,
  })
  let observationId = initial.observationId
  const used = new Set([observationId])
  for (const key of list) {
    if (signal.aborted) return finish("cancelled", "SEQUENCE_STOPPED")
    if (completedKeys) {
      let next: Observation
      try {
        next = await session.observe({ surfaceId: initial.surfaceId, include: ["nodes"] })
      } catch {
        return finish("unknown", "OBSERVATION_UNAVAILABLE")
      }
      if (signal.aborted) return finish("cancelled", "SEQUENCE_STOPPED")
      if (used.has(next.observationId)) return finish("rejected", "STALE_OBSERVATION")
      if (!complete(next)) return finish("rejected", "INCOMPLETE_TREE")
      const current = editorAnchor(next, false, session.editorIdentity?.bind(session))
      if (!current) return finish("rejected", "NO_FOCUSED_EDITOR")
      if (anchor !== current) return finish("rejected", "EDITOR_CHANGED")
      observationId = next.observationId
      used.add(observationId)
    }
    const child = randomUUID()
    try {
      let result = await session.act({
        actionId: child,
        observationId,
        action: KeyboardInput.press(key),
      })
      if (result.actionId === child && result.status === "accepted")
        result = await session.wait({ actionId: child, timeoutMs: 6500 })
      if (result.actionId !== child) return finish("unknown", "CHECK_RECEIPT")
      if (result.injected === true || !completedKeys) injected = result.injected
      if (result.status === "accepted") return finish("unknown", result.code ?? "CHECK_RECEIPT")
      if (result.status !== "dispatched" && result.status !== "matched")
        return finish(result.status, result.code)
      completedKeys++
    } catch {
      return finish("unknown", "CHECK_RECEIPT")
    }
  }
  return finish("dispatched")
}
