import { setTimeout as sleep } from "node:timers/promises"
import {
  type AgentAccess,
  type AppState,
  type AppWrite,
  captureView,
  type DeviceSession,
  parseActionSequence,
  supportedKeyboardKeys,
} from "@reinkit/host"
import { parseAction } from "./actions.js"
import {
  type BrowserProfile,
  check,
  type Input,
  id,
  keys,
  type Observation,
  type Open,
  readQuery,
  record,
  type Size,
  selector,
  ToolError,
  timeoutMs,
  validateApp,
  verifyTimeout,
} from "./arguments.js"
import { editorAnchor, maxSequenceKeys, pressSequence, sequenceKeys } from "./keyboard.js"
import {
  context,
  matchNodes,
  project,
  scopeKey,
  treeSummary,
  windowSummary,
} from "./observation.js"
import {
  available,
  editorHint,
  errorCode,
  gestureHint,
  type Modes,
  type Output,
  Program,
  pixels,
} from "./program.js"
import { navigationKeys, rotations, schema } from "./schema.js"
import { type Search, scrollTo } from "./scroll.js"
import { checkRead, verifyChange } from "./verification.js"

type Receipt = Awaited<ReturnType<DeviceSession["act"]>>
type LocalReceipt = Receipt & { steps?: number; completedKeys?: number }
export type DeviceBindings = ReadonlyMap<string, Open>

function receipt({
  actionId,
  status,
  code,
  injected,
  elapsedMs,
  steps,
  completedKeys,
}: LocalReceipt) {
  return {
    actionId,
    status,
    code,
    injected,
    elapsedMs,
    ...(steps !== undefined ? { steps, matched: status === "matched" } : {}),
    ...(completedKeys !== undefined ? { completedKeys } : {}),
  }
}

type Written = { result: Output; confirmedAt: number; signal: AbortSignal }
type Ledger = { lastSequence: number; submitted: Set<string> }

class BoundDevice {
  private view?: Observation
  private searchBase?: Observation
  private running?: { actionId: string; controller: AbortController }
  private image?: Size
  private editor?: { ref: string; pkg?: string; anchor: string | undefined }
  private baseline?: ReturnType<typeof treeSummary>
  private readonly apps
  private readonly rotation
  private keyboard?: { imeId: number; focusId: number }
  private readonly localReceipts = new Map<string, LocalReceipt>()
  private reading?: AbortController
  private writing = false
  private closed = false
  private readonly prior: Ledger
  private limits?: Awaited<ReturnType<BoundDevice["describe"]>>

  constructor(
    readonly session: DeviceSession,
    private readonly access: AgentAccess,
    private readonly target: Open,
    private readonly ledger: Ledger,
    private readonly browser: BrowserProfile | undefined,
    private readonly deviceTool: boolean,
  ) {
    this.apps = target.applications?.(session)
    this.rotation = target.rotation?.(session)
    this.prior = { lastSequence: ledger.lastSequence, submitted: new Set(ledger.submitted) }
  }

  private async describe() {
    const { capabilities: c, surfaces } = await this.session.describe()
    const touch = c["input.touch"],
      keyboard = c["input.key"],
      text = c["input.text"]
    const ui = c["ui.observe"]
    const writable =
      !this.access.readOnly && (this.browser ? ui?.state === "ready" : touch?.state === "ready")
    const canType = !!this.access.text && text?.state === "ready" && writable
    const editorKeys = canType ? supportedKeyboardKeys(c) : []
    const extra = [
      ...(touch?.actions ?? []),
      ...(keyboard?.state === "ready" ? (keyboard.actions ?? []) : []),
    ]
    const android = this.target.platform === "android"
    const main = surfaces.find((s) => s.surfaceId === "main")
    const deviceOps = ["list", "status", "connect", "disconnect", "reconnect"]
    if (this.rotation && c["device.read"]?.state === "ready") {
      deviceOps.push("getRotation")
      if (
        !this.access.readOnly &&
        this.rotation.set &&
        c["device.manage"]?.state === "ready" &&
        c.control?.state === "ready"
      )
        deviceOps.push("setRotation")
    }
    const actions = !writable
      ? []
      : this.browser
        ? this.browser.actions.map((a) => a.type)
        : [
            ...["activate", "tap", "swipe"].filter(
              (a) =>
                !touch?.actions ||
                touch.actions.includes(a) ||
                (a === "activate" && touch.actions.includes("tap")),
            ),
            ...(extra.includes("input.doubleTap") ||
            (this.target.platform === "android" && extra.includes("input.tap"))
              ? ["doubleTap"]
              : []),
            ...["longPress", "drag", "home", "back", "recents"].filter((a) =>
              extra.includes(`input.${a}`),
            ),
            ...(android && extra.includes("input.key") ? ["pressKey"] : []),
            ...(android && extra.includes("input.gesture") ? ["pinch"] : []),
            ...(android && this.target.windows && extra.includes("input.hideKeyboard")
              ? ["hideKeyboard"]
              : []),
            ...((android || this.target.platform === "ios") && extra.includes("swipe")
              ? ["scroll"]
              : []),
            ...((
              android
                ? extra.includes("ui.scroll")
                : this.target.platform === "ios" && extra.includes("swipe")
            )
              ? ["scrollTo"]
              : []),
            ...(canType
              ? [
                  "typeText",
                  ...(editorKeys.length ? ["keyboard.press"] : []),
                  ...(text.actions?.includes("ui.setText") ? ["clearText", "replaceText"] : []),
                  ...(text.actions?.includes("ime.action") && c["input.ime"]?.state === "ready"
                    ? ["submit"]
                    : []),
                  ...["clearText", "replaceText", "submit"].filter((a) =>
                    text.actions?.includes(`input.${a}`),
                  ),
                ]
              : []),
          ]
    if (editorKeys.length && actions.includes("keyboard.press")) actions.push("keyboard.sequence")
    const limit = text?.constraints?.maxLength
    const snapshot = c["display.snapshot"]
    const canImage = this.browser ? this.browser.image : this.access.image
    const imageState = canImage ? (snapshot?.state ?? "unsupported") : "notGranted"
    const available = surfaces.map((s) =>
      s.rotation === undefined ? s : { ...s, rotation: s.rotation * 90 },
    )
    return {
      platform: this.browser ? "web" : this.target.platform,
      deviceOps: this.deviceTool ? deviceOps : [],
      surfaces: available,
      waitFor: [
        "until",
        "gone",
        "since",
        ...(!this.access.readOnly ? ["actionId"] : []),
        ...(this.target.windows || this.target.platform === "ios" ? ["keyboardVisible"] : []),
        ...(android && main?.rotation !== undefined ? ["rotation"] : []),
      ],
      surface: available.find((s) => s.surfaceId === "main"),
      touch: touch?.state,
      ui: ui?.state,
      ...(ui?.reason ? { reason: ui.reason } : {}),
      text: canType && actions.includes("typeText"),
      ...(canImage ? { imageReason: snapshot?.reason } : {}),
      imageState,
      image: this.browser ? imageState === "ready" : imageState,
      actions,
      ...(this.apps
        ? {
            appOps:
              c["app.manage"]?.state === "ready"
                ? this.apps.ops.filter(
                    (op) =>
                      !this.access.readOnly || ["list", "current", "status", "wait"].includes(op),
                  )
                : [],
          }
        : {}),
      constraints: {
        ...(android && ui?.constraints?.nativeCompact === true ? { nativeCompact: true } : {}),
        coordinates: this.browser
          ? "cssPixels"
          : (touch?.constraints?.coordinates ??
            c["ui.observe"]?.constraints?.coordinates ??
            "pixels"),
        maxAgeMs: touch?.constraints?.maxAgeMs ?? c.control?.constraints?.maxAgeMs,
        ...(this.access.image && !this.browser ? { region: "screen" } : {}),
        ...(editorKeys.length && actions.includes("keyboard.press")
          ? { keyboardKeys: editorKeys }
          : {}),
        ...(actions.includes("scrollTo") ? { maxScrolls: 5 } : {}),
        ...(actions.includes("keyboard.sequence") ? { maxSequenceKeys } : {}),
        ...(actions.includes("pressKey") ? { keys: Object.keys(navigationKeys) } : {}),
        ...(actions.includes("scroll")
          ? {
              scrollTarget: android
                ? extra.includes("ui.scroll")
                  ? "semantic"
                  : "viewport"
                : "gesture",
            }
          : {}),
        ...(deviceOps.includes("setRotation") ? { setRotation: [...rotations, "auto"] } : {}),
        ...(actions.includes("drag") ? { maxDragMs: 4400, holdMs: 600 } : {}),
        minSpeed: touch?.constraints?.minSpeed,
        maxSpeed: touch?.constraints?.maxSpeed,
        ...(canType
          ? {
              maxLength: typeof limit === "number" ? Math.min(4096, limit) : 4096,
              characterSet: text?.constraints?.characterSet,
              maxEraseLength: text?.constraints?.maxEraseLength,
              ...(this.target.platform === "android"
                ? {
                    ...(text?.constraints?.imeObservation === true ? { imeObservation: true } : {}),
                    submitRequires: "focused ReinKit IME editor",
                    ime: c["input.ime"]?.state ?? "unsupported",
                  }
                : {}),
            }
          : {}),
      },
    }
  }

