import {
  AndroidInput,
  type DeviceSession,
  IOSInput,
  navigationKey,
  type RuntimeSession,
} from "@reinkit/host"

export type Navigation = "back" | "home" | "recents" | "power"

export type Pointer = {
  type: "pointer"
  stream: string
  phase: "down" | "move" | "up" | "cancel" | "wheel"
  x: number
  y: number
  dx?: number
  dy?: number
  time?: number
}

// Only adjacent Android button edges from the same preview can share a write.
export class ButtonBatch {
  private readonly edges: Pointer[]
  private next = 0
  closed = false
  constructor(
    first: Pointer,
    private readonly current: () => boolean,
  ) {
    this.edges = [first]
  }
  append(edge: Pointer) {
    const last = this.edges.at(-1)
    if (
      this.closed ||
      this.edges.length >= 32 ||
      last?.stream !== edge.stream ||
      last.phase === edge.phase ||
      (edge.phase !== "down" && edge.phase !== "up")
    )
      return false
    this.edges.push(edge)
    return true
  }
  take() {
    if (!this.current()) return []
    const edges = this.edges.slice(this.next)
    this.next = this.edges.length
    return edges
  }
}

type View = Awaited<ReturnType<RuntimeSession["observe"]>>

function pixel(value: number, size: number) {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new RangeError("Outside picture")
  return Math.min(size - 1, Math.floor(value * size))
}

function axis(delta = 0) {
  if (!Number.isFinite(delta)) throw new RangeError("Invalid scroll")
  return Math.max(-1000, Math.min(1000, Math.round(delta)))
}

async function dispatch(
  session: DeviceSession,
  input: Parameters<DeviceSession["act"]>[0],
  timeoutMs: number,
  useEvents = true,
) {
  if (useEvents && session.actAndWait) return session.actAndWait(input, timeoutMs)
  const first = await session.act(input)
  return first.status === "accepted" ? session.wait({ actionId: input.actionId, timeoutMs }) : first
}

/** One pointer on one video track. No write authority is held while idle. */
export class PointerController {
  private view: View | undefined
  private observedAt = 0
  private held = false
  private start: { x: number; y: number; at: number } | undefined

  constructor(
    private readonly session: RuntimeSession,
    readonly stream: string,
    private readonly geometry: number,
    private readonly discrete = false,
  ) {}

  get active() {
    return this.held
  }

  async cancel() {
    this.view = undefined
    this.start = undefined
    if (!this.held) return
    this.held = false
    // Runtime cancels outstanding contacts on release, even if an action result was lost.
    await this.session.releaseControl()
  }

  private async begin() {
    // Android's display geometry is independent of the control lease.
    if (this.discrete) {
      await this.session.acquireControl()
      this.held = true
      this.view = await this.session.observe({ surfaceId: "main", include: [] })
    } else {
      const [lease, view] = await Promise.allSettled([
        this.session.acquireControl(),
        this.session.observe({ surfaceId: "main", include: [] }),
      ])
      if (lease.status === "rejected") throw lease.reason
      this.held = true
      if (view.status === "rejected") throw view.reason
      this.view = view.value
    }
    this.observedAt = performance.now()
  }

  private currentView() {
    const view = this.view
    if (
      !view ||
      view.surfaceId !== "main" ||
      view.geometryVersion !== this.geometry ||
      (view.frame && view.frame.streamId !== this.stream)
    )
      throw new Error("Geometry changed")
    return view
  }

  async navigate(key: Navigation) {
    await this.cancel()
    try {
      await this.begin()
      const result = await dispatch(
        this.session,
        {
          actionId: this.session.nextActionId(),
          observationId: this.currentView().observationId,
          action: key === "power" && !this.discrete ? AndroidInput.power() : navigationKey(key),
        },
        6500,
        !this.discrete,
      )
      if (result.status !== "matched" && result.status !== "dispatched")
        throw new Error(result.code ?? "INPUT_UNCONFIRMED")
      return result.status
    } finally {
      await this.cancel()
    }
  }

