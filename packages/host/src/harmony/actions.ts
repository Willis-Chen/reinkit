import { createHash } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { type Action, actionSequence, type Receipt, type WireParams } from "@reinkit/protocol"
import { prepareChannel } from "../hdc/channel.js"
import type { HdcLink } from "../hdc/transport.js"
import type { BracketSnapshot } from "../snapshot.js"
import type { UiNode } from "../ui.js"
import { dispatchInput, type HarmonyInfo, inputFor, observeLayout, type View } from "./uitest.js"

type Write = WireParams["act"]
type Bounds = UiNode["bounds"]
type Exclusion = { index: number; excludedBounds: Bounds }
type Observation = { time: number } & (
  | { view: View; exclusion?: Exclusion }
  | { view: Pick<View, "layout">; live: () => boolean }
)
type RecordEntry = { intent: Write; receipt: Receipt; sent: boolean; done: Promise<void> }
function rejected(actionId: string, code: string): Receipt {
  return { actionId, status: "rejected", code }
}

// UITest reports the changing extent of an animated image even
// when its layout slot stays fixed. Never infer a hit target from the image.
function imageResize(a: UiNode, b: UiNode, { width, height, nodes }: View["layout"]) {
  if (
    b.className !== "Image" ||
    b.name ||
    b.id ||
    b.text ||
    b.description ||
    b.sensitive ||
    b.clickable ||
    b.longClickable ||
    b.editable ||
    b.scrollable ||
    b.focused ||
    b.checked ||
    b.selected ||
    nodes.some((n) => n.parent === b.ref)
  )
    return
  const parent = nodes.find((n) => n.ref === b.parent)
  if (!parent || parent.windowId !== b.windowId) return
  // Exclude the whole stable parent, including positions between samples.
  const [left, top, right, bottom] = parent.bounds
  if (
    left < 0 ||
    top < 0 ||
    right > width ||
    bottom > height ||
    (right - left) * (bottom - top) * 100 > width * height
  )
    return
  // An odd number of pixels puts the midpoint on a half-pixel boundary.
  const centered = ([x, y, r, d]: Bounds) =>
    x >= left &&
    y >= top &&
    r <= right &&
    d <= bottom &&
    Math.abs(x + r - left - right) <= 1 &&
    Math.abs(y + d - top - bottom) <= 1
  return centered(a.bounds) && centered(b.bounds) ? parent.bounds : undefined
}

function agreement(before: View, after: View): boolean | Exclusion {
  const a = before.layout,
    b = after.layout
  if (
    a.width !== b.width ||
    a.height !== b.height ||
    a.nodes.length !== b.nodes.length ||
    before.identity !== after.identity
  )
    return false
  const normalize = (nodes: UiNode[]) => {
    const index = new Map(nodes.map((n, i) => [n.ref, i]))
    return nodes.map(({ ref: _ref, parent, bounds: _bounds, ...fields }) => ({
      ...fields,
      parent: parent && index.get(parent),
    }))
  }
  if (!isDeepStrictEqual(normalize(a.nodes), normalize(b.nodes))) return false
  let exclusion: Exclusion | undefined
  for (const [index, node] of b.nodes.entries()) {
    const original = a.nodes[index]
    if (!original) return false
    if (isDeepStrictEqual(original.bounds, node.bounds)) continue
    if (exclusion) return false
    const excludedBounds = imageResize(original, node, b)
    if (!excludedBounds) return false
    exclusion = { index, excludedBounds }
  }
  return exclusion ?? before.fingerprint === after.fingerprint
}

function outside(action: Action, nodes: UiNode[], [left, top, right, bottom]: Bounds) {
  const separate = ([x, y, r, b]: Bounds) => r < left || b < top || x >= right || y >= bottom
  if (action.type === "tap" || action.type === "activate") {
    const target = action.target
    if ("ref" in target) {
      const node = nodes.find((n) => n.ref === target.ref)
      return !!node && separate(node.bounds)
    }
    return separate([target.x, target.y, target.x, target.y])
  }
  if (action.type === "swipe") {
    const { start: a, end: b } = action
    return separate([
      Math.min(a.x, b.x),
      Math.min(a.y, b.y),
      Math.max(a.x, b.x),
      Math.max(a.y, b.y),
    ])
  }
  return false
}