  private tree(view: Observation) {
    const { nodes } = view
    const visible =
      this.target.platform === "harmony" ? nodes : nodes?.filter((n) => n.sensitive === false)
    const complete =
      (this.browser ? !!nodes : !!nodes?.length) &&
      view.truncated !== true &&
      (this.target.platform !== "android" || view.truncated === false)
    return { visible, complete }
  }

  private beginRead() {
    this.reading?.abort()
    const reader = new AbortController()
    this.reading = reader
    return reader.signal
  }

  private async observe(
    args: Input,
    sample?: { view: Observation; signal: AbortSignal },
    run?: Program,
  ): Promise<Output> {
    const {
      controlDetails,
      image,
      tree,
      gone,
      changed,
      until,
      filter,
      timeout,
      region,
      compact: requested,
    } = readQuery(args, this.browser ?? this.access)
    const surface = typeof args.surfaceId === "string" ? args.surfaceId : "main"
    const scope = run && record(args.scope) ? args.scope : undefined
    const baseline = run ? run.beforeRead(this.baseline, args.since) : this.baseline
    if (changed) {
      check(baseline?.id === args.since && baseline?.surfaceId === surface, "STALE_OBSERVATION")
      check(baseline?.local?.key === (scope ? scopeKey(scope) : undefined), "STALE_OBSERVATION")
    }
    const before = scope ? baseline?.local?.signature : baseline?.signature
    const compact = changed ? baseline?.compact : requested
    if (compact !== undefined) check(this.target.platform === "android", "UNSUPPORTED_TREE_MODE")
    const local = sample?.signal ?? this.beginRead()
    const signal = run ? AbortSignal.any([local, run.controller.signal]) : local
    checkRead(this.session, signal)
    delete this.view
    delete this.image
    delete this.editor
    delete this.searchBase
    delete this.keyboard
    delete this.baseline
    const androidText =
      this.target.platform === "android" &&
      !!this.access.text &&
      !this.access.readOnly &&
      surface === "main"
    if (image || compact !== undefined || (androidText && !this.limits)) {
      const profile = this.limits ?? (await this.describe())
      check(!this.closed && !signal.aborted, "STALE_OBSERVATION")
      this.limits = profile
      if (image) check(profile.imageState === "ready", "SNAPSHOT_UNAVAILABLE")
      if (compact !== undefined) check(profile.constraints.nativeCompact, "UNSUPPORTED_TREE_MODE")
    }
    const bindIme = androidText && this.limits?.constraints.imeObservation === true
    const settle = run && typeof args.settleMs === "number" ? args.settleMs : 0
    const end = performance.now() + (settle ? Math.max(1500, 2 * settle) : timeout)
    let quiet: { signature: string; start: number } | undefined
    let gaps = 0
    for (;;) {
      run?.check()
      const shot =
        image && !this.browser
          ? await captureView(this.session, signal, region, bindIme, compact, 1440)
          : undefined
      const view =
        sample?.view ??
        shot?.view ??
        (await this.session.observe({
          surfaceId: surface,
          ...(compact !== undefined ? { compact } : {}),
          ...(bindIme ? { include: ["nodes" as const, "ime" as const] } : {}),
          ...(this.browser
            ? {
                include: [
                  ...(tree ? ["nodes" as const] : []),
                  ...(image ? ["image" as const] : []),
                ],
              }
            : {}),
        }))
      check(!this.closed && !signal.aborted, "STALE_OBSERVATION")
      const { surfaceId, observationId, width, height, geometryVersion, nodes } = view
      check(surfaceId === surface, "INVALID_SURFACE")
      if (compact !== undefined) check(view.compact === compact, "UNSUPPORTED_TREE_MODE")
      const { visible, complete } = this.tree(view)
      // Web nodes are already sanitized by Host. Keep select options and per-view option refs.
      const safe = !tree
        ? []
        : this.browser
          ? matchNodes(visible ?? [], filter, false, visible, gone)
          : project(visible, controlDetails === true, filter, gone)
      const wantsContext = !!args.context || args.keyboardVisible !== undefined
      let meta = wantsContext ? await this.target.windows?.(this.session) : undefined
      checkRead(this.session, signal)
      const keyboardVisible =
        meta?.complete && meta.windows.length
          ? meta.windows.some((w) => w.ime)
          : this.target.platform === "ios" && nodes?.length && view.truncated !== true
            ? nodes.some((n) => n.role === "Keyboard" && n.visible === true)
            : undefined
      const rotation = view.rotation === undefined ? undefined : view.rotation * 90
      const digest =
        complete && tree && shot?.image.alignment !== "partial"
          ? treeSummary({ ...view, nodes: visible }, this.access.text, scope)
          : undefined
      const compared = scope ? digest?.local?.signature : digest?.signature
      if (scope && !until && !settle) check(compared, "INCOMPLETE_TREE")
      if (settle) {
        // Only sample the public tree. The write is never retried and no
        // intermediate ref, image, editor value or digest leaves this loop.
        const now = performance.now()
        if (!compared) {
          // A transition may briefly have no tree. Never bridge a gap when
          // measuring stability. Limit extra reads even on a truncated page.
          quiet = undefined
          check(++gaps <= 3 && now + settle < end, "INCOMPLETE_TREE")
        } else if (!quiet || compared !== quiet.signature) {
          quiet = { signature: compared, start: now }
        }
        const remaining = quiet ? settle - (now - quiet.start) : 100
        if (remaining > 0) {
          check(now < end, "VIEW_UNSTABLE")
          await sleep(Math.min(100, remaining, end - now))
          check(!signal.aborted, "STALE_OBSERVATION")
          continue
        }
      }
      if (
        until &&
        (args.keyboardVisible !== undefined
          ? keyboardVisible !== args.keyboardVisible
          : args.rotation !== undefined
            ? rotation !== args.rotation
            : gone
              ? !complete || safe.length !== 0
              : changed
                ? !compared || compared === before
                : safe.length === 0)
      ) {
        const remaining = end - performance.now()
        if (remaining <= 0) return { matched: false, code: "WAIT_TIMEOUT" }
        await sleep(Math.min(200, remaining))
        check(!signal.aborted, "STALE_OBSERVATION")
        continue
      }
      const editorKey =
        tree && this.access.text && (digest || (androidText && view.truncated === true))
          ? editorAnchor(
              view,
              this.target.platform === "harmony",
              this.session.editorIdentity?.bind(this.session),
            )
          : undefined
      run?.sample(view, !!digest, editorKey)
      const base = { surfaceId, observationId, width, height, geometryVersion }
      const out: Output = {
        ...base,
        ...(view.compact !== undefined ? { compact: view.compact } : {}),
        ...(rotation !== undefined ? { rotation } : {}),
        ...(tree ? { nodes: safe } : {}),
        ...(view.truncated ? { truncated: true } : {}),
        ...(wantsContext
          ? {
              context: {
                ...context({ ...view, nodes: visible }, this.target.allowsApp),
                ...(meta ? { windows: meta.windows, windowsComplete: meta.complete } : {}),
                ...(keyboardVisible !== undefined ? { keyboardVisible } : {}),
              },
            }
          : {}),
        ...(until ? { matched: true } : {}),
      }
      if (this.browser && image) {
        check(view.image?.mimeType === "image/png", "IMAGE_UNAVAILABLE")
        out[pixels] = Buffer.from(await this.session.readBlob(view.image.blobId))
        check(!this.closed && !signal.aborted, "STALE_OBSERVATION")
        out.image = { width, height, mimeType: "image/png", source: "display.snapshot" }
      }
      if (shot) {
        out.image = shot.image
        out[pixels] = shot.data
        if (!shot.stable) {
          delete out.nodes
          delete out.context
          return { ...out, actionable: false, code: "UI_CHANGED" }
        }
        this.image = {
          width: shot.image.width,
          height: shot.image.height,
          ...(shot.image.region ? { region: shot.image.region } : {}),
        }
      }
      // Optional second sample only for a published Android tree. Skip private
      // selector reads, intermediate wait/settle samples and image-only views.
      if (
        tree &&
        surface === "main" &&
        !wantsContext &&
        args.context !== false &&
        (!run || run.publicRead) &&
        this.target.platform === "android" &&
        this.target.windows
      ) {
        try {
          meta = await this.target.windows(this.session)
        } catch {
          // A failed optional sample means unknown, never "keyboard hidden".
          meta = undefined
        }
        checkRead(this.session, signal)
        if (meta?.complete && meta.windows.length) out.windowSummary = windowSummary(meta.windows)
      }
      const ime = meta?.windows.filter((w) => w.ime)
      const focus = meta?.windows.filter((w) => w.focused)
      if (
        meta?.complete &&
        ime?.length === 1 &&
        focus?.length === 1 &&
        ime[0] &&
        focus[0] &&
        visible?.some((n) => n.visible === true && n.windowId === focus[0]?.windowId)
      )
        this.keyboard = { imeId: ime[0].windowId, focusId: focus[0].windowId }
      const editors = nodes?.filter(
        (n) =>
          n.visible === true &&
          n.focused === true &&
          n.editable === true &&
          n.enabled === true &&
          (n.sensitive === false || (this.target.platform === "harmony" && n.acceptsText === true)),
      )
      const editor = editors?.length === 1 ? editors[0] : undefined
      if (tree && editor && safe.some((n) => n.ref === editor.ref))
        this.editor = {
          ref: editor.ref,
          anchor: editorKey,
          ...(typeof editor.package === "string" ? { pkg: editor.package } : {}),
        }
      if (digest) this.baseline = digest
      if (
        digest &&
        safe.some((node) => node.scrollable === true) &&
        (this.target.platform === "android" || this.target.platform === "ios")
      ) {
        this.searchBase = { ...view, nodes: visible }
      }
      // A verified connection authorizes insertion only. A selector that hides the
      // field must never turn an unrelated filtered read into a typing target.
      const focused = nodes?.filter((n) => n.focused === true && n.editable === true)
      const imeReady =
        bindIme &&
        view.imeConnectionId &&
        focused &&
        (focused.length === 0 || (focused.length === 1 && editor)) &&
        (!filter || this.editor)
      if (imeReady) out.imeReady = true
      this.view = {
        ...base,
        ...(tree ? { nodes: safe } : {}),
        ...(imeReady ? { imeConnectionId: view.imeConnectionId } : {}),
      }
      return out
    }
  }
  async invoke(name: string, args: Input, run?: Program): Promise<Output> {
    run?.check()
    const { session } = this
    check(!this.closed, "SESSION_CLOSED")
    check(this.session.connected !== false, "SESSION_LOST")
    if (name === "device" && (args.op === "getRotation" || args.op === "setRotation")) {
      const api = this.rotation
      check(api, "ROTATION_NOT_GRANTED")
      const profile = await this.describe()
      check(!this.closed, "SESSION_CLOSED")
      check(profile.deviceOps.includes(args.op), "UNSUPPORTED_DEVICE_OPERATION")
      if (args.op === "getRotation") return api.read()
      const { actionId, rotation } = args
      id(actionId)
      check(
        api.set &&
          (rotation === "auto" || (typeof rotation === "number" && rotations.includes(rotation))),
      )
      const set = api.set
      check(this.localReceipts.size < 4096, "SESSION_ACTION_LIMIT")
      let display: Awaited<ReturnType<typeof set>> | undefined
      const { result } = await this.write(
        actionId,
        async () => {
          this.localReceipts.set(actionId, { actionId, status: "accepted" })
          display = await set(rotation)
          const done: Receipt = { actionId, status: "dispatched" }
          this.localReceipts.set(actionId, done)
          return done
        },
        "CHECK_ROTATION",
      )
      return { ...result, ...(display ? { display } : {}) }
    }
    if (name === "describe" || name === "device") {
      this.limits = await this.describe()
      check(!this.closed, "SESSION_CLOSED")
      return this.limits
    }
    if (name === "observe" || (name === "wait" && args.actionId === undefined)) {
      check(!this.writing, "CONTROL_BUSY")
      return this.observe(args, undefined, run)
    }
    if (name === "app") {
      const apps = this.apps
      check(apps, "APP_NOT_GRANTED")
      const { op, appId, url, state } = args
      this.limits ??= await this.describe()
      check(!this.closed, "SESSION_CLOSED")
      check(typeof op === "string" && this.limits.appOps?.includes(op), "UNSUPPORTED_APP_OPERATION")
      if (op === "list") return apps.list()
      if (op === "current") return apps.current()
      check(typeof appId === "string")
      if (op === "status") return apps.status(appId)
      if (op === "wait") return apps.wait(appId, state as AppState, timeoutMs(args.timeoutMs))
      check(this.localReceipts.size < 4096, "SESSION_ACTION_LIMIT")
      id(args.actionId)
      const actionId = args.actionId
      const { result } = await this.write(actionId, async () => {
        this.localReceipts.set(actionId, { actionId, status: "accepted" })
        const result = await apps.write(op as AppWrite, appId, actionId, url as string | undefined)
        this.localReceipts.set(actionId, result)
        return result
      })
      return result
    }
    const { actionId } = args
    id(actionId)
    const sequence = parseActionSequence(actionId)
    const submitted = this.submitted(actionId)
    if (name !== "act") {
      check(
        submitted &&
          !this.prior.submitted.has(actionId) &&
          (sequence === undefined || sequence > this.prior.lastSequence),
        "ACTION_UNKNOWN",
      )
      const local = this.localReceipts.get(actionId)
      if (local) {
        if (name === "cancel") {
          check(this.running?.actionId === actionId, "NOT_CANCELLABLE")
          this.running.controller.abort()
        }
        timeoutMs(args.timeoutMs)
        return receipt(local)
      }
      if (name === "cancel") return receipt(await session.cancel({ actionId }))
      return receipt(await session.wait({ actionId, timeoutMs: timeoutMs(args.timeoutMs) }))
    }
    check(!this.writing, "CONTROL_BUSY")
    check(!submitted, "ACTION_ALREADY_SUBMITTED")
    check(args.readBack === undefined || typeof args.readBack === "boolean")
    const timeout = verifyTimeout(args.verify)
    const { observationId } = args
    id(observationId)
    check(this.view && this.view.observationId === observationId, "STALE_OBSERVATION")
    if (run) check(this.view.surfaceId === run.surfaceId, "STALE_OBSERVATION")
    const before = this.baseline
    if (record(args.action) && args.action.type === "keyboard.sequence") {
      check(args.space === undefined || args.space === "screen")
      const view = this.view
      const profile = this.limits ?? (await this.describe())
      check(!this.closed && this.view === view && !this.writing, "STALE_OBSERVATION")
      check(profile.actions.includes("keyboard.sequence"), "UNSUPPORTED_ACTION")
      const list = sequenceKeys(args.action, profile.constraints.keyboardKeys ?? [])
      check(view.nodes, "EDITOR_NOT_OBSERVED")
      check(before, "INCOMPLETE_TREE")
      const anchor = this.editor?.anchor
      check(anchor, "NO_FOCUSED_EDITOR")
      const result = await this.runLocal(actionId, "CHECK_RECEIPT", (signal) =>
        pressSequence(
          session,
          actionId,
          list,
          view,
          anchor,
          (next) => this.tree(next).complete,
          signal,
        ),
      )
      return this.readBack(result, args, view.surfaceId, before, timeout)
    }
    if (this.browser) {
      const action = this.browser.parse(args.action)
      check(action, "UNSUPPORTED_ACTION")
      const surfaceId = this.view.surfaceId
      const result = await this.write(
        actionId,
        () => session.act({ actionId, observationId, action }),
        "CHECK_RECEIPT",
        run,
      )
      return this.readBack(result, args, surfaceId, before, timeout)
    }
    check(args.space === undefined || args.space === "image" || args.space === "screen")
    if (args.space === "image") check(this.image, "NO_IMAGE")
    const view = this.view
    let search: Search | undefined
    if (record(args.action) && args.action.type === "scrollTo") {
      const { target, direction, until, maxScrolls = 3 } = args.action
      keys(args.action, ["type", "direction", "target", "until", "maxScrolls"])
      check(
        record(target) &&
          typeof target.ref === "string" &&
          (direction === "forward" || direction === "backward"),
      )
      keys(target, ["ref"])
      check(
        typeof maxScrolls === "number" &&
          Number.isSafeInteger(maxScrolls) &&
          maxScrolls >= 1 &&
          maxScrolls <= 5,
      )
      search = { target: { ref: target.ref }, direction, until: selector(until, false), maxScrolls }
    }
    const action = parseAction(
      search ? { type: "scroll", target: search.target, direction: search.direction } : args.action,
      view,
      !!this.access.text,
      this.editor,
      this.target.platform,
      args.space === "image" ? this.image : undefined,
      this.keyboard,
    )
    // Editor availability changes after focus and IME switches, independently of the UI tree.
    if (action.type === "ime.action" || !this.limits) this.limits = await this.describe()
    const profile = this.limits
    check(!this.closed && view === this.view && !this.writing, "STALE_OBSERVATION")
    if (action.type === "ime.action") check(profile.constraints.ime === "ready", "IME_NOT_READY")
    const raw = args.action
    check(
      record(raw) && typeof raw.type === "string" && profile.actions.includes(raw.type),
      "UNSUPPORTED_ACTION",
    )
    if (action.type === "keyboard.press") {
      check(
        profile.constraints.keyboardKeys?.some((key) => key === action.params.key),
        "UNSUPPORTED_KEY",
      )
    }
    if (action.type === "ui.scroll")
      check(profile.constraints.scrollTarget === "semantic", "UNSUPPORTED_ACTION")
    const { maxLength, minSpeed, maxSpeed } = profile.constraints
    if (typeof raw.text === "string") {
      const length = this.target.acceptsText ? [...raw.text].length : raw.text.length
      check(maxLength === undefined || length <= maxLength, "TEXT_TOO_LONG")
      check(this.target.acceptsText?.(raw.text) !== false, "UNSUPPORTED_TEXT")
    }
    if (action.type === "swipe") {
      const speed = Math.round(
        (Math.hypot(action.start.x - action.end.x, action.start.y - action.end.y) * 1000) /
          action.durationMs,
      )
      check(
        (typeof minSpeed !== "number" || speed >= minSpeed) &&
          (typeof maxSpeed !== "number" || speed <= maxSpeed),
        "UNSUPPORTED_GESTURE",
      )
    }
    const result = search
      ? await this.seek(actionId, search)
      : await this.write(
          actionId,
          () => session.act({ actionId, observationId, action }),
          "CHECK_RECEIPT",
          run,
        )
    return this.readBack(result, args, view.surfaceId, before, timeout)
  }