  async handle(event: Pointer, buttons?: ButtonBatch, confirmed?: () => Promise<void>) {
    if (event.stream !== this.stream) return
    const { phase } = event
    const receivedAt = event.time ?? performance.now()
    if (phase === "cancel") return this.cancel()
    if (phase === "wheel" && this.held) return
    let keepContact = false
    try {
      if (phase === "down" || phase === "wheel") {
        await this.cancel()
        await this.begin()
      } else if (!this.held) return
      else if (!this.discrete && performance.now() - this.observedAt > 3000) {
        this.view = await this.session.observe({ surfaceId: "main", include: [] })
        this.observedAt = performance.now()
      }
      const view = this.currentView()
      const point = { x: pixel(event.x, view.width), y: pixel(event.y, view.height) }
      if (this.discrete) {
        if (phase === "down") this.start = { ...point, at: receivedAt }
        if (phase !== "up" && phase !== "wheel") {
          keepContact = true
          return
        }
        const wheel = phase === "wheel"
        const start = wheel ? { ...point, at: receivedAt - 250 } : this.start
        if (!start) throw new Error("Contact expired")
        if (wheel) {
          const offset = (p: number, delta: number | undefined, size: number) =>
            Math.min(
              size - 1,
              Math.max(0, p + Math.round((Math.max(-4, Math.min(4, axis(delta))) * size) / 10)),
            )
          point.x = offset(start.x, event.dx, view.width)
          point.y = offset(start.y, event.dy, view.height)
        }
        const distance = Math.hypot(start.x - point.x, start.y - point.y)
        if (wheel && distance < 12) return
        // Measure the mouse gesture at arrival, before the asynchronous HDC
        // observation. Queued down/up may otherwise be processed only 1 ms apart.
        const durationMs = Math.max(
          1,
          Math.ceil(distance / 40),
          Math.min(Math.floor(distance * 5), Math.round(receivedAt - start.at)),
        )
        const result = await dispatch(
          this.session,
          {
            actionId: this.session.nextActionId(),
            observationId: view.observationId,
            action:
              distance < 12
                ? { type: "tap", target: point }
                : { type: "swipe", start: { x: start.x, y: start.y }, end: point, durationMs },
          },
          6500,
          false,
        )
        if (result.status !== "dispatched" && result.status !== "matched")
          throw new Error(result.code ?? "INPUT_UNCONFIRMED")
        return result.status
      }
      if (buttons && confirmed) {
        // Drain what arrived during acquire/observe or an earlier receipt. Never
        // wait for another edge. A live down still goes straight to the phone.
        let contact = false
        for (let edges = buttons.take(); edges.length; edges = buttons.take()) {
          if (performance.now() - (edges[0]?.time ?? receivedAt) > 1200)
            throw new Error("Gesture expired")
          const steps = edges.map((edge, index) => ({
            x: pixel(edge.x, view.width),
            y: pixel(edge.y, view.height),
            phase: edge.phase === "down" ? ("down" as const) : ("up" as const),
            ...(index > 0 && {
              delayMs: Math.min(
                16,
                Math.max(
                  1,
                  Math.round((edge.time ?? receivedAt) - (edges[index - 1]?.time ?? receivedAt)),
                ),
              ),
            }),
          }))
          const receipt = await dispatch(
            this.session,
            {
              actionId: this.session.nextActionId(),
              observationId: view.observationId,
              action: AndroidInput.gesture(steps),
            },
            1200,
          )
          if (receipt.status !== "dispatched" && receipt.status !== "matched")
            throw new Error(receipt.code ?? "Unconfirmed input")
          contact = steps.at(-1)?.phase === "down"
          for (const step of steps) if (step.phase === "up") await confirmed()
        }
        keepContact = contact
        return
      }
      const action =
        phase === "wheel"
          ? AndroidInput.scroll(point, axis(event.dx), axis(event.dy))
          : AndroidInput.gesture([{ ...point, phase }])
      const result = await dispatch(
        this.session,
        {
          actionId: this.session.nextActionId(),
          observationId: view.observationId,
          action,
        },
        1200,
      )
      if (result.status !== "dispatched" && result.status !== "matched")
        throw new Error(
          result.status === "rejected" && result.code ? result.code : "Unconfirmed input",
        )
      keepContact = phase === "down" || phase === "move"
      return result.status
    } finally {
      if (buttons) buttons.closed = true
      if (!keepContact) await this.cancel()
    }
  }
}

