import { randomUUID } from "node:crypto"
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
export type Modes = { sequence?: boolean; cua?: boolean }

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

export const maxSteps = 24
export const maxTime = 30000
const writes = ["tap", "activate", "typeText", "keyboard.press"]
const rawActions = ["activate", "tap", "swipe", "pointer.click"]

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

export function available(actions: string[], modes: Modes, constraints: unknown) {
  const canPress = supportedKeys(actions, constraints).length > 0
  return {
    steps: [
      "observe",
      "wait",
      ...writes.filter((op) => (op === "keyboard.press" ? canPress : actions.includes(op))),
    ],
    ...(modes.cua
      ? {
          jsActions: actions.filter((op) => rawActions.includes(op)),
        }
      : {}),
    maxSteps,
    maxTimeMs: maxTime,
  }
}

function validate(raw: unknown, access: AgentAccess, js: boolean): asserts raw is Input {
  check(record(raw))
  const { op, target, text } = raw
  if (op === "observe" || op === "wait") {
    keys(
      raw,
      op === "observe"
        ? ["op", "filter", "controlDetails", "context", "include", "region", "settleMs", "scope"]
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
  if (js && op === "describe") return keys(raw, ["op"])
  check(!access.readOnly, "CONTROL_NOT_GRANTED")
  if (js && op === "act") {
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
  selector(target)
  if (op === "keyboard.press") {
    check(access.text, "TEXT_NOT_GRANTED")
    keys(raw, ["op", "target", "version", "params"])
    check(raw.version === "1" && record(raw.params))
    keys(raw.params, ["key"])
    check(isKeyboardKey(raw.params.key), "UNSUPPORTED_KEY")
    return
  }
  keys(raw, op === "typeText" ? ["op", "target", "text"] : ["op", "target"])
  if (op === "typeText") {
    check(access.text, "TEXT_NOT_GRANTED")
    check(typeof text === "string" && !!text && text.length <= 4096)
  }
}

type Invoke = (name: string, args: Input, run: Program) => Promise<Output>

// Only fixed examples. Never echo selectors, text, source, or rejected arguments.
function argumentHint(op: unknown, js: boolean) {
  const selector =
    " Use exact selectors such as {name:'Label',within:{name:'Group'}}. No ref, index, text or coordinates in selectors."
  switch (op) {
    case "tap":
    case "activate":
      return (js ? `await device.${op}(selector)` : `{op:'${op}',target:selector}`) + selector
    case "wait":
      return (
        (js
          ? "await device.wait({until:{name:'Label'},timeoutMs:3000})"
          : "{op:'wait',until:{name:'Label'},timeoutMs:3000}") +
        " Use exactly one of until, gone or since." +
        selector
      )
    case "observe":
      return (
        (js
          ? "await device.observe({filter:{clickable:true}})"
          : "{op:'observe',filter:{clickable:true}}") +
        " Use settleMs only with nodes, 50-1000." +
        selector
      )
    case "typeText":
      return js
        ? "await device.typeText({editable:true,focused:true},string)"
        : "{op:'typeText',target:{editable:true,focused:true},text:string}"
    case "keyboard.press":
      return js
        ? "await device.press({editable:true,focused:true},key)"
        : "{op:'keyboard.press',target:{editable:true,focused:true},version:'1',params:{key}}"
    case "act":
      return js
        ? "Use device.act({observationId,action}) only for describe.program.jsActions. For selectors use device.activate(selector)."
        : undefined
    default:
      return undefined
  }
}

type Comparison = {
  id: string
  surfaceId: string
  signature: string
  local: { key: string; signature: string } | undefined
}

export class Program {
  readonly controller = new AbortController()
  private readonly steps: Input[] = []
  private readonly seen = new Set<string>()
  private readonly deadline: number
  private editor: string | undefined
  private expectedEditor: string | undefined
  private complete = false
  private image: Buffer | undefined
  private pending: string | undefined
  private worker: Worker | undefined
  private bytes = 0
  private comparison?: Comparison
  private current: Input | undefined
  private validating: number | undefined
  private attempted: unknown

  constructor(
    private readonly targetId: string,
    readonly surfaceId: string,
    private readonly access: AgentAccess,
    private readonly invoke: Invoke,
    timeout: unknown = 15000,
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

  // A selector write takes a private sample. Keep the last caller-visible
  // digest for wait.since in this program only. Never retain actionable refs.
  beforeRead(latest: Comparison | undefined, since: unknown) {
    if (this.current?.op === "observe" || this.current?.op === "wait") {
      const prior = this.comparison
      delete this.comparison
      return prior && since === prior.id ? prior : latest
    }
    if (latest && !this.comparison) {
      const { id, surfaceId, signature, local } = latest
      this.comparison = { id, surfaceId, signature, local }
    }
    return latest
  }

  sample(view: Observation, complete: boolean, editor: string | undefined) {
    this.check()
    check(!this.seen.has(view.observationId), "STALE_OBSERVATION")
    this.seen.add(view.observationId)
    this.complete = complete
    this.editor = complete ? editor : undefined
  }

  async run(args: Input, states: Map<string, string>) {
    const js = args.code !== undefined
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
        js
          ? this.script(args.code, states.get(targetId) ?? "{}")
          : this.sequence(args.steps, args.observations),
      ])
      this.check()
      if (output) states.set(targetId, output.state)
      return {
        targetId,
        ok: true,
        steps,
        value: output?.value,
        pending: [],
        ...(this.image ? { [pixels]: this.image } : {}),
      }
    } catch (e) {
      const code = errorCode(controller.signal.reason ?? e)
      const failedStep = this.validating ?? steps.length + 1
      let hint: string | undefined
      if (!this.pending) {
        if (code === "INVALID_ARGUMENT") hint = argumentHint(this.attempted, js)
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
            "Check receipts and the current screen. Inspect the target's clickable parent and overlays before deciding how to continue. Do not replay writes."
        else if (
          this.current?.op === "observe" &&
          (code === "INCOMPLETE_TREE" || code === "VIEW_UNSTABLE")
        )
          hint =
            "Read the current screen without settleMs. Check earlier receipts and the intended change before continuing. Do not replay writes."
      }
      if (this.current)
        steps.push({ ...this.current, code, ...(this.pending ? { status: "unknown" } : {}) })
      return {
        targetId,
        ok: false,
        steps,
        failedStep,
        code,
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

  private async checkKey(key: unknown, profile?: Input) {
    const caps = profile ?? (await this.invoke("describe", { targetId: this.targetId }, this))
    this.check()
    const supported = supportedKeys(caps.actions, caps.constraints)
    check(supported.length, "UNSUPPORTED_ACTION")
    check(isKeyboardKey(key) && supported.includes(key), "UNSUPPORTED_KEY")
    return caps
  }

  private async sequence(list: unknown, observations: unknown) {
    check(observations === undefined || observations === "all" || observations === "last")
    check(Array.isArray(list) && list.length > 0 && list.length <= maxSteps)
    for (const [i, step] of list.entries()) {
      this.validating = i + 1
      this.attempted = record(step) ? step.op : undefined
      validate(step, this.access, false)
    }
    // Reject unsupported static keys before any prefix writes. Recheck at the step, too.
    let profile: Input | undefined
    for (const [i, step] of list.entries()) {
      if (step.op !== "keyboard.press") continue
      this.validating = i + 1
      profile = await this.checkKey(step.params.key, profile)
    }
    this.validating = undefined
    let previous: Input | undefined
    for (const step of list) {
      const result = await this.step(step, false)
      if (observations !== "last" || (step.op !== "observe" && step.op !== "wait")) continue
      // Keep the last successful read on failure. Always keep receipts and
      // the observation matching the single allowed screenshot.
      if (previous) delete previous.observation
      previous = result.image ? undefined : this.steps.at(-1)
    }
    return undefined
  }

  private async step(raw: unknown, js: boolean) {
    this.check()
    check(this.steps.length < maxSteps, "STEP_LIMIT")
    this.attempted = record(raw) ? raw.op : undefined
    validate(raw, this.access, js)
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

    let result: Output
    if (op === "describe") {
      result = await call("describe", {})
      this.check()
    } else if (op === "observe" || op === "wait") {
      check(
        !this.image || !Array.isArray(args.include) || !args.include.includes("image"),
        "IMAGE_LIMIT",
      )
      result = await read(op, args)
      if (args.until) {
        const node = unique(result)
        if (node.editable && node.focused) check(this.editor, "NO_FOCUSED_EDITOR")
      }
      // Pin a focused editor that the caller saw, including plain observe().
      // Internal selector reads must not silently replace this anchor.
      if (
        this.editor &&
        Array.isArray(result.nodes) &&
        result.nodes.some((n) => n.editable && n.focused)
      )
        this.expectedEditor ??= this.editor
      row.observationId = result.observationId
    } else {
      const actionId = randomUUID()
      row.actionId = actionId
      let intent: Input
      if (op === "act") {
        this.expectedEditor = undefined
        intent = args
        row.op = (args.action as Input).type
      } else {
        if (op === "keyboard.press") await this.checkKey((args.params as Input).key)
        const view = await read("observe", { filter: args.target })
        const node = unique(view)
        if (op === "typeText" || op === "keyboard.press") {
          check(node.focused && node.editable && node.enabled && this.editor, "NO_FOCUSED_EDITOR")
          check(!this.expectedEditor || this.editor === this.expectedEditor, "EDITOR_CHANGED")
          this.expectedEditor = this.editor
        } else this.expectedEditor = undefined
        intent = {
          observationId: view.observationId,
          action:
            op === "typeText"
              ? { type: op, text: args.text }
              : op === "keyboard.press"
                ? { type: op, version: args.version, params: args.params }
                : { type: op, target: { ref: node.ref } },
        }
      }
      row.observationId = intent.observationId
      result = await call("act", { ...intent, actionId })
      this.check()
      check(result.actionId === actionId, "CHECK_RECEIPT")
      Object.assign(row, result)
      if (["dispatched", "matched", "rejected", "cancelled"].includes(String(result.status)))
        this.pending = undefined
      if (result.code) throw new ToolError(String(result.code))
      check(result.status === "dispatched" || result.status === "matched", "DISPATCH_NOT_CONFIRMED")
    }
    this.bytes += Buffer.byteLength(JSON.stringify(result))
    check(this.bytes <= 256 * 1024, "OUTPUT_LIMIT")
    if (!js && (op === "wait" || op === "observe")) row.observation = result
    this.steps.push(row)
    this.current = undefined
    return result
  }

  private async script(code: unknown, state: string) {
    check(typeof code === "string" && code.length > 0 && code.length <= 16384)
    const worker = new Worker(new URL("./cua-worker.js", import.meta.url), {
      workerData: { code, state, deadline: this.deadline },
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
            check(Buffer.byteLength(JSON.stringify(output)) <= 65536, "OUTPUT_LIMIT")
            resolve({ state: JSON.stringify(output.state), value: output.value })
          } else {
            const result = await this.step(JSON.parse(message.step), true)
            this.check()
            worker.postMessage(JSON.stringify(result))
          }
        } catch (e) {
          reject(e)
        }
      })
    })
  }
}
