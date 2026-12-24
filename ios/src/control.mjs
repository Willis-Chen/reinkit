import { createHash } from "node:crypto"

const maxAge = 5000
const capacity = 4096
const fail = (code) => {
  throw new Error(code)
}

// One writer per runtime. An in-flight XCTest gesture cannot be recalled by changing owners.
export class Control {
  epoch = 0
  generation = 0

  constructor(device, geometry, frame) {
    this.frame = frame
    this.device = device
    this.geometry = geometry
  }

  acquire(session) {
    if (!this.device.perform) fail("UNSUPPORTED")
    if (this.owner === session) return { controlEpoch: this.epoch }
    if (this.owner || this.running) fail("CONTROL_BUSY")
    this.owner = session
    return { controlEpoch: ++this.epoch }
  }

  release(session, epoch) {
    if (epoch !== undefined && (this.owner !== session || this.epoch !== epoch))
      fail("CONTROL_LOST")
    if (this.owner === session) {
      this.owner = undefined
      session.view = undefined
    }
    return { ok: true }
  }

  async application(session, { op, appId, controlEpoch }) {
    if (this.running) fail("CONTROL_BUSY")
    const entry = {}
    this.running = entry
    try {
      const check = () => {
        if (this.owner !== session || this.epoch !== controlEpoch) fail("CONTROL_LOST")
      }
      check()
      return await this.device.application(op, appId, () => {
        check()
        this.generation++
        session.view = undefined
      })
    } finally {
      this.running = undefined
    }
  }

  remember(session, view, scene, generation) {
    if (this.generation !== generation || this.running) return
    session.view = { view, scene, generation, time: performance.now() }
  }

  submit(session, params, grants) {
    const { actionId, observationId, action, expect, controlEpoch } = params
    const hash = createHash("sha256")
      .update(JSON.stringify({ observationId, action, expect }))
      .digest("hex")
    const previous = session.actions.get(actionId)
    if (previous) {
      if (previous.hash !== hash) fail("ACTION_ID_CONFLICT")
      return previous.receipt
    }
    if (session.actions.size >= capacity) fail("SESSION_ACTION_LIMIT")
    const entry = { hash, receipt: { actionId, status: "accepted" }, done: Promise.withResolvers() }
    session.actions.set(actionId, entry)
    const finish = (status, code) => {
      if (entry.receipt.status !== "accepted") return entry.receipt
      delete entry.cancel
      entry.receipt = { actionId, status, ...(code && { code }) }
      if (this.running === entry) this.running = undefined
      entry.done.resolve(entry.receipt)
      session.notify("action.changed", entry.receipt)
      return entry.receipt
    }
    const snapshot = session.view
    const valid = () => {
      if (this.owner !== session || this.epoch !== controlEpoch) return "CONTROL_LOST"
      if (
        !snapshot ||
        snapshot !== session.view ||
        observationId !== snapshot.view.observationId ||
        snapshot.view.geometryVersion !== this.geometry() ||
        (snapshot.view.frame && snapshot.view.frame.streamId !== this.frame(session)?.streamId) ||
        snapshot.generation !== this.generation ||
        performance.now() - snapshot.time > maxAge
      )
        return "STALE_OBSERVATION"
    }
    const reason = valid()
    if (reason) return finish("rejected", reason)
    if (this.running) return finish("rejected", "CONTROL_BUSY")
    const command = !expect && gesture(action, snapshot.view, grants)
    if (!command) return finish("rejected", "INVALID_ACTION")
    this.running = entry
    entry.cancel = () => (entry.started ? entry.receipt : finish("cancelled"))
    setImmediate(async () => {
      if (entry.receipt.status !== "accepted") return
      try {
        const result = await this.device.perform(command, snapshot.scene, () => {
          if (entry.receipt.status !== "accepted") fail("CANCELLED")
          const reason = valid()
          if (reason) fail(reason)
          entry.started = true
          this.generation++
          session.view = undefined
        })
        if (result?.dispatched === true && entry.started) finish("dispatched")
        else finish("unknown", "CHECK_RECEIPT")
      } catch (error) {
        if (
          ["CONTROL_LOST", "STALE_OBSERVATION", "INVALID_ACTION", "NO_FOCUSED_EDITOR"].includes(
            error.message,
          )
        )
          finish("rejected", error.message)
        else finish("unknown", "CHECK_RECEIPT")
      }
    })
    return entry.receipt
  }