// XCTest accepts a complete gesture. Bind on down, acquire write authority only
// at release and never compose a gesture across video subscriptions.
type IOSView = Awaited<ReturnType<DeviceSession["observe"]>>
export class IOSGestureController {
  private contact?: { view: IOSView; start: { x: number; y: number }; time: number; moved?: number }
  constructor(
    private readonly session: DeviceSession,
    readonly stream: string,
    private readonly format: { geometryVersion: number; width: number; height: number },
    private readonly streamObservation = false,
  ) {}
  get active() {
    return !!this.contact
  }
  cancel() {
    delete this.contact
  }
  private checkGeometry(v: IOSView) {
    if (
      v.surfaceId !== "main" ||
      v.geometryVersion !== this.format.geometryVersion ||
      Math.abs((v.width * this.format.height) / v.height / this.format.width - 1) > 0.02
    )
      throw new Error("Geometry changed")
  }
  private async view(hardware = false) {
    const live = !hardware && this.streamObservation
    const v = await this.session.observe({
      surfaceId: "main",
      ...((hardware || live) && { include: [] }),
      ...(live && { streamId: this.stream }),
    })
    if (live && v.frame?.streamId !== this.stream) throw new Error("STALE_OBSERVATION")
    this.checkGeometry(v)
    return v
  }
  private async send(
    view: Pick<IOSView, "observationId">,
    action: Parameters<DeviceSession["act"]>[0]["action"],
  ) {
    await this.session.acquireControl()
    try {
      const result = await dispatch(
        this.session,
        {
          observationId: view.observationId,
          actionId: crypto.randomUUID(),
          action,
        },
        8000,
      )
      if (result.status !== "dispatched" && result.status !== "matched")
        throw new Error(
          result.status === "rejected" && result.code ? result.code : "Unconfirmed gesture",
        )
      return result.status
    } finally {
      await this.session.releaseControl()
    }
  }
  async navigate(key: Navigation) {
    this.cancel()
    const view = await this.view(key === "power")
    if (key !== "back") return this.send(view, navigationKey(key))
    // iOS provides no global Back button. Use the navigation controller's edge gesture.
    const y = pixel(0.5, view.height)
    return this.send(view, {
      type: "swipe",
      start: { x: 0, y },
      end: { x: pixel(0.85, view.width), y },
      durationMs: 350,
    })
  }
  async handle(event: Pointer) {
    if (event.stream !== this.stream) return
    const time = event.time ?? performance.now()
    if (event.phase === "cancel") return this.cancel()
    if (event.phase === "down" || event.phase === "wheel") {
      if (this.active && event.phase === "wheel") return
      this.cancel()
      // A previous XCTest gesture may have held the queue while the page changed.
      // Never bind delayed input to a newly observed page.
      if (performance.now() - time > 1000) throw new Error("Gesture expired")
      const view = await this.view()
      const start = { x: pixel(event.x, view.width), y: pixel(event.y, view.height) }
      if (event.phase === "down") {
        this.contact = { view, start, time }
        return
      }
      const delta = (value = 0) => Math.sign(value) * Math.min(0.45, Math.abs(axis(value)) * 0.085)
      const dx = delta(event.dx),
        dy = delta(event.dy)
      if (!dx && !dy) return
      const end = {
        x: pixel(Math.max(0, Math.min(1, event.x + dx)), view.width),
        y: pixel(Math.max(0, Math.min(1, event.y + dy)), view.height),
      }
      return this.send(view, { type: "swipe", start, end, durationMs: 180 })
    }
    if (!this.contact) return
    const contact = this.contact
    const { view, start } = contact
    if (event.phase === "up") this.cancel()
    const end = { x: pixel(event.x, view.width), y: pixel(event.y, view.height) }
    const distance = Math.hypot(end.x - start.x, end.y - start.y)
    if (event.phase === "move") {
      if (distance >= 6) contact.moved ??= time
      return
    }
    const elapsed = Math.round(time - contact.time)
    if (elapsed > 5000 || elapsed < 0) throw new Error("Gesture expired")
    if (distance < 6) {
      if (contact.moved !== undefined) return
      return this.send(
        view,
        elapsed >= 500 ? IOSInput.hold(start, elapsed) : { type: "tap", target: start },
      )
    }
    const hold = Math.round((contact.moved ?? contact.time) - contact.time)
    return this.send(
      view,
      hold >= 500
        ? IOSInput.drag(start, end, Math.max(80, elapsed - hold), hold)
        : { type: "swipe", start, end, durationMs: Math.max(80, elapsed) },
    )
  }
}
