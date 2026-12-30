import { createHash } from "node:crypto"
import { type DeviceSession, uiActionHints } from "@reinkit/host"
import { check, type Input, record } from "./arguments.js"

type Observation = Awaited<ReturnType<DeviceSession["observe"]>>
type Nodes = NonNullable<Observation["nodes"]>

// Android AccessibilityWindowInfo types. Count windows, not packages. Don't
// infer an overlay or obstruction from layer order (e.g. the status bar).
export function windowSummary(windows: { type: number; ime: boolean; active: boolean }[]) {
  const kind = (w: (typeof windows)[number]) =>
    w.ime ? "keyboard" : w.type === 1 ? "application" : w.type === 3 ? "system" : "other"
  const counts = { application: 0, system: 0, keyboard: 0, other: 0 }
  for (const w of windows) counts[kind(w)]++
  const active = windows.filter((w) => w.active)
  return {
    application: counts.application,
    system: counts.system,
    ...(counts.other ? { other: counts.other } : {}),
    ...(active.length === 1 && active[0] ? { active: kind(active[0]) } : {}),
    keyboardVisible: counts.keyboard > 0,
  }
}

function commonRole(role: string) {
  const value = role.toLowerCase()
  switch (value) {
    case "textfield":
    case "textview":
    case "searchfield":
    case "editable":
      return "textbox"
    case "statictext":
      return "text"
    case "scrollview":
      return "list"
    default:
      return value
  }
}

// Filter and match before exposing any data. Keep native role for existing clients.
export function project(
  nodes: Observation["nodes"],
  controlDetails: boolean,
  filter?: Record<string, unknown>,
  gone = false,
) {
  const hints = uiActionHints(nodes)
  const safe: Nodes =
    nodes
      ?.filter(
        (n) =>
          n.visible === true &&
          (n.sensitive === false || (n.editable === true && n.acceptsText === true)),
      )
      .map((n): Nodes[number] =>
        n.sensitive === false
          ? n
          : {
              ref: n.ref,
              role: "textbox",
              name: "",
              editable: true,
              enabled: n.enabled,
              focused: n.focused,
              bounds: n.bounds,
            },
      )
      .map(
        ({
          ref,
          parent,
          id,
          windowId,
          role,
          name,
          bounds,
          enabled,
          clickable,
          longClickable,
          text,
          description,
          editable,
          focused,
          checked,
          scrollable,
          selected,
        }) => ({
          ref,
          parent,
          role,
          ...((controlDetails || filter?.id !== undefined) && typeof id === "string" && id
            ? { id }
            : {}),
          ...((controlDetails || filter?.windowId !== undefined) && Number.isSafeInteger(windowId)
            ? { windowId }
            : {}),
          ...(controlDetails && role && commonRole(role) !== role
            ? { commonRole: commonRole(role) }
            : {}),
          name,
          ...((controlDetails || filter?.longClickable !== undefined) &&
          typeof longClickable === "boolean"
            ? { longClickable }
            : {}),
          ...(controlDetails &&
          editable === false &&
          typeof text === "string" &&
          (clickable === true ||
            longClickable === true ||
            (role === "text" && !!description && name === description && !!text && text !== name))
            ? { text }
            : {}),
          ...(hints.has(ref) ? { hint: hints.get(ref) } : {}),
          bounds,
          enabled,
          clickable,
          editable,
          focused,
          checked,
          scrollable:
            scrollable ??
            (role && ["Table", "CollectionView", "ScrollView"].includes(role) ? true : undefined),
          selected,
        }),
      ) ?? []

  const scope = filter?.within
  // Inspect ancestor IDs and sibling window identity without returning extra fields.
  const detail =
    (record(scope) && scope.id !== undefined) || !!filter?.sibling || !!filter?.containing
  const parents: Nodes = detail && !controlDetails ? project(nodes, true) : safe
  return matchNodes(safe, filter, true, parents, gone, nodes)
}