  private async readBack(
    { result, confirmedAt, signal }: Written,
    args: Input,
    surfaceId: string,
    before: ReturnType<typeof treeSummary> | undefined,
    timeout: number | undefined,
  ) {
    if (timeout === undefined && !args.readBack) return result
    const unavailable = (code: string) =>
      timeout !== undefined
        ? { ...result, verification: { changedFromBefore: null, code } }
        : result
    if (result.status !== "dispatched" && result.status !== "matched")
      return unavailable("DISPATCH_NOT_CONFIRMED")
    let view: Observation | undefined
    try {
      checkRead(this.session, signal)
      if (timeout !== undefined) {
        if (!before || before.id !== args.observationId || before.surfaceId !== surfaceId)
          result = unavailable("NO_BASELINE")
        else {
          // Keep all samples private until the final readBack. Verification alone
          // neither grants actionable refs nor replaces the caller's wait.since.
          const final = await verifyChange(
            this.session,
            signal,
            before,
            confirmedAt,
            timeout,
            (v) => {
              const { complete, visible } = this.tree(v)
              if (complete) return treeSummary({ ...v, nodes: visible }, this.access.text)
              return undefined
            },
            this.limits?.constraints.imeObservation === true && surfaceId === "main",
          )
          checkRead(this.session, signal)
          view = final.view
          result = { ...result, verification: final.verification }
        }
      }
      if (args.readBack) {
        const observation = await this.observe(
          { context: true, surfaceId },
          view ? { view, signal } : undefined,
        )
        result = { ...result, observation }
      }
      return result
    } catch {
      if (args.readBack) result = { ...result, readBackError: "OBSERVATION_UNAVAILABLE" }
      return unavailable("OBSERVATION_UNAVAILABLE")
    }
  }

