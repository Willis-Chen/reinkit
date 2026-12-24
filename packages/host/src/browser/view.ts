import { createHash, randomUUID } from "node:crypto"
import type { BrowserObservation, BrowserOption } from "@reinkit/protocol"
import type { Page } from "playwright-core"
import { TargetError } from "../target-error.js"

export const lifetime = 30000
export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

type Box = { x: number; y: number; width: number; height: number }
type Entry = {
  role: string
  ref?: string
  box?: Box
  name?: string
  text?: string
  placeholder?: string
  disabled?: boolean
  active?: boolean
  checked?: boolean | "mixed"
  selected?: boolean
  cursor?: string
  children?: (Entry | string)[]
}
type Node = NonNullable<BrowserObservation["nodes"]>[number]
// The HTML value is never projected. It participates in the stale check even
// when the site replaces a choice without changing its visible label.
export async function choices(page: Page, ref: string, limit: number, match?: string) {
  return page.getByRef(ref).evaluate(
    (el, { limit, match }) => {
      if (!(el instanceof HTMLSelectElement)) return
      const items = []
      let truncated = false
      for (let i = 0; i < el.options.length; i++) {
        const opt = el.options.item(i)
        if (!opt || (match !== undefined && opt.value !== match)) continue
        if (items.length >= limit && truncated && !opt.selected) continue
        const group = opt.parentElement instanceof HTMLOptGroupElement ? opt.parentElement : null
        if (opt.closest('[hidden],[aria-hidden="true"]')) continue
        if (
          getComputedStyle(opt).display === "none" ||
          (group && getComputedStyle(group).display === "none")
        )
          continue
        // Preserve the selected label even when it is near the end of a long list.
        if (items.length >= limit) {
          truncated = true
          if (!opt.selected) continue
          let replace = items.length - 1
          while (replace >= 0 && items[replace]?.selected) replace--
          if (replace < 0) break
          items.splice(replace, 1)
        }
        items.push({
          index: opt.index,
          label: opt.label,
          value: opt.value,
          group: group?.label,
          enabled:
            !opt.matches(':disabled,[aria-disabled="true"]') &&
            group?.getAttribute("aria-disabled") !== "true",
          selected: opt.selected,
        })
        if (match !== undefined) break
      }
      return { items, truncated }
    },
    { limit, match },
    { timeout: 1500 },
  )
}
type Choices = NonNullable<Awaited<ReturnType<typeof choices>>>
const editors = new Set(["textbox", "searchbox", "spinbutton", "combobox"])
const controls = new Set([
  "button",
  "link",
  "menuitem",
  "tab",
  "radio",
  "checkbox",
  "switch",
  "option",
  "slider",
  "treeitem",
  "menuitemradio",
  "menuitemcheckbox",
  "combobox",
])
const scopes = new Set(["row", "listitem", "form", "dialog", "alertdialog", "group", "article"])
const checkable = new Set(["checkbox", "radio", "switch", "menuitemradio", "menuitemcheckbox"])
type Rect = { left: number; top: number; right: number; bottom: number }