export function matchNodes(
  safe: Nodes,
  filter: Input | undefined,
  aliases: boolean,
  parents = safe,
  gone = false,
  hierarchy = parents,
) {
  if (!filter) return safe
  const { within, sibling, containing, ...target } = filter
  const relation = sibling ?? containing
  const matches = (n: Nodes[number], fields: Input) =>
    Object.entries(fields).every(
      ([key, want]) =>
        n[key] === want || (aliases && key === "role" && n.role && commonRole(n.role) === want),
    )
  const candidates = safe.filter((node) => matches(node, target))
  if (!record(within) && !record(relation)) return candidates
  const byRef = new Map(parents.map((n) => [n.ref, n]))
  if (record(relation)) {
    // A missing row is not evidence that its button disappeared.
    const peers = parents.filter((n) => matches(n, relation))
    check(peers.length <= 1, "AMBIGUOUS_TARGET")
    const anchor = peers[0]
    if (!anchor && !gone) return []
    check(anchor, "TARGET_NOT_FOUND")
    check(byRef.size === parents.length && typeof anchor.parent === "string", "INCOMPLETE_TREE")
    const row = byRef.get(anchor.parent)
    check(row && row.windowId === anchor.windowId, "INCOMPLETE_TREE")
    const seen = new Set([anchor.ref])
    let ancestor: Nodes[number] | undefined = row
    while (ancestor) {
      check(!seen.has(ancestor.ref) && ancestor.windowId === anchor.windowId, "INCOMPLETE_TREE")
      seen.add(ancestor.ref)
      ancestor = typeof ancestor.parent === "string" ? byRef.get(ancestor.parent) : undefined
    }
    if (containing) {
      seen.delete(anchor.ref)
      return candidates.filter((n) => seen.has(n.ref))
    }
    return candidates.filter(
      (n) =>
        n.ref !== anchor.ref &&
        n.parent === anchor.parent &&
        byRef.get(n.ref)?.windowId === anchor.windowId,
    )
  }
  if (!record(within)) return candidates
  // Preserve native parent refs. Invisible nodes may connect visible endpoints
  // but never match a selector or contribute their attributes to the result.
  const links = new Map(hierarchy.filter((n) => n.sensitive !== true).map((n) => [n.ref, n.parent]))
  if (byRef.size !== parents.length) return []
  return candidates.filter((node) => {
    // Only follow the supplied parent chain in this observation. No position fallback.
    const seen = new Set([node.ref])
    let ref = node.parent
    let found = false
    while (typeof ref === "string") {
      if (seen.has(ref)) return false
      seen.add(ref)
      const parent = byRef.get(ref)
      if (parent && matches(parent, within)) found = true
      ref = links.get(ref)
    }
    return found
  })
}

function subtree(safe: Nodes, scope: Input, hierarchy: Nodes = safe) {
  const roots = matchNodes(safe, scope, true)
  const [root] = roots
  check(root, "TARGET_NOT_FOUND")
  check(roots.length === 1, "AMBIGUOUS_TARGET")
  const children = new Map<string, string[]>()
  const refs = new Set<string>()
  for (const node of hierarchy) {
    if (node.sensitive === true) continue
    check(!refs.has(node.ref), "INCOMPLETE_TREE")
    refs.add(node.ref)
    if (typeof node.parent !== "string") continue
    const list = children.get(node.parent) ?? []
    list.push(node.ref)
    children.set(node.parent, list)
  }
  // Follow parent links, returning only public nodes. Reject cycles instead of guessing the boundary.
  const included = new Set([root.ref])
  for (const parent of included) {
    for (const child of children.get(parent) ?? []) {
      check(!included.has(child), "INCOMPLETE_TREE")
      included.add(child)
    }
  }
  // The host numbers same-label actions across the entire page. A sibling
  // outside this subtree can change that advisory hint without a local edit.
  return safe.filter((n) => included.has(n.ref)).map(({ hint, ...fields }) => fields)
}

export function scopeKey(scope: Input) {
  return createHash("sha256")
    .update(JSON.stringify([scope.id, scope.name, scope.role]))
    .digest("hex")
}

// Hash only visible, non-sensitive fields. Per-read refs must never count as a change.
function publicSignature(view: Observation, safe: Nodes) {
  const index = new Map(safe.map(({ ref }, i) => [ref, i]))
  return createHash("sha256")
    .update(
      JSON.stringify([
        view.width,
        view.height,
        view.geometryVersion,
        safe.map(({ ref, parent, ...fields }) => [index.get(String(parent)), fields]),
      ]),
    )
    .digest("hex")
}

export function treeSummary(view: Observation, compareEditor = false, scope?: Input) {
  const safe = project(view.nodes, true)
  const signature = publicSignature(view, safe)
  const local = scope
    ? { key: scopeKey(scope), signature: publicSignature(view, subtree(safe, scope, view.nodes)) }
    : undefined
  // A fixed accessibility label can mask an edit. Keep the value out of the projection
  // and its digest out of wait.since, which compares the original public tree.
  const field = compareEditor
    ? view.nodes?.find(
        (n) =>
          n.visible === true && n.sensitive === false && n.editable === true && n.focused === true,
      )
    : undefined
  const value = field?.text ?? field?.value
  const editor =
    typeof value === "string" ? createHash("sha256").update(value).digest("hex") : undefined
  return {
    signature,
    compact: view.compact,
    local,
    editor,
    count: safe.length,
    id: view.observationId,
    surfaceId: view.surfaceId,
  }
}

export function signature(view: Observation) {
  return treeSummary(view).signature
}

export function context(view: Observation, allows?: (id: string) => boolean) {
  const windows = new Set<number>()
  const apps = new Set<string>()
  let focused = false
  for (const n of view.nodes ?? []) {
    if (n.visible !== true || (n.sensitive !== false && n.acceptsText !== true)) continue
    if (Number.isSafeInteger(n.windowId)) windows.add(n.windowId as number)
    if (typeof n.package === "string" && allows?.(n.package)) apps.add(n.package)
    if (n.focused) focused = true
  }
  return { windowIds: [...windows], focused, ...(allows ? { visibleAppIds: [...apps] } : {}) }
}