  private async seek(actionId: string, request: Search) {
    const view = this.searchBase
    const platform = this.target.platform
    check(view && (platform === "android" || platform === "ios"), "INCOMPLETE_TREE")
    return this.runLocal(actionId, "CHECK_SCROLL_STATE", (signal) =>
      scrollTo(
        this.session,
        actionId,
        request,
        { view, platform },
        (current, ref) =>
          parseAction(
            { type: "scroll", direction: request.direction, target: { ref } },
            current,
            false,
            undefined,
            platform,
          ),
        signal,
      ),
    )
  }

  private async runLocal(
    actionId: string,
    uncertainCode: string,
    run: (signal: AbortSignal) => Promise<LocalReceipt>,
  ) {
    check(this.localReceipts.size < 4096, "SESSION_ACTION_LIMIT")
    const controller = new AbortController()
    return this.write(
      actionId,
      async () => {
        this.running = { actionId, controller }
        this.localReceipts.set(actionId, { actionId, status: "accepted" })
        try {
          const done = await run(controller.signal)
          this.localReceipts.set(actionId, done)
          return done
        } finally {
          delete this.running
        }
      },
      uncertainCode,
    )
  }

  private submitted(actionId: string) {
    const sequence = parseActionSequence(actionId)
    return (
      this.ledger.submitted.has(actionId) ||
      (sequence !== undefined && sequence <= this.ledger.lastSequence)
    )
  }