// ARIA boxes are relative to the viewport even for children clipped by a
// scroll panel. Only consult styles where a child extends beyond its parent.
async function clippingRegions(
  page: Page,
  tree: (Entry | string)[],
  hidden: Set<string>,
  width: number,
  height: number,
) {
  const candidates = new Set<string>()
  function collect(item: Entry | string) {
    if (typeof item === "string" || item.role === "iframe" || (item.ref && hidden.has(item.ref)))
      return
    const { ref, box } = item
    for (const child of item.children ?? []) {
      if (typeof child === "string") continue
      const c = child.box
      if (
        ref &&
        box &&
        box.x < width &&
        box.y < height &&
        box.x + box.width > 0 &&
        box.y + box.height > 0 &&
        c &&
        c.width > 0 &&
        c.height > 0 &&
        (c.x < box.x ||
          c.y < box.y ||
          c.x + c.width > box.x + box.width ||
          c.y + c.height > box.y + box.height)
      )
        candidates.add(ref)
      collect(child)
    }
  }
  for (const entry of tree) collect(entry)
  const regions = await Promise.all(
    Array.from(candidates, async (ref) => {
      const region = await page.getByRef(ref).evaluate(
        (el) => {
          const { overflowX, overflowY } = getComputedStyle(el)
          if (overflowX === "visible" && overflowY === "visible") return
          const box = el.getBoundingClientRect()
          const left = box.left + el.clientLeft
          const top = box.top + el.clientTop
          return {
            x: overflowX !== "visible",
            y: overflowY !== "visible",
            left,
            top,
            right: left + el.clientWidth,
            bottom: top + el.clientHeight,
            scrollable:
              (["scroll", "auto"].includes(overflowY) && el.scrollHeight > el.clientHeight) ||
              (["scroll", "auto"].includes(overflowX) && el.scrollWidth > el.clientWidth),
            scrollLeft: el.scrollLeft,
            scrollTop: el.scrollTop,
          }
        },
        undefined,
        { timeout: 1500 },
      )
      return [ref, region] as const
    }),
  )
  return new Map(regions)
}

// A rich editor may appear as a generic node whose text contains the complete value.
// Resolve private controls first. The final page snapshot owns the live ref namespace.
async function maskedRefs(page: Page) {
  const fields = await page
    .locator(
      "input[type=password]:visible,input[type=file]:visible,[contenteditable]:not([contenteditable=false]):visible",
    )
    .all()
  if (fields.length > 64) throw new TargetError("OBSERVATION_TOO_LARGE")
  const refs = new Set<string>()
  await Promise.all(
    fields.map(async (field) => {
      const tree = (await field.ariaSnapshotJSON({
        mode: "ai",
        depth: 1,
        timeout: 1500,
      })) as Entry[]
      for (const entry of tree) if (entry.ref) refs.add(entry.ref)
    }),
  )
  return refs
}

