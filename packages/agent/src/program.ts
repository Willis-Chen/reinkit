import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import { Worker } from "node:worker_threads"
import {
  type AgentAccess,
  isKeyboardKey,
  RemoteError,
  SnapshotError,
  TargetError,
} from "@reinkit/host"
import {
  check,
  type Input,
  id,
  keys,
  type Observation,
  readQuery,
  record,
  selector,
  ToolError,
} from "./arguments.js"

export const pixels = Symbol("image")
export type Output = Input & { [pixels]?: Buffer }
export type Modes = { cua?: boolean; brief?: boolean }

export function errorCode(e: unknown) {
  return (
    (e instanceof TargetError
      ? e.code
      : e instanceof ToolError || e instanceof SnapshotError
        ? e.message
        : e instanceof RemoteError
          ? e.detail.data?.code
          : undefined) ?? "DEVICE_UNAVAILABLE"
  )
}

export function editorHint(code: string) {
  if (code === "EDITOR_NOT_OBSERVED")
    return "No bound keyboard connection in this image-only observation. If nodes are allowed, wait until {editable:true,focused:true,enabled:true} and check the intended field before typing. Stay visual in image-only mode."
  if (code === "EDITOR_CHANGED")
    return "Check focus and earlier receipts before continuing. Do not replay writes."
  if (code === "NO_FOCUSED_EDITOR")
    return "Check for one visible enabled focused editor in the returned nodes. Verify the field and focus before typing. Do not replay earlier writes."
  return undefined
}

export const maxSteps = 24
export const maxTime = 30000
const textSteps = ["typeText", "replaceText", "keyboard.press"]
const writes = ["tap", "activate", ...textSteps]
const rawActions = [
  "activate",
  "tap",
  "swipe",
  "pointer.click",
  "back",
  "longPress",
  "doubleTap",
  "home",
  "recents",
  "hideKeyboard",
  "drag",
  "scroll",
  "pinch",
  "pressKey",
]

function supportedKeys(actions: unknown, constraints: unknown) {
  if (
    !Array.isArray(actions) ||
    !actions.includes("keyboard.press") ||
    !record(constraints) ||
    !Array.isArray(constraints.keyboardKeys)
  )
    return []
  return constraints.keyboardKeys.filter(isKeyboardKey)
}

export function available(actions: string[], constraints: unknown) {
  const canPress = supportedKeys(actions, constraints).length > 0
  return {
    steps: [
      "observe",
      "wait",
      ...writes.filter((op) => (op === "keyboard.press" ? canPress : actions.includes(op))),
    ],
    jsActions: actions.filter((op) => rawActions.includes(op)),
    maxSteps,
    maxTimeMs: maxTime,
  }
}

function validate(raw: unknown, access: AgentAccess): asserts raw is Input & { op: string } {
  check(record(raw))
  const { op, target, text } = raw
  if (op === "observe" || op === "wait") {
    keys(
      raw,
      op === "observe"
        ? [
            "op",
            "filter",
            "controlDetails",
            "context",
            "compact",
            "include",
            "region",
            "settleMs",
            "scope",
          ]
        : ["op", "until", "gone", "since", "timeoutMs", "scope"],
    )
    if (op === "wait")
      check([raw.until, raw.gone, raw.since].filter((v) => v !== undefined).length === 1)
    const { image } = readQuery(raw, access)
    if (raw.scope !== undefined) {
      check(!image && (op === "observe" || raw.since !== undefined))
      keys(selector(raw.scope, false), ["name", "role", "id"])
    }
    if (raw.settleMs !== undefined)
      check(
        !image &&
          typeof raw.settleMs === "number" &&
          Number.isSafeInteger(raw.settleMs) &&
          raw.settleMs >= 50 &&
          raw.settleMs <= 1000,
      )
    return
  }
  if (op === "describe") return keys(raw, ["op"])
  check(!access.readOnly, "CONTROL_NOT_GRANTED")
  if (op === "act") {
    keys(raw, ["op", "observationId", "action", "space"])
    id(raw.observationId)
    check(
      record(raw.action) &&
        typeof raw.action.type === "string" &&
        rawActions.includes(raw.action.type),
      "UNSUPPORTED_ACTION",
    )
    return
  }
  check(typeof op === "string" && writes.includes(op), "UNSUPPORTED_ACTION")
  if (!textSteps.includes(op) || target !== undefined) selector(target)
  if (op === "keyboard.press") {
    check(access.text, "TEXT_NOT_GRANTED")
    keys(raw, ["op", "target", "version", "params"])
    check(raw.version === "1" && record(raw.params))
    keys(raw.params, ["key"])
    check(isKeyboardKey(raw.params.key), "UNSUPPORTED_KEY")
    return
  }
  const typing = op === "typeText" || op === "replaceText"
  keys(raw, typing ? ["op", "target", "text"] : ["op", "target"])
  if (typing) {
    check(access.text, "TEXT_NOT_GRANTED")
    check(typeof text === "string" && !!text && text.length <= 4096)
  }
}