  private async write(
    actionId: string,
    dispatch: () => Promise<Receipt>,
    uncertainCode = "CHECK_APP_STATE",
    run?: Program,
  ) {
    run?.check()
    check(!this.writing, "CONTROL_BUSY")
    check(!this.submitted(actionId), "ACTION_ALREADY_SUBMITTED")
    const sequence = parseActionSequence(actionId)
    const { session } = this
    // A contiguous prefix needs one counter. Keep arbitrary IDs (including
    // gaps) exact so that wait and cancel cannot address an unsubmitted action.
    if (sequence !== this.ledger.lastSequence + 1)
      check(this.ledger.submitted.size < 4096, "SESSION_ACTION_LIMIT")
    this.writing = true
    const signal = this.beginRead()
    const finish = (result: Receipt): Written => ({
      result: receipt(result),
      confirmedAt: performance.now(),
      signal,
    })
    delete this.view
    delete this.searchBase
    let attempted = false
    try {
      const acquired = await session.acquireControl()
      try {
        check(!this.closed, "SESSION_CLOSED")
        if (run) {
          check(session.connected !== false, "SESSION_LOST")
          run.dispatch(actionId)
        }
        if (sequence === this.ledger.lastSequence + 1) {
          this.ledger.lastSequence = sequence
          while (
            this.ledger.lastSequence < Number.MAX_SAFE_INTEGER &&
            this.ledger.submitted.delete(`rk.seq.${this.ledger.lastSequence + 1}`)
          )
            this.ledger.lastSequence++
        } else this.ledger.submitted.add(actionId)
        attempted = true
        const initial = await dispatch()
        if (run) check(initial.actionId === actionId, "CHECK_RECEIPT")
        // Keep authority through dispatch. A concurrent cancel/wait can still reach the ledger.
        const result =
          initial.status === "accepted"
            ? await session.wait({ actionId, timeoutMs: 6500 }, run?.controller.signal)
            : initial
        if (run) check(result.actionId === actionId, "CHECK_RECEIPT")
        if (
          run &&
          (result.status === "matched" || result.status === "dispatched") &&
          acquired?.controlEpoch !== undefined &&
          (await session.describe()).controlEpoch !== acquired.controlEpoch
        )
          return finish({ ...result, code: "CONTROL_LOST" })
        return finish(result)
      } finally {
        await session.releaseControl()
      }
    } catch (error) {
      if (attempted) {
        if (this.localReceipts.has(actionId)) {
          const uncertain: LocalReceipt = {
            ...this.localReceipts.get(actionId),
            actionId,
            status: "unknown",
            code: uncertainCode,
          }
          this.localReceipts.set(actionId, uncertain)
          return finish(uncertain)
        }
        return finish({ actionId, status: "unknown", code: "CHECK_RECEIPT" })
      }
      throw error
    } finally {
      this.writing = false
    }
  }