// Never forward raw snapshots. They also contain input values, link URLs and frame contents.
export async function snapshot(page: Page) {
  const viewport = () => page.evaluate(() => [innerWidth, innerHeight, scrollX, scrollY] as const)
  const before = await viewport()
  const hidden = await maskedRefs(page)
  const tree = (await page.ariaSnapshotJSON({
    mode: "ai",
    boxes: true,
    depth: 60,
    timeout: 2500,
  })) as (Entry | string)[]
  const regions = await clippingRegions(page, tree, hidden, before[0], before[1])
  const [width, height, x, y] = await viewport()
  if (before.some((v, i) => v !== [width, height, x, y][i]))
    throw new TargetError("STALE_OBSERVATION")
  const nodes: Node[] = []
  const refs = new Map<string, { key: string; node: Node; choices?: Choices }>()
  const geometry = [width, height, x, y].join(",")
  let heading = ""
  function visit(item: Entry | string, parent: string | undefined, context: string, clip: Rect) {
    if (typeof item === "string" || item.role === "iframe") return
    const { role, ref, box } = item
    if (ref && hidden.has(ref)) return
    const region = ref ? regions.get(ref) : undefined
    if (role === "heading") heading = digest(item)
    if (scopes.has(role)) context = digest(item)
    const editable = editors.has(role)
    const clickable = controls.has(role) || item.cursor === "pointer"
    const text = item.text ?? item.children?.filter((c) => typeof c === "string").join(" ")
    const name = (item.name || (editable ? item.placeholder : text) || "").trim()
    if (
      ref &&
      box &&
      box.width > 0 &&
      box.height > 0 &&
      box.x < clip.right &&
      box.y < clip.bottom &&
      box.x + box.width > clip.left &&
      box.y + box.height > clip.top &&
      (name ||
        clickable ||
        editable ||
        region?.scrollable ||
        role === "listbox" ||
        role === "row" ||
        role === "listitem")
    ) {
      const bounds = [
        Math.floor(Math.max(box.x, clip.left)),
        Math.floor(Math.max(box.y, clip.top)),
        Math.ceil(Math.min(box.x + box.width, clip.right)),
        Math.ceil(Math.min(box.y + box.height, clip.bottom)),
      ]
      const node: Node = {
        ref,
        role,
        name: name.slice(0, 256),
        bounds,
        visible: true,
        sensitive: false,
        editable,
        clickable,
        focused: item.active === true,
        enabled: !item.disabled,
        ...(region?.scrollable ? { scrollable: true } : {}),
        ...(parent ? { parent } : {}),
        ...(checkable.has(role) || item.checked !== undefined
          ? { checked: item.checked ?? false }
          : {}),
        ...(typeof item.selected === "boolean" ? { selected: item.selected } : {}),
      }
      refs.set(ref, { node, key: digest([item, heading, context, bounds, region]) })
      nodes.push(node)
      parent = ref
    }
    if (region) {
      clip = {
        left: region.x ? Math.max(clip.left, region.left) : clip.left,
        top: region.y ? Math.max(clip.top, region.top) : clip.top,
        right: region.x ? Math.min(clip.right, region.right) : clip.right,
        bottom: region.y ? Math.min(clip.bottom, region.bottom) : clip.bottom,
      }
      if (clip.left >= clip.right || clip.top >= clip.bottom) return
    }
    if (!editable) for (const child of item.children ?? []) visit(child, parent, context, clip)
  }
  const screen = { left: 0, top: 0, right: width, bottom: height }
  for (const entry of tree) visit(entry, undefined, "", screen)
  if (nodes.length > 1024) throw new TargetError("OBSERVATION_TOO_LARGE")
  const selects = nodes.filter((n) => n.role === "combobox" || n.role === "listbox")
  const limit = Math.min(256, Math.floor((1024 - nodes.length) / Math.max(1, selects.length)))
  const lists = await Promise.all(
    selects.map(async (n) => [n.ref, await choices(page, n.ref, limit)] as const),
  )
  for (const [ref, list] of lists) {
    const entry = refs.get(ref)
    if (!entry || !list) continue
    entry.choices = list
    entry.node.editable = false
    entry.node.clickable = true
    entry.key = digest([entry.key, list])
  }
  return { width, height, geometry, refs, nodes, document: digest([tree, lists, [...regions]]) }
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>
export type Tab = { page: Page; surfaceId: string; version: number; geometry?: string }
export function project(tab: Tab, data: Snapshot) {
  if (tab.geometry !== undefined && tab.geometry !== data.geometry) tab.version++
  tab.geometry = data.geometry
  const observationId = randomUUID()
  // An e4 from one page (or an old observation) must never address another e4.
  const ids = new Map(data.nodes.map((n, i) => [n.ref, `${observationId.slice(0, 12)}.${i + 1}`]))
  const targets = new Map<string, string>()
  const nodes = data.nodes.map((n) => {
    const ref = ids.get(n.ref) as string
    targets.set(ref, n.ref)
    const list = data.refs.get(n.ref)?.choices
    const options = list?.items.map<BrowserOption>((item, i) => ({
      ref: `${ref}.o${i + 1}`,
      label: item.label.slice(0, 256),
      ...(item.group ? { group: item.group.slice(0, 256) } : {}),
      enabled: n.enabled === true && item.enabled,
      selected: item.selected,
    }))
    return {
      ...n,
      ref,
      ...(options ? { options } : {}),
      ...(list?.truncated ? { optionsTruncated: true } : {}),
      ...(typeof n.parent === "string" ? { parent: ids.get(n.parent) } : {}),
    }
  })
  const observation: BrowserObservation = {
    observationId,
    surfaceId: tab.surfaceId,
    geometryVersion: tab.version,
    width: data.width,
    height: data.height,
    nodes,
  }
  return { tab, targets, data, observation, time: performance.now() }
}
export type View = ReturnType<typeof project>
