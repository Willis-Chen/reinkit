import { createHash } from "node:crypto"
import { type DeviceSession, uiActionHints } from "@reinkit/host"
import { check, type Input, record } from "./arguments.js"

type Observation = Awaited<ReturnType<DeviceSession["observe"]>>
type Nodes = NonNullable<Observation["nodes"]>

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
          ...(controlDetails && typeof longClickable === "boolean" ? { longClickable } : {}),
          ...(controlDetails &&
          editable === false &&
          (clickable === true || longClickable === true) &&
          typeof text === "string"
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
  // Match ancestor IDs without adding those fields to the returned children.
  const parents: Nodes =
    record(scope) && scope.id !== undefined && !controlDetails ? project(nodes, true) : safe
  return matchNodes(safe, filter, true, parents)
}

export function matchNodes(
  safe: Nodes,
  filter: Input | undefined,
  aliases: boolean,
  parents = safe,
) {
  if (!filter) return safe
  const { within, ...target } = filter
  const matches = (n: Nodes[number], fields: Input) =>
    Object.entries(fields).every(
      ([key, want]) =>
        n[key] === want || (aliases && key === "role" && n.role && commonRole(n.role) === want),
    )
  const candidates = safe.filter((node) => matches(node, target))
  if (!record(within)) return candidates
  const byRef = new Map(parents.map((n) => [n.ref, n]))
  if (byRef.size !== parents.length) return []
  return candidates.filter((node) => {
    // Only follow the public parent chain in this observation. No position fallback.
    const seen = new Set([node.ref])
    let ref = node.parent
    let found = false
    while (typeof ref === "string") {
      if (seen.has(ref)) return false
      seen.add(ref)
      const parent = byRef.get(ref)
      if (!parent) break
      if (matches(parent, within)) found = true
      ref = parent.parent
    }
    return found
  })
}

function subtree(safe: Nodes, scope: Input) {
  const roots = matchNodes(safe, scope, true)
  const [root] = roots
  check(root, "TARGET_NOT_FOUND")
  check(roots.length === 1, "AMBIGUOUS_TARGET")
  const children = new Map<string, string[]>()
  const refs = new Set<string>()
  for (const node of safe) {
    check(!refs.has(node.ref), "INCOMPLETE_TREE")
    refs.add(node.ref)
    if (typeof node.parent !== "string") continue
    const list = children.get(node.parent) ?? []
    list.push(node.ref)
    children.set(node.parent, list)
  }
  // Traverse public parent links only. Reject cycles instead of guessing the boundary.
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
    ? { key: scopeKey(scope), signature: publicSignature(view, subtree(safe, scope)) }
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