  get isClosed() {
    return this.closed
  }

  async close(force = false) {
    check(force || !this.writing, "CONTROL_BUSY")
    if (this.closed) return
    this.closed = true
    this.running?.controller.abort()
    this.reading?.abort()
    delete this.searchBase
    delete this.view
    await this.session.close()
  }
}
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
export class DeviceMcp {
  private readonly devices = new Map<string, Promise<BoundDevice>>()
  private readonly ledgers = new Map<string, Ledger>()
  private readonly opening = new Set<string>()
  private readonly resetting = new Map<string, Promise<void>>()
  private readonly access: AgentAccess
  private readonly tools
  private readonly modes: Modes
  private readonly programs = new Map<unknown, Program>()
  private readonly busy = new Set<string>()
  private readonly calls = new Map<string, number>()
  private readonly states = new Map<string, string>()
  private readonly profiles = new Map<Open, BrowserProfile>()
  private phase: "new" | "negotiated" | "ready" | "closed" = "new"
  constructor(
    private readonly targets: DeviceBindings,
    text = false,
    options: Pick<AgentAccess, "image" | "readOnly"> & Modes = {},
  ) {
    const { cua = false, brief = false, ...access } = options
    this.modes = { cua, brief: cua && brief }
    this.access = { ...access, text }
    const bindings = [...targets.values()]
    for (const open of bindings) {
      if (open.profile) this.profiles.set(open, open.profile(text))
    }
    this.tools = schema(
      this.access,
      bindings,
      bindings.flatMap((open) => this.profiles.get(open) ?? []),
      this.modes,
    )
  }