type Invoke = (name: string, args: Input, run: Program) => Promise<Output>

// Only fixed examples. Never echo selectors, text, source, or rejected arguments.
export const swipeAction = "{type:'swipe',start:{x:x1,y:y1},end:{x:x2,y:y2},durationMs:380}"
export const scrollAction = "{type:'scroll',direction:'forward',target:{ref}}"

export function gestureHint(type: unknown) {
  switch (type) {
    case "swipe":
      return (
        "Swipe action: " +
        swipeAction +
        ". Use integer coordinates on the latest observation and durationMs 1–5000."
      )
    case "drag":
      return "Drag action: {type:'drag',start:{x:x1,y:y1},end:{x:x2,y:y2},durationMs:600}. Use integer coordinates and durationMs 1–4400."
    case "scroll":
      return (
        "Scroll action: " +
        scrollAction +
        ". Use forward or backward and a current scrollable node ref. For coordinates use swipe."
      )
    default:
      return undefined
  }
}

function argumentHint(op: unknown, action: unknown) {
  const selector =
    " Use exact selectors such as {name:'Label',within:{name:'Group'}}. No ref, index, text or coordinates in selectors."
  switch (op) {
    case "tap":
    case "activate":
      return `await device.${op}(selector)${selector}`
    case "wait":
      return (
        "await device.wait({until:{name:'Label'},timeoutMs:3000}) Use exactly one of until, gone or since." +
        selector
      )
    case "observe":
      return (
        "await device.observe({filter:{clickable:true}}) Use settleMs only with nodes, 50-1000." +
        selector
      )
    case "replaceText":
    case "typeText":
      return `await device.${op}(string) or await device.${op}(selector,string)`
    case "keyboard.press":
      return "await device.press(key) or await device.press(selector,key)"
    case "act":
      return (
        gestureHint(action) ??
        "Use device.act({observationId,action}) only for describe.program.jsActions. For selectors use device.activate(selector)."
      )
    default:
      return undefined
  }
}

type Comparison = {
  id: string
  surfaceId: string
  compact: boolean | undefined
  signature: string
  local: { key: string; signature: string } | undefined
}

type LastWrite = { at: number; op: string; repeatTarget: unknown }

// Only pace the first dependent read in this script. Never sleep after the
// final write, between atomic actions or on top of an explicit wait.
function intervalAfter(last: LastWrite, op: string, args: Input) {
  if (op === "wait" || args.settleMs !== undefined) return 0
  if (op === "tap" || op === "activate") {
    const target = args.target
    if (
      op === last.op &&
      record(target) &&
      (target.name || target.id || target.containing || target.sibling) &&
      isDeepStrictEqual(target, last.repeatTarget)
    )
      return 0
  }
  if (textSteps.includes(op)) {
    if (textSteps.includes(last.op)) return 0
    return 50
  }
  return ["swipe", "scroll", "drag", "pinch"].includes(last.op) ? 200 : 100
}

