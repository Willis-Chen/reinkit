import { createHash, randomUUID } from "node:crypto"
import type { Action, Point } from "@reinkit/protocol"
import { channel, prepareChannel } from "../hdc/channel.js"
import type { HdcLink } from "../hdc/transport.js"
import type { UiNode } from "../ui.js"

export type HarmonyInfo = {
  model: string
  api: number
  version: string
  abi: string
  layout: boolean
  screenshot: boolean
  touch: boolean
  keys: boolean
  directTouch: boolean
  swipeHold?: boolean
  text: boolean
}
const properties =
  "param get const.product.model; param get const.ohos.apiversion; param get const.ohos.fullname; param get const.product.cpu.abilist"
export async function inspect(link: HdcLink): Promise<HarmonyInfo> {
  const out = await channel(
    link.source,
    link.key,
    `shell ${properties}; echo __UITEST__; uitest help; uitest uiInput help; echo __UINPUT__; uinput 2>&1; echo __DONE__`,
  )
  const [header, tools] = out.split("__UITEST__")
  const [help, input] = tools?.split("__UINPUT__") ?? []
  const [model, api, version, abi] =
    header
      ?.trim()
      .split(/\r?\n/)
      .map((v) => v.trim()) ?? []
  if (
    !model ||
    !version ||
    !abi ||
    !api ||
    !/^\d+$/.test(api) ||
    !help ||
    !tools?.endsWith("__DONE__")
  )
    throw new Error("HDC_PROBE_FAILED")
  const touch = input?.split(/^-T\s+--touch/m)[1]?.split(/^-[A-Z] /m)[0] ?? ""
  return {
    model,
    api: Number(api),
    version,
    abi,
    screenshot: /\bscreenCap\b/.test(help),
    layout: /\bdumpLayout\b/.test(help),
    touch: /\bclick\b/.test(help) && /\bswipe\b/.test(help),
    keys: /\bkeyEvent\b/.test(help),
    directTouch: /^-c .*touch screen click/m.test(touch) && /^-m .*smooth time/m.test(touch),
    swipeHold: /^-m .*\[-k keep time\] \[smooth time\]/m.test(touch),
    text: /\btext\s+<text>/.test(help),
  }
}

type Element = { attributes: Record<string, string>; children: Element[] }
function bounds(value: string | undefined): UiNode["bounds"] | undefined {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(value ?? "")
  if (!match) return
  const box = match.slice(1).map(Number) as UiNode["bounds"]
  if (box[2] > box[0] && box[3] > box[1]) return box
  return undefined
}
function role(type: string) {
  if (/textinput|textarea|searchfield|edittext/i.test(type)) return "textbox"
  if (/image/i.test(type)) return "image"
  return type.toLowerCase() || "view"
}

export function parseLayout(json: string) {
  const root = JSON.parse(json) as Element
  const area = bounds(root.attributes.bounds)
  if (!area || area[0] !== 0 || area[1] !== 0 || area[2] > 32768 || area[3] > 32768)
    throw new Error("INVALID_GEOMETRY")
  const nodes: UiNode[] = []
  const observationId = randomUUID()
  const fingerprint = createHash("sha256")
  const identity = createHash("sha256")
  let total = 0
  function visit(node: Element, depth: number, parent?: string, privateParent = false) {
    if (depth > 96 || ++total > 16000) throw new Error("LAYOUT_LIMIT")
    const a = node.attributes
    if (!a || !Array.isArray(node.children)) throw new Error("INVALID_LAYOUT")
    if (a.visible === "false") return
    const box = bounds(a.bounds)
    const kind = role(a.type ?? "")
    const editable = kind === "textbox" || a.editable === "true"
    const protectedField =
      privateParent ||
      a.password === "true" ||
      a.isPassword === "true" ||
      /password|secure/i.test(a.type ?? "")
    const sensitive = protectedField || editable
    let ref = parent
    if (depth && box) {
      const text = sensitive ? "" : (a.text ?? "").slice(0, 256)
      const description = sensitive ? "" : (a.description ?? "").slice(0, 256)
      identity.update(JSON.stringify([a.accessibilityId]))
      fingerprint.update(
        JSON.stringify([
          a.hostWindowId,
          a.bundleName,
          a.accessibilityId,
          a.id,
          a.type,
          a.bounds,
          a.enabled,
          a.focused,
          a.clickable,
          a.selected,
          a.checked,
          text,
          description,
        ]),
      )
      ref = `${observationId}.${nodes.length}`
      nodes.push({
        ref,
        ...(parent ? { parent } : {}),
        name: text || description,
        role: kind,
        package: a.bundleName ?? "",
        className: a.type ?? "",
        id: a.id ?? "",
        text,
        description,
        windowId: Number(a.hostWindowId) || 0,
        depth,
        bounds: box,
        visible: true,
        editable,
        ...(editable && !protectedField ? { acceptsText: true } : {}),
        clickable: a.clickable === "true",
        longClickable: a.longClickable === "true",
        enabled: a.enabled === "true",
        focused: a.focused === "true",
        accessibilityFocused: false,
        selected: a.selected === "true",
        checked: a.checked === "true",
        sensitive,
        scrollable: a.scrollable === "true",
      })
    }
    for (const child of node.children) visit(child, depth + 1, ref, sensitive)
  }
  visit(root, 0)
  const layout = { surfaceId: "main", observationId, width: area[2], height: area[3], nodes }
  if (Buffer.byteLength(JSON.stringify(layout)) > 950000) throw new Error("LAYOUT_LIMIT")
  return { layout, fingerprint: fingerprint.digest("hex"), identity: identity.digest("hex") }
}