  async receive(value: unknown) {
    const requestId = record(value) ? value.id : undefined
    const validId = typeof requestId === "string" || Number.isSafeInteger(requestId)
    const base = { jsonrpc: "2.0", id: validId ? requestId : null }
    const error = (code: number, message: string) => ({ ...base, error: { code, message } })
    if (
      !record(value) ||
      value.jsonrpc !== "2.0" ||
      typeof value.method !== "string" ||
      (requestId !== undefined && !validId)
    )
      return error(-32600, "Invalid Request")
    const { method, params } = value
    if (requestId === undefined) {
      if (method === "notifications/cancelled" && record(params))
        this.programs.get(params.requestId)?.controller.abort(new ToolError("CANCELLED"))
      if (method === "notifications/initialized" && this.phase === "negotiated")
        this.phase = "ready"
      return
    }
    if (method === "ping") return { ...base, result: {} }
    if (method === "initialize" && this.phase === "new") {
      if (!record(params) || typeof params.protocolVersion !== "string")
        return error(-32602, "Invalid params")
      this.phase = "negotiated"
      return {
        ...base,
        result: {
          protocolVersion: versions.includes(params.protocolVersion)
            ? params.protocolVersion
            : versions[0],
          capabilities: { tools: {} },
          serverInfo: { name: "reinkit", version: "1.0.0" },
        },
      }
    }
    if (this.phase !== "ready") return error(-32002, "Session not initialized")
    if (method === "tools/list") return { ...base, result: { tools: this.tools } }
    if (method !== "tools/call") return error(-32601, "Method not found")
    if (!record(params)) return error(-32602, "Invalid params")
    const tool = this.tools.find((t) => t.name === params.name)
    if (!tool) return error(-32602, "Unknown tool")
    const args = params.arguments ?? {}
    try {
      check(record(args))
      keys(args, Object.keys(tool.inputSchema.properties))
      const result = await this.call(requestId, tool.name, args)
      const { [pixels]: image, ...full } = result
      const brief = this.modes.brief && !this.profiles.size
      // Successful JS calls have no unresolved actions. Retain the complete
      // ledger for the MCP client without putting its UUIDs in model context.
      const steps =
        brief &&
        tool.name === "js" &&
        full.ok === true &&
        Array.isArray(full.steps) &&
        Array.isArray(full.pending) &&
        !full.pending.length
          ? full.steps
          : undefined
      const last = steps?.at(-1)
      const visible = steps
        ? {
            targetId: full.targetId,
            ok: true,
            ops: steps.map((s) => s.op),
            ...((last?.op === "observe" || last?.op === "wait") &&
            (!record(full.value) || full.value.observationId !== last.observationId)
              ? { observationId: last.observationId }
              : {}),
            value: full.value,
          }
        : full
      // The script may discard the frame or read again after the PNG.
      // Bind image coordinates to its own observation, never the next one.
      if (brief && image) {
        const frame =
          tool.name === "js" && Array.isArray(full.steps) ? full.steps.find((s) => s.image) : full
        if (frame && record(frame.image)) {
          Object.assign(visible, {
            image: {
              ...frame.image,
              space: "image",
              observationId: frame.observationId,
              actionable: frame === full ? full.actionable !== false : frame === last,
            },
          })
        }
      }
      const json = JSON.stringify(visible)
      const content = [
        { type: "text", text: json },
        ...(image
          ? [{ type: "image", mimeType: "image/png", data: image.toString("base64") }]
          : []),
      ]
      // Some MCP clients prefer structuredContent over all content blocks,
      // including the PNG. A multimodal result must reach them as one unit.
      const payload = {
        content,
        ...(brief && image ? {} : { structuredContent: visible }),
        ...(steps ? { _meta: { "reinkit/steps": steps } } : {}),
      }
      // Android limits the PNG independently. Do not charge the complete UI tree
      // (including its structuredContent copy) against the image budget.
      if (image && this.targets.get(String(args.targetId))?.platform !== "android")
        check(Buffer.byteLength(JSON.stringify(payload)) < 3900000, "RESULT_TOO_LARGE")
      return { ...base, result: payload }
    } catch (e) {
      const code = errorCode(e)
      const hint =
        e instanceof ToolError
          ? code === "INVALID_ARGUMENT" &&
            tool.name === "act" &&
            record(args) &&
            record(args.action)
            ? gestureHint(args.action.type)
            : editorHint(code)
          : undefined
      return {
        ...base,
        result: {
          isError: true,
          content: [{ type: "text", text: code }, ...(hint ? [{ type: "text", text: hint }] : [])],
          ...(hint ? { structuredContent: { code, hint } } : {}),
        },
      }
    }
  }

  private async call(requestId: unknown, name: string, args: Input): Promise<Output> {
    const { targetId, surfaceId = "main" } = args
    if (!this.modes.cua) return this.invoke(name, args)
    // Standalone mobile CUA groups lifecycle operations under device.
    if (name === "device" && !this.profiles.size) {
      const { op, ...rest } = args
      if (op === "describe" || op === "cancel" || op === "js_reset") {
        id(targetId)
        if (op === "cancel") {
          check(!this.access.readOnly, "CONTROL_NOT_GRANTED")
          id(rest.actionId)
          keys(rest, ["targetId", "actionId"])
        } else keys(rest, ["targetId"])
        return this.call(requestId, op, rest)
      }
    }
    if (name !== "js" && name !== "js_reset") {
      if (
        typeof targetId !== "string" ||
        name === "cancel" ||
        (name === "wait" && args.actionId !== undefined)
      )
        return this.invoke(name, args)
      check(!this.busy.has(targetId), "PROGRAM_BUSY")
      this.calls.set(targetId, (this.calls.get(targetId) ?? 0) + 1)
      try {
        return await this.invoke(name, args)
      } finally {
        const count = (this.calls.get(targetId) ?? 1) - 1
        if (count) this.calls.set(targetId, count)
        else this.calls.delete(targetId)
      }
    }
    id(targetId)
    const open = this.targets.get(targetId)
    check(open, "TARGET_NOT_SHARED")
    check(!this.busy.has(targetId) && !this.calls.has(targetId), "PROGRAM_BUSY")
    if (name === "js_reset") {
      this.states.delete(targetId)
      return { targetId, reset: true }
    }
    id(surfaceId)
    check(open.profile || surfaceId === "main", "INVALID_SURFACE")
    check(!this.programs.has(requestId) && this.programs.size < 8, "PROGRAM_BUSY")
    check(typeof args.code === "string")
    const run = new Program(
      targetId,
      surfaceId,
      { ...this.access, image: this.profiles.get(open)?.image ?? !!this.access.image },
      this.invoke.bind(this),
      args.timeoutMs,
      !open.profile,
    )
    this.busy.add(targetId)
    this.programs.set(requestId, run)
    try {
      return await run.run(args, this.states)
    } finally {
      this.busy.delete(targetId)
      this.programs.delete(requestId)
    }
  }

  private async state(targetId: string, open: Open) {
    const transport = (await open.probe?.().catch(() => "unavailable")) ?? "unknown"
    const device = this.opening.has(targetId) ? undefined : await this.devices.get(targetId)
    return {
      targetId,
      platform: open.profile ? "web" : open.platform,
      transport,
      session: this.resetting.has(targetId)
        ? "closing"
        : this.opening.has(targetId)
          ? "opening"
          : this.devices.has(targetId)
            ? device?.session.connected === false
              ? "lost"
              : "open"
            : "closed",
    }
  }

