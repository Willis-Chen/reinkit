import type { AgentAccess, AgentTarget, DeviceSession } from "@reinkit/host"
export type Input = Record<string, unknown>
export type Observation = Awaited<ReturnType<DeviceSession["observe"]>>
export type Size = Pick<Observation, "width" | "height"> & {
  region?: { x: number; y: number; width: number; height: number }
}
export type BrowserProfile = {
  image: boolean
  actions: { type: string; json: Input }[]
  parse(raw: unknown): Parameters<DeviceSession["act"]>[0]["action"] | undefined
}
export type Open = {
  profile?: (text: boolean) => BrowserProfile
} & (() => Promise<DeviceSession>) &
  Partial<
    Pick<
      AgentTarget,
      | "platform"
      | "probe"
      | "acceptsText"
      | "rotation"
      | "windows"
      | "applications"
      | "allowsApp"
      | "hasLinks"
    >
  >
export class ToolError extends Error {}
export function check(ok: unknown, message = "INVALID_ARGUMENT"): asserts ok {
  if (!ok) throw new ToolError(message)
}
export function record(x: unknown): x is Input {
  return !!x && typeof x === "object" && !Array.isArray(x)
}
export function keys(x: Input, allowed: string[]) {
  check(Object.keys(x).every((k) => allowed.includes(k)))
}
export function id(value: unknown): asserts value is string {
  check(typeof value === "string" && value.length > 0 && value.length <= 160)
}
export function selector(value: unknown, scoped = true): Input {
  check(record(value) && Object.keys(value).length > 0)
  keys(value, [
    ...(scoped ? ["within", "sibling", "containing"] : []),
    "role",
    "name",
    "id",
    "windowId",
    "checked",
    "selected",
    "clickable",
    "longClickable",
    "scrollable",
    "editable",
    "focused",
    "enabled",
  ])
  for (const [k, v] of Object.entries(value)) {
    if (k === "sibling" || k === "containing") {
      check(
        Object.keys(value).length > 1 &&
          value.within === undefined &&
          !(value.sibling && value.containing) &&
          record(v),
      )
      keys(v, ["name"])
      check(typeof v.name === "string" && v.name.trim().length > 0 && v.name.length <= 512)
    } else if (k === "within") {
      check(Object.keys(value).length > 1 && record(v))
      keys(v, ["name", "role", "id"])
      selector(v, false)
    } else if (k === "role") id(v)
    else if (k === "windowId") check(Number.isSafeInteger(v))
    else if (k === "id") check(typeof v === "string" && v.length > 0 && v.length <= 512)
    else if (k === "name") check(typeof v === "string" && v.length <= 512)
    else check(typeof v === "boolean")
  }
  return value
}

export function readQuery(args: Input, access: AgentAccess) {
  const { controlDetails, include, compact } = args
  check(compact === undefined || typeof compact === "boolean")
  check(args.context === undefined || typeof args.context === "boolean")
  check(controlDetails === undefined || typeof controlDetails === "boolean")
  check(
    include === undefined ||
      (Array.isArray(include) &&
        include.length > 0 &&
        include.every((v) => v === "image" || v === "nodes") &&
        new Set(include).size === include.length),
  )
  const image = include?.includes("image")
  const tree = !include || include.includes("nodes")
  check(!image || access.image, "IMAGE_NOT_GRANTED")
  check(
    tree ||
      (args.filter === undefined &&
        controlDetails === undefined &&
        args.context === undefined &&
        compact === undefined),
  )
  let region: Size["region"]
  if (args.region !== undefined) {
    check(image && record(args.region))
    keys(args.region, ["x", "y", "width", "height"])
    const { x, y, width, height } = args.region
    check(
      typeof x === "number" &&
        typeof y === "number" &&
        typeof width === "number" &&
        typeof height === "number" &&
        width > 0 &&
        height > 0 &&
        [x, y, width, height].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 100000),
    )
    region = { x, y, width, height }
  }
  const gone = args.gone !== undefined
  const changed = args.since !== undefined
  const until =
    args.until !== undefined ||
    gone ||
    changed ||
    args.keyboardVisible !== undefined ||
    args.rotation !== undefined

  if (changed) id(args.since)
  const filter = gone
    ? selector(args.gone)
    : args.until !== undefined
      ? selector(args.until)
      : args.filter === undefined
        ? undefined
        : selector(args.filter)
  const timeout = until ? timeoutMs(args.timeoutMs) : 0
  return { controlDetails, image, tree, gone, changed, until, filter, timeout, region, compact }
}

export function validateApp(args: Input, open: Open, readOnly: boolean) {
  check(open.applications, "APP_NOT_GRANTED")
  const { op, appId, state, url } = args
  const base = ["targetId", "op"]
  if (op === "list" || op === "current") return keys(args, base)
  check(
    op === "wait" ||
      op === "status" ||
      (!readOnly && (op === "launch" || op === "stop" || op === "restart" || op === "open")),
    "UNSUPPORTED_APP_OPERATION",
  )
  check(typeof appId === "string" && open.allowsApp?.(appId), "APP_NOT_GRANTED")
  base.push("appId")
  if (op === "status") return keys(args, base)
  if (op === "wait") {
    keys(args, [...base, "state", "timeoutMs"])
    check(
      typeof state === "string" &&
        ["foreground", "background", "running", "stopped"].includes(state),
    )
    timeoutMs(args.timeoutMs)
    return
  }
  keys(args, [...base, "actionId", ...(op === "open" ? ["url"] : [])])
  id(args.actionId)
  if (op === "open")
    check(typeof url === "string" && open.allowsApp?.(appId, url), "LINK_NOT_GRANTED")
}

export function verifyTimeout(raw: unknown) {
  if (raw === undefined || raw === false) return
  if (raw === true) return 500
  check(record(raw) && raw.timeoutMs !== undefined)
  keys(raw, ["timeoutMs"])
  return timeoutMs(raw.timeoutMs)
}

export function timeoutMs(raw: unknown) {
  const ms = raw === undefined ? 1000 : raw
  check(typeof ms === "number" && Number.isInteger(ms) && ms >= 0 && ms <= 10000)
  return ms
}