// UITest requires a pathname. Keep it device-local, private, and scoped to this shell.
export async function screenCapture(link: HdcLink) {
  const path = `/data/local/tmp/reinkit-${randomUUID()}.png`
  const script = `umask 077; trap 'rm -f ${path}' EXIT; uitest screenCap -p ${path} >/dev/null 2>&1 && base64 ${path}`
  const raw = (await channel(link.source, link.key, `shell ${script}`)).replace(/\s/g, "")
  if (!raw.startsWith("iVBORw0KGgo") || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 !== 0)
    throw new Error("SNAPSHOT_UNAVAILABLE")
  const bytes = Buffer.from(raw, "base64")
  if (bytes.length < 45 || bytes.toString("ascii", bytes.length - 8, bytes.length - 4) !== "IEND")
    throw new Error("SNAPSHOT_UNAVAILABLE")
  return bytes
}

export type View = Awaited<ReturnType<typeof observeLayout>>
export async function observeLayout(link: HdcLink) {
  const path = `/data/local/tmp/reinkit-${randomUUID()}.json`
  const script = `umask 077; trap 'rm -f ${path}' EXIT; uitest dumpLayout -p ${path} >/dev/null 2>&1 && cat ${path}`
  const json = await channel(link.source, link.key, `shell ${script}`)
  if (!json.startsWith("{")) throw new Error("LAYOUT_UNAVAILABLE")
  return parseLayout(json)
}

export function acceptsInputText(text: string) {
  return /^[\p{Letter}\p{Number} .,_@+-]{1,512}$/u.test(text)
}

export function inputFor(
  action: Action,
  view: Pick<View, "layout">,
  allowText: boolean,
  live: boolean,
  info: HarmonyInfo,
) {
  const { width, height, nodes } = view.layout
  const direct = live && info.directTouch
  const xy = ({ x, y }: Point) => {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height)
      throw new Error("INVALID_POINT")
    return `${x} ${y}`
  }
  switch (action.type) {
    case "input.back":
    case "input.home":
    case "input.power":
    case "input.recents": {
      if (!info.keys || action.version !== "1" || Object.keys(action.params).length)
        throw new Error("UNSUPPORTED_ACTION")
      // Gesture navigation may accept KEYCODE_VIRTUAL_MULTITASK without opening Recents.
      // Choose one command before dispatch. Never retry an uncertain input with another method.
      if (action.type === "input.recents" && info.swipeHold) {
        const x = Math.floor(width / 2)
        const y = Math.floor(height * 0.62)
        return `uinput -T -m ${x} ${height - 1} ${x} ${y} -k 400 320`
      }
      // UITest names and fixed key codes only. Never forward caller-supplied key codes.
      const key = {
        "input.back": "Back",
        "input.home": "Home",
        "input.recents": "2210",
        "input.power": "18",
      }[action.type]
      return `uitest uiInput keyEvent ${key}`
    }
    case "tap":
    case "activate": {
      const target = action.target
      if ("x" in target)
        return direct ? `uinput -T -c ${xy(target)} 40` : `uitest uiInput click ${xy(target)}`
      const node = nodes.find((n) => n.ref === target.ref)
      if (
        !node?.enabled ||
        (node.sensitive ? !(node.editable && node.acceptsText) : !node.clickable)
      )
        throw new Error("INVALID_TARGET")
      const [x, y, r, b] = node.bounds
      return `uitest uiInput click ${xy({ x: Math.floor((x + r) / 2), y: Math.floor((y + b) / 2) })}`
    }
    case "swipe": {
      const { start, end, durationMs } = action
      const speed = Math.round((Math.hypot(start.x - end.x, start.y - end.y) * 1000) / durationMs)
      if (durationMs > 5000 || speed < 200 || speed > 40000) throw new Error("UNSUPPORTED_GESTURE")
      if (direct) return `uinput -T -m ${xy(start)} ${xy(end)} ${durationMs}`
      return `uitest uiInput swipe ${xy(start)} ${xy(end)} ${speed}`
    }
    case "typeText": {
      if (
        !allowText ||
        !nodes.some((n) => n.focused && n.editable && n.enabled && n.acceptsText === true)
      )
        throw new Error("TEXT_NOT_ALLOWED")
      if (!acceptsInputText(action.text)) throw new Error("UNSUPPORTED_TEXT")
      return `uitest uiInput text '${action.text}'`
    }
    default:
      throw new Error("UNSUPPORTED_ACTION")
  }
}

export async function dispatchInput(
  link: HdcLink,
  command: string,
  input = prepareChannel(link.source),
) {
  const marker = `RK_${randomUUID()}`
  const output = await input.send(link.key, `shell ${command} && echo ${marker}`)
  // UITest on API 26 prints "No Error" on successful input. The marker still
  // requires exit code zero and a complete reply from this command.
  const complete = output.endsWith(marker)
  for (const line of (complete ? output.slice(0, -marker.length) : output).split(/\r?\n/)) {
    if (/^no error$/i.test(line.trim())) continue
    if (/fail|error|usage|invalid|missing|permission denied|not found|out of range/i.test(line))
      throw new Error("UITEST_INPUT_FAILED")
  }
  if (!complete) throw new Error("INPUT_UNCONFIRMED")
  if (command.startsWith("uinput ") && !/click coordinate:|smoothTimeMs:/i.test(output))
    throw new Error("INPUT_UNCONFIRMED")
}