  private async reset(targetId: string) {
    const pending = this.devices.get(targetId)
    if (!pending) return
    const closing = pending.then(
      async (device) => {
        try {
          await device.close()
        } finally {
          if (device.isClosed) this.devices.delete(targetId)
        }
      },
      () => {},
    )
    this.resetting.set(targetId, closing)
    try {
      await closing
    } finally {
      this.resetting.delete(targetId)
    }
  }

  private async invoke(name: string, args: Input, run?: Program): Promise<Output> {
    run?.check()
    const { targetId, op } = args
    if (name === "describe" && targetId === undefined) return { targets: [...this.targets.keys()] }
    if (name === "device" && op !== "setRotation") keys(args, ["targetId", "op"])
    if (name === "device" && op === "list") {
      check(targetId === undefined)
      return {
        devices: await Promise.all([...this.targets].map(([id, open]) => this.state(id, open))),
      }
    }
    id(targetId)
    const open = this.targets.get(targetId)
    check(open, "TARGET_NOT_SHARED")
    if (open.profile) {
      check(name !== "app", "UNSUPPORTED_DEVICE_OPERATION")
      if (name === "observe") {
        check(args.region === undefined)
        // Retain legacy Web image:true (nodes plus image) without mutating caller input.
        if (args.image !== undefined) {
          check(typeof args.image === "boolean" && args.include === undefined)
          args = { ...args, include: args.image ? ["nodes", "image"] : ["nodes"] }
        }
      }
      if (name === "act")
        keys(args, ["targetId", "actionId", "observationId", "action", "readBack", "verify"])
    } else if (name === "observe") check(args.image === undefined)
    if (name === "observe" || name === "wait") {
      if (args.compact !== undefined)
        check(name === "observe" && open.platform === "android", "UNSUPPORTED_TREE_MODE")
      check(run || args.scope === undefined)
      if (args.surfaceId !== undefined) {
        id(args.surfaceId)
        check(
          args.actionId === undefined && (open.profile || args.surfaceId === "main"),
          "INVALID_SURFACE",
        )
      }
    }
    if (name === "device" && op === "status") return this.state(targetId, open)
    check(!this.resetting.has(targetId), "SESSION_BUSY")
    if (name === "device" && (op === "setRotation" || op === "getRotation")) {
      check(open.rotation, "ROTATION_NOT_GRANTED")
      if (op === "setRotation") {
        check(!this.access.readOnly, "ROTATION_NOT_GRANTED")
        id(args.actionId)
        check(
          args.rotation === "auto" ||
            (typeof args.rotation === "number" && rotations.includes(args.rotation)),
        )
      }
    } else if (name === "device") {
      check(op === "connect" || op === "disconnect" || op === "reconnect")
      if (op !== "connect") {
        await this.reset(targetId)
        if (op === "disconnect") return { targetId, session: "closed" }
        check(this.phase === "ready", "SESSION_CLOSED")
      }
    }
    if (name === "app") validateApp(args, open, !!this.access.readOnly)
    if (name === "wait") {
      if (args.rotation !== undefined) {
        check(open.platform === "android", "UNSUPPORTED_DEVICE_OPERATION")
        check(typeof args.rotation === "number" && rotations.includes(args.rotation))
      }
      if (args.keyboardVisible !== undefined) {
        check(open.windows || open.platform === "ios", "UNSUPPORTED_DEVICE_OPERATION")
        check(typeof args.keyboardVisible === "boolean")
      }
      check(
        [
          args.until,
          args.gone,
          args.since,
          args.actionId,
          args.keyboardVisible,
          args.rotation,
        ].filter((v) => v !== undefined).length === 1,
      )
      timeoutMs(args.timeoutMs)
    }
    if (name === "observe" || (name === "wait" && args.actionId === undefined))
      readQuery(args, this.profiles.get(open) ?? this.access)
    if (name === "act") {
      id(args.actionId)
      id(args.observationId)
      check(record(args.action) && typeof args.action.type === "string")
      if (
        [
          "typeText",
          "replaceText",
          "clearText",
          "submit",
          "keyboard.press",
          "keyboard.sequence",
        ].includes(args.action.type)
      )
        check(this.access.text, "TEXT_NOT_GRANTED")
      check(this.devices.has(targetId), "STALE_OBSERVATION")
    }
    if (name === "wait" && args.since !== undefined)
      check(this.devices.has(targetId), "STALE_OBSERVATION")
    if (name === "cancel" || (name === "wait" && args.actionId !== undefined)) {
      id(args.actionId)
      check(this.devices.has(targetId), "ACTION_UNKNOWN")
    }
    let pending = this.devices.get(targetId)
    if (!pending) {
      const ledger = this.ledgers.get(targetId) ?? { lastSequence: 0, submitted: new Set<string>() }
      this.ledgers.set(targetId, ledger)
      this.opening.add(targetId)
      pending = Promise.resolve()
        .then(open)
        .then(
          (s) =>
            new BoundDevice(
              s,
              this.access,
              open,
              ledger,
              this.profiles.get(open),
              this.tools.some((t) => t.name === "device"),
            ),
        )
        .catch((error) => {
          this.devices.delete(targetId)
          throw error
        })
        .finally(() => this.opening.delete(targetId))
      this.devices.set(targetId, pending)
    }
    const device = await pending
    check(
      this.phase === "ready" &&
        !this.resetting.has(targetId) &&
        this.devices.get(targetId) === pending,
      "SESSION_CLOSED",
    )
    const result = await device.invoke(name, args, run)
    if (
      this.modes.cua &&
      (name === "describe" || name === "device") &&
      Array.isArray(result.actions)
    ) {
      result.program = available(result.actions, result.constraints)
      if (!this.profiles.size && Array.isArray(result.deviceOps))
        result.deviceOps = [
          ...result.deviceOps,
          "describe",
          "js_reset",
          ...(this.access.readOnly ? [] : ["cancel"]),
        ]
    }
    return { targetId, ...(name === "device" ? { session: "open" } : {}), ...result }
  }

  async close() {
    this.phase = "closed"
    for (const run of this.programs.values()) run.controller.abort(new ToolError("SESSION_CLOSED"))
    this.states.clear()
    await Promise.allSettled([
      ...this.resetting.values(),
      ...[...this.devices.values()].map(async (d) => (await d).close(true)),
    ])
    this.devices.clear()
    this.ledgers.clear()
  }
}