  async query(session, { actionId, timeoutMs }, cancel) {
    const entry = session.actions.get(actionId)
    if (!entry) return { actionId, status: "unknown", code: "ACTION_UNKNOWN" }
    if (entry.receipt.status !== "accepted") return entry.receipt
    if (cancel) return entry.cancel()
    if (!timeoutMs) return entry.receipt
    let timer
    try {
      return await Promise.race([
        entry.done.promise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(entry.receipt), Math.min(timeoutMs, 30000))
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}

function gesture(action, { width, height, nodes, frame }, grants) {
  const point = (p) =>
    Number.isInteger(p?.x) &&
    Number.isInteger(p?.y) &&
    p.x >= 0 &&
    p.y >= 0 &&
    p.x < width &&
    p.y < height
  const duration = (n) => Number.isInteger(n) && n > 0 && n <= 5000
  const { type, target } = action
  if (frame) {
    if (
      !["tap", "swipe", "input.longPress", "input.drag", "input.home", "input.recents"].includes(
        type,
      )
    )
      return
  } else if ((type === "input.power") !== (nodes === undefined)) return
  if (type === "tap" || type === "activate") {
    if (target.ref) {
      const node = nodes?.find((n) => n.ref === target.ref)
      if (!node?.enabled || !node.visible || node.sensitive || !node.depth) return
      const [l, t, r, b] = node.bounds
      return {
        type: "tap",
        x: Math.floor((Math.max(0, l) + Math.min(width, r)) / 2),
        y: Math.floor((Math.max(0, t) + Math.min(height, b)) / 2),
      }
    }
    if (point(target)) return { type, ...target }
  }
  if (
    type === "typeText" &&
    grants["input.text"]?.state === "ready" &&
    action.text.length &&
    action.text.length <= 1024 &&
    nodes?.some((n) => n.focused && n.editable && n.visible && !n.sensitive)
  )
    return { type, text: action.text }
  if (type === "swipe" && point(action.start) && point(action.end) && duration(action.durationMs))
    return action
  if (action.version !== "1") return
  const p = action.params
  if (type === "keyboard.press") {
    if (
      grants[type]?.state !== "ready" ||
      Object.keys(p).length !== 1 ||
      !grants[type].constraints.keys.includes(p.key)
    )
      return
    const edit = p.key === "Backspace" ? "input.deleteBackward" : "input.submit"
    return gesture({ type: edit, version: "1", params: {} }, { width, height, nodes }, grants)
  }
  if (grants["input.key"]?.actions?.includes(type) && !Object.keys(p).length) return { type }
  if (
    ["input.clearText", "input.replaceText", "input.submit", "input.deleteBackward"].includes(
      type,
    ) &&
    grants["input.text"]?.actions?.includes(type) &&
    nodes?.some((n) => n.focused && n.enabled && n.editable && n.visible && !n.sensitive)
  ) {
    if (type === "input.replaceText") {
      if (
        typeof p.text === "string" &&
        p.text.length &&
        p.text.length <= 1024 &&
        Object.keys(p).length === 1
      )
        return { type, text: p.text }
    } else if (!Object.keys(p).length) return { type }
    return
  }
  if (type === "input.doubleTap" && point(p)) return { type, x: p.x, y: p.y }
  if (type === "input.longPress" && point(p) && duration(p.durationMs))
    return { type, x: p.x, y: p.y, durationMs: p.durationMs }
  if (
    type === "input.drag" &&
    point(p.start) &&
    point(p.end) &&
    duration(p.durationMs) &&
    duration(p.holdMs) &&
    p.durationMs + p.holdMs <= 5000
  )
    return { type, start: p.start, end: p.end, durationMs: p.durationMs, holdMs: p.holdMs }
}