// During a navigation Android can expose an empty frame or just the root.
// An empty filter result, on the other hand, may be exactly what was requested.
function placeholder(nodes: unknown[]) {
  const [root] = nodes
  return (
    !nodes.length ||
    (nodes.length === 1 &&
      record(root) &&
      root.role === "group" &&
      !root.name &&
      !root.clickable &&
      !root.editable &&
      !root.scrollable)
  )
}

export class Program {
  readonly controller = new AbortController()
  private readonly steps: Input[] = []
  private readonly seen = new Set<string>()
  private readonly deadline: number
  private editor: string | undefined
  private expectedEditor: string | undefined
  private lastDispatchedStep = 0
  private cursor?: { observationId: string; imeReady: boolean }
  private ime: string | undefined
  private complete = false
  private image: Buffer | undefined
  private pending: string | undefined
  private worker: Worker | undefined
  private bytes = 0
  private nodeBytes = 0
  private comparison?: Comparison
  private current: Input | undefined
  private attempted: unknown
  private previous?: LastWrite

  constructor(
    private readonly targetId: string,
    readonly surfaceId: string,
    private readonly access: AgentAccess,
    private readonly invoke: Invoke,
    timeout: unknown = 15000,
    private readonly mobile = true,
  ) {
    check(
      typeof timeout === "number" &&
        Number.isSafeInteger(timeout) &&
        timeout > 0 &&
        timeout <= maxTime,
    )
    this.deadline = Date.now() + timeout
  }

  check() {
    if (Date.now() >= this.deadline) this.controller.abort(new ToolError("PROGRAM_TIMEOUT"))
    this.controller.signal.throwIfAborted()
  }

  // Called inside BoundDevice, after control acquisition and before session.act.
  dispatch(actionId: string) {
    this.check()
    this.pending = actionId
  }

  get publicRead() {
    return this.current?.op === "observe" || this.current?.op === "wait"
  }

  // A selector write takes a private sample. Keep the last caller-visible
  // digest for wait.since in this program only. Never retain actionable refs.
  beforeRead(latest: Comparison | undefined, since: unknown) {
    if (this.publicRead) {
      const prior = this.comparison
      delete this.comparison
      return prior && since === prior.id ? prior : latest
    }
    if (latest && !this.comparison) {
      const { id, surfaceId, signature, local, compact } = latest
      this.comparison = { id, surfaceId, signature, local, compact }
    }
    return latest
  }

  sample(view: Observation, complete: boolean, editor: string | undefined) {
    this.check()
    check(!this.seen.has(view.observationId), "STALE_OBSERVATION")
    this.seen.add(view.observationId)
    this.complete = complete
    this.editor = editor
    this.ime = view.imeConnectionId ? `ime:${view.imeConnectionId}` : undefined
  }