// OS ownership of the socket prevents concurrent writers in separate local MCP / Monitor processes.
// The socket is a lock only. A stale pathname blocks acquisition rather than stealing a live lock.
export async function reserve(key: string, purpose: string) {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 24)
  const name = `reinkit-${purpose}-${hash}`
  const path = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), name)
  const server = createServer((s) => s.destroy())
  server.listen(path)
  try {
    await once(server, "listening")
  } catch {
    throw new Error("CONTROL_BUSY")
  }
  return () =>
    new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
}

export class HarmonyActions {
  private readonly records = new Map<string, RecordEntry>()
  private lastExpired = 0
  private busy: RecordEntry | undefined
  private locking: Promise<() => Promise<void>> | undefined
  private generation = 0
  private pendingInput: ReturnType<typeof prepareChannel> | undefined
  epoch: number | undefined
  observation: Observation | undefined
  readonly bracketSnapshot: BracketSnapshot = (id) => {
    const first = this.observation
    return (nextId) => {
      const last = this.observation
      if (
        !first ||
        "live" in first ||
        first.view.layout.observationId !== id ||
        !last ||
        "live" in last ||
        last === first ||
        last.view.layout.observationId !== nextId
      )
        return false
      const match = agreement(first.view, last.view)
      if (!match) {
        // A changed snapshot must not authorize an SDK write by its post-read ID.
        this.observation = undefined
        return false
      }
      if (match === true) return true
      const node = last.view.layout.nodes[match.index]
      if (!node) return false
      last.exclusion = match
      return { ref: node.ref, excludedBounds: [...match.excludedBounds] }
    }
  }
  constructor(
    private readonly link: HdcLink,
    private readonly info: HarmonyInfo,
    private readonly event: (receipt: Receipt) => void,
  ) {}
  async acquire() {
    if (this.epoch !== undefined) return { controlEpoch: this.epoch }
    if (this.locking) throw new Error("CONTROL_BUSY")
    const pending = reserve(this.link.key, "control")
    this.locking = pending
    try {
      await pending
    } catch (err) {
      if (this.locking === pending) this.locking = undefined
      throw err
    }
    if (this.locking !== pending) throw new Error("CONTROL_LOST")
    this.epoch = ++this.generation
    return { controlEpoch: this.epoch }
  }
  preparePointer() {
    if (this.epoch === undefined) return
    this.pendingInput?.cancel()
    this.pendingInput = prepareChannel(this.link.source)
  }
  async release() {
    this.pendingInput?.cancel()
    this.pendingInput = undefined
    const lock = this.locking
    this.locking = undefined
    this.epoch = undefined
    this.observation = undefined
    if (!lock) return
    await this.busy?.done
    await (await lock)()
  }
  submit(input: Write, allowText: boolean) {
    const { actionId } = input
    const existing = this.records.get(actionId)
    if (existing) {
      const same =
        existing.intent.observationId === input.observationId &&
        isDeepStrictEqual(existing.intent.action, input.action) &&
        isDeepStrictEqual(existing.intent.expect, input.expect)
      return same ? existing.receipt : rejected(actionId, "ACTION_ID_CONFLICT")
    }
    if ((actionSequence(actionId) ?? Infinity) <= this.lastExpired)
      return rejected(actionId, "ACTION_EXPIRED")
    if (this.records.size >= 4096) {
      let removed = false
      for (const [id, entry] of this.records) {
        const n = actionSequence(id)
        if (!n || entry.receipt.status === "unknown" || entry.receipt.status === "accepted")
          continue
        this.lastExpired = Math.max(n, this.lastExpired)
        this.records.delete(id)
        removed = true
        break
      }
      if (!removed) return rejected(actionId, "ACTION_LIMIT")
      if ((actionSequence(actionId) ?? Infinity) <= this.lastExpired)
        return rejected(actionId, "ACTION_EXPIRED")
    }
    const item: RecordEntry = {
      intent: input,
      receipt: { actionId, status: "accepted" },
      sent: false,
      done: Promise.resolve(),
    }
    this.records.set(actionId, item)
    const observation = this.observation
    const deny = (code: string) => {
      item.receipt = rejected(actionId, code)
      return item.receipt
    }
    if (input.controlEpoch !== this.epoch) return deny("CONTROL_LOST")
    if (this.busy) return deny("CONTROL_BUSY")
    if (
      !observation ||
      observation.view.layout.observationId !== input.observationId ||
      performance.now() - observation.time > 5000
    )
      return deny("STALE_OBSERVATION")
    this.observation = undefined
    if (
      "exclusion" in observation &&
      observation.exclusion &&
      !outside(input.action, observation.view.layout.nodes, observation.exclusion.excludedBounds)
    )
      return deny("STALE_OBSERVATION")
    let command: string
    try {
      command = inputFor(
        input.action,
        observation.view,
        allowText,
        "live" in observation,
        this.info,
      )
    } catch {
      return deny("INVALID_TARGET")
    }
    this.busy = item
    item.done = this.run(item, observation, command).finally(() => {
      this.busy = undefined
      this.event(item.receipt)
    })
    return item.receipt
  }
  private async run(item: RecordEntry, observation: Observation, command: string) {
    const { actionId, controlEpoch, expect } = item.intent
    try {
      // Coordinate-only input targets the currently displayed stream. A change
      // in an unrelated UI node (clock, cursor, animation) must not cancel it.
      // Semantic actions still re-read and compare the UI tree before dispatch.
      const { time } = observation
      let stale: boolean
      if ("live" in observation) {
        stale = !observation.live()
      } else {
        const fresh = await observeLayout(this.link)
        const match = agreement(observation.view, fresh)
        // A second resize is safe only inside the already fenced slot.
        stale = match !== true && (!match || !isDeepStrictEqual(match, observation.exclusion))
      }
      if (item.receipt.status === "cancelled") return
      if (this.epoch !== controlEpoch) {
        item.receipt = rejected(actionId, "CONTROL_LOST")
        return
      }
      if (performance.now() - time > 5000 || stale) {
        item.receipt = rejected(actionId, "STALE_OBSERVATION")
        return
      }
      item.sent = true
      const pending = "live" in observation ? this.pendingInput : undefined
      if (pending) this.pendingInput = undefined
      await dispatchInput(this.link, command, pending)
      item.receipt = { actionId, status: "dispatched" }
      if (expect) {
        const after = await observeLayout(this.link)
        if (after.layout.nodes.some((n) => n.focused && n.role === expect.role))
          item.receipt = { actionId, status: "matched" }
      }
    } catch (error) {
      const code =
        error instanceof Error &&
        ["UITEST_INPUT_FAILED", "HDC_UNREACHABLE", "HDC_COMMAND_FAILED"].includes(error.message)
          ? error.message
          : undefined
      if (item.receipt.status === "accepted")
        item.receipt = item.sent
          ? { actionId, status: "unknown", ...(code ? { code } : {}) }
          : rejected(actionId, "OBSERVATION_FAILED")
    }
  }
  async query(actionId: string, timeoutMs: number | "cancel") {
    const item = this.records.get(actionId)
    if (!item) throw new Error("ACTION_UNKNOWN")
    if (timeoutMs === "cancel") {
      if (!item.sent && item.receipt.status === "accepted")
        item.receipt = { actionId, status: "cancelled" }
    } else if (timeoutMs > 0 && item.receipt.status === "accepted") {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          item.done,
          new Promise((resolve) => {
            timer = setTimeout(resolve, Math.min(60000, timeoutMs))
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    return item.receipt
  }
}