  async run(args: Input, states: Map<string, string>) {
    const { targetId, steps, controller } = this
    const timer = setTimeout(
      () => controller.abort(new ToolError("PROGRAM_TIMEOUT")),
      Math.max(0, this.deadline - Date.now()),
    )
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
        once: true,
      })
    })
    try {
      const output = await Promise.race([
        stopped,
        this.script(args.code, states.get(targetId) ?? "{}"),
      ])
      this.check()
      states.set(targetId, output.state)
      return {
        targetId,
        ok: true,
        steps,
        value: output.value,
        pending: [],
        ...(this.image ? { [pixels]: this.image } : {}),
      }
    } catch (e) {
      const code = errorCode(controller.signal.reason ?? e)
      const failedStep = steps.length + 1
      let hint: string | undefined
      if (!this.pending) {
        hint = editorHint(code)
        if (code === "STEP_LIMIT")
          hint =
            "State was not saved. Check receipts and current UI. Do not replay writes. Return before device.remainingSteps runs out to save progress."
        else if (code === "INVALID_ARGUMENT") hint = argumentHint(this.attempted, this.current?.op)
        else if (
          this.attempted === "keyboard.press" &&
          (code === "UNSUPPORTED_ACTION" || code === "UNSUPPORTED_KEY")
        )
          hint =
            "Check program.steps and constraints.keyboardKeys. Inspect any earlier typing and current results. Do not replay text or assume Enter is required."
        else if (code === "NO_IMAGE")
          hint =
            "Image coordinates require the latest observation to include an image. Reobserve and locate the target again."
        else if (code === "NOT_DISPATCHED")
          hint =
            this.current?.op === "tap" || this.current?.op === "activate"
              ? "Check receipts and the current UI. For a non-clickable label inspect {clickable:true,containing:{name:'Label'}}. Confirm the unique row and check overlays. Never replay writes."
              : "Check receipts and the current screen. Do not replay writes."
        else if (code === "STALE_NODE" && this.current?.recheck)
          hint =
            "Rechecked the selector once. No retry. Confirm the intended target and outcome before acting."
        else if (code === "WAIT_TIMEOUT")
          hint =
            "Wait expired the previous observation. Read the current screen before acting. Check earlier receipts and do not replay writes."
        else if (
          this.current?.op === "observe" &&
          (code === "INCOMPLETE_TREE" || code === "VIEW_UNSTABLE")
        )
          hint =
            "Read the current screen without settleMs. Check earlier receipts and the intended change before continuing. Do not replay writes."
      }
      const readFailed = this.publicRead
      if (this.current)
        steps.push({ ...this.current, code, ...(this.pending ? { status: "unknown" } : {}) })
      return {
        targetId,
        ok: false,
        steps,
        failedStep,
        code,
        ...(readFailed ? { readError: code } : {}),
        ...(this.lastDispatchedStep ? { lastDispatchedStep: this.lastDispatchedStep } : {}),
        ...(hint ? { hint } : {}),
        pending: this.pending ? [this.pending] : [],
        ...(this.image ? { [pixels]: this.image } : {}),
      }
    } finally {
      clearTimeout(timer)
      controller.abort(new ToolError("PROGRAM_ENDED"))
      await this.worker?.terminate()
    }
  }

  private async checkKey(key: unknown) {
    const caps = await this.invoke("describe", { targetId: this.targetId }, this)
    this.check()
    const supported = supportedKeys(caps.actions, caps.constraints)
    check(supported.length, "UNSUPPORTED_ACTION")
    check(isKeyboardKey(key) && supported.includes(key), "UNSUPPORTED_KEY")
  }

  private async readAfterWrite(op: string, args: Input, read: () => Promise<Output>) {
    const last = this.previous
    delete this.previous
    if (!last) return read()
    const interval = intervalAfter(last, op, args)
    if (!interval) return read()

    const observing = op === "observe"
    const typing = textSteps.includes(op)
    const scrolling = !typing && (last.op === "swipe" || last.op === "scroll")
    const readBudget = scrolling ? 800 : 300
    const end = last.at + (observing ? readBudget : typing ? 500 : 1500)
    let positions: unknown[] | undefined
    let delay = last.at + interval - performance.now()
    for (;;) {
      if (delay > 0) await sleep(Math.ceil(delay), undefined, { signal: this.controller.signal })
      this.check()
      const view = await read()
      const nodes = view.nodes
      const now = performance.now()
      delay = Math.min(interval, end - now)
      if (delay <= 0 || !Array.isArray(nodes)) return view
      // Android also marks the empty frame between windows as truncated.
      // Retry a gap without ever treating a partial tree as a unique match.
      if (view.truncated && nodes.length) return view
      if (observing) {
        if (view.image || args.filter || args.scope) return view
        if (placeholder(nodes)) {
          positions = undefined
          continue
        }
      } else if (typing) {
        // Only a missing focus can be transient. Preserve the existing checks
        // for identity, explicit selectors and the insert-only IME grant.
        const insert = op === "typeText" && args.target === undefined && view.imeReady === true
        if (this.editor || insert || nodes.some((n) => n.editable && n.focused)) return view
        if (
          args.target &&
          (nodes.length > 1 || (nodes.length === 1 && (!nodes[0].editable || !nodes[0].enabled)))
        )
          return view
        continue
      } else if (!nodes.length) {
        positions = undefined
        continue
      } else if (nodes.length > 1) return view

      // A fling can keep moving even after the new rows become visible.
      // Compare only bounds, never refs or labels. Keep the latest actual
      // sample at the budget boundary rather than requiring a settled tree.
      if (!scrolling || now >= last.at + readBudget) return view
      const bounds = nodes.map((n) => n.bounds)
      if (isDeepStrictEqual(positions, bounds)) return view
      positions = bounds
      delay = Math.min(100, last.at + readBudget - now)
    }
  }

  private async step(raw: unknown) {
    this.check()
    check(this.steps.length < maxSteps, "STEP_LIMIT")
    this.attempted = record(raw) ? raw.op : undefined
    validate(raw, this.access)
    const { op, ...args } = raw
    const row: Input = { op }
    this.current = row
    const call = (name: string, input: Input) =>
      this.invoke(name, { ...input, targetId: this.targetId }, this)
    const read = async (name: string, input: Input) => {
      const result = await call(name, { surfaceId: this.surfaceId, ...input })
      this.check()
      if (result[pixels]) {
        check(!this.image && result[pixels].length <= 2 * 1024 * 1024, "IMAGE_LIMIT")
        this.image = result[pixels]
        if (this.mobile) {
          row.observationId = result.observationId
          row.image = result.image
        }
        delete result[pixels]
      }
      if (result.matched === false || result.actionable === false)
        throw new ToolError(String(result.code ?? "WAIT_TIMEOUT"))
      return result
    }
    const unique = (view: Input) => {
      check(this.complete, "INCOMPLETE_TREE")
      check(Array.isArray(view.nodes) && view.nodes.length, "TARGET_NOT_FOUND")
      check(view.nodes.length === 1, "AMBIGUOUS_TARGET")
      return view.nodes[0]
    }

    // A cursor write may consume the immediately preceding, visible focus once.
    // Selector actions always resolve afresh. No frame survives a write.
    const cursor = this.cursor
    delete this.cursor
    let result: Output
    if (op === "describe") {
      result = await call("describe", {})
      this.check()
    } else if (op === "observe" || op === "wait") {
      check(
        !this.image || !Array.isArray(args.include) || !args.include.includes("image"),
        "IMAGE_LIMIT",
      )
      result = await this.readAfterWrite(op, args, () => read(op, args))
      if (args.until) {
        const node = unique(result)
        if (node.editable && node.focused) check(this.editor, "NO_FOCUSED_EDITOR")
      }
      const exposed =
        this.editor &&
        Array.isArray(result.nodes) &&
        result.nodes.some((n) => n.editable && n.focused)
      if (exposed || result.imeReady === true) {
        this.expectedEditor ??= this.editor ?? this.ime
        this.cursor = {
          observationId: result.observationId as string,
          imeReady: result.imeReady === true,
        }
      }
      row.observationId = result.observationId
    } else {
      const actionId = randomUUID()
      row.actionId = actionId
      let intent: Input
      let repeatTarget: unknown
      if (op === "act") {
        this.expectedEditor = undefined
        intent = args
        row.op = (args.action as Input).type
      } else {
        if (op === "keyboard.press") await this.checkKey((args.params as Input).key)
        const view: Input =
          cursor && args.target === undefined && textSteps.includes(op)
            ? cursor
            : await this.readAfterWrite(op, args, () => read("observe", { filter: args.target }))
        if (textSteps.includes(op)) {
          // An explicit selector still promises a unique match. The cursor
          // variant needs only the active editor, just like standalone act.
          if (args.target !== undefined) {
            const node = unique(view)
            check(node.focused && node.editable && node.enabled, "NO_FOCUSED_EDITOR")
          }
          const insert = op === "typeText" && args.target === undefined && view.imeReady === true
          check(this.editor || insert, "NO_FOCUSED_EDITOR")
          const active = this.editor ?? this.ime
          check(!this.expectedEditor || active === this.expectedEditor, "EDITOR_CHANGED")
          this.expectedEditor = active
          intent = {
            observationId: view.observationId,
            action:
              op === "keyboard.press"
                ? { type: op, version: args.version, params: args.params }
                : { type: op, text: args.text },
          }
        } else {
          const node = unique(view)
          // Acquiring focus can relayout even the very same field.
          if (!node.editable || node.focused) repeatTarget = args.target
          this.expectedEditor = undefined
          intent = {
            observationId: view.observationId,
            action: { type: op, target: { ref: node.ref } },
          }
        }
      }
      row.observationId = intent.observationId
      result = await call("act", { ...intent, actionId })
      this.check()
      check(result.actionId === actionId, "CHECK_RECEIPT")
      Object.assign(row, result)
      if (["dispatched", "matched", "rejected", "cancelled"].includes(String(result.status)))
        this.pending = undefined
      if (
        this.mobile &&
        (op === "tap" || op === "activate") &&
        result.code === "STALE_NODE" &&
        result.status === "rejected" &&
        result.injected !== true
      ) {
        // Only a selector can be resolved again. Rejected does not prove
        // non-injection. Never retry the write or continue the script.
        try {
          const fresh = await read("observe", { filter: args.target })
          const nodes = fresh.nodes
          if (this.complete && Array.isArray(nodes)) {
            const node = nodes.length === 1 ? nodes[0] : undefined
            row.recheck = {
              observationId: fresh.observationId,
              matches: nodes.length,
              ...(node ? { ref: node.ref, enabled: node.enabled, clickable: node.clickable } : {}),
            }
          }
        } catch {
          // A failed follow-up read must not mask the original receipt.
          this.check()
        }
      }
      if (result.code) throw new ToolError(String(result.code))
      check(result.status === "dispatched" || result.status === "matched", "DISPATCH_NOT_CONFIRMED")
      this.lastDispatchedStep = this.steps.length + 1
      if (this.mobile) this.previous = { at: performance.now(), op: row.op as string, repeatTarget }
    }
    // Public node arrays already passed visibility and redaction. Charge only
    // other step data here so a large read can still be queried in the guest.
    if (this.mobile && this.publicRead && Array.isArray(result.nodes)) {
      const { nodes, ...metadata } = result
      this.nodeBytes += Buffer.byteLength(JSON.stringify(nodes))
      this.bytes += Buffer.byteLength(JSON.stringify(metadata))
    } else this.bytes += Buffer.byteLength(JSON.stringify(result))
    check(this.bytes <= 256 * 1024, "OUTPUT_LIMIT")
    this.steps.push(row)
    this.current = undefined
    return result
  }

  private async script(code: unknown, state: string) {
    check(typeof code === "string" && code.length > 0 && code.length <= 16384)
    const worker = new Worker(new URL("./cua-worker.js", import.meta.url), {
      workerData: { code, state, maxSteps, deadline: this.deadline },
      env: {},
      execArgv: [],
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
    })
    this.worker = worker
    return new Promise<{ state: string; value: unknown }>((resolve, reject) => {
      const fail = () => reject(new ToolError("SCRIPT_ERROR"))
      worker.on("error", fail).on("exit", fail)
      worker.on("message", async (message) => {
        try {
          this.check()
          if (message.error) throw new ToolError(message.error)
          if (message.result) {
            const output = JSON.parse(message.result)
            check(record(output.state), "INVALID_STATE")
            // Reject excessive nesting before the value enters the MCP transport.
            const saved = JSON.stringify(output.state)
            check(Buffer.byteLength(saved) <= 65536, "OUTPUT_LIMIT")
            check(
              Buffer.byteLength(JSON.stringify(output)) <= 65536 + this.nodeBytes,
              "OUTPUT_LIMIT",
            )
            resolve({ state: saved, value: output.value })
          } else {
            const result = await this.step(JSON.parse(message.step))
            this.check()
            worker.postMessage({ json: JSON.stringify(result), nodeBytes: this.nodeBytes })
          }
        } catch (e) {
          reject(e)
        }
      })
    })
  }
}
