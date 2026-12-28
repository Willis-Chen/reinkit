import timers from "node:timers/promises"
import type { DeviceSession } from "@reinkit/host"
import { check, type Observation } from "./arguments.js"
import type { treeSummary } from "./observation.js"

type Summary = ReturnType<typeof treeSummary>

export function checkRead(session: DeviceSession, signal: AbortSignal) {
  check(!signal.aborted && session.connected !== false, "STALE_OBSERVATION")
}

// DeviceSession.observe has no cancellation parameter. Only the winning read can
// become a public observation. A late reply has no callback into BoundDevice.
async function sample(
  session: DeviceSession,
  surfaceId: string,
  signal: AbortSignal,
  remaining: number | undefined,
  ime: boolean,
  compact: boolean | undefined,
) {
  checkRead(session, signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(new Error("OBSERVATION_UNAVAILABLE"))
    signal.addEventListener("abort", abort, { once: true })
    if (remaining !== undefined) timer = setTimeout(abort, Math.ceil(remaining))
  })
  try {
    return await Promise.race([
      session.observe({
        surfaceId,
        include: ime ? ["nodes", "ime"] : ["nodes"],
        ...(compact !== undefined ? { compact } : {}),
      }),
      stopped,
    ])
  } finally {
    clearTimeout(timer)
    if (abort) signal.removeEventListener("abort", abort)
  }
}

export async function verifyChange(
  session: DeviceSession,
  signal: AbortSignal,
  before: Summary,
  confirmedAt: number,
  timeout: number,
  summarize: (view: Observation) => Summary | undefined,
  ime = false,
) {
  const end = confirmedAt + timeout
  const interval = Math.min(75, Math.max(10, timeout / 5))
  let finalSample = false
  for (;;) {
    const started = performance.now()
    const remaining = end - started
    check(timeout === 0 || remaining > 0)
    const view = await sample(
      session,
      before.surfaceId,
      signal,
      timeout ? remaining : undefined,
      ime,
      before.compact,
    )
    checkRead(session, signal)
    check(timeout === 0 || performance.now() <= end)
    const after = summarize(view)
    if (!after || after.surfaceId !== before.surfaceId || after.compact !== before.compact)
      return { view, verification: { changedFromBefore: null, code: "INCOMPLETE_TREE" } }
    const changedFromBefore =
      before.signature !== after.signature ||
      (before.editor !== undefined && after.editor !== undefined && before.editor !== after.editor)
    const verification = { changedFromBefore, beforeNodes: before.count, afterNodes: after.count }
    const now = performance.now()
    const left = end - now
    if (changedFromBefore || left <= 0) return { view, verification }
    // Reserve the previous read cost plus 10 ms for scheduling and latency variation.
    // Combine the last two polls if there isn't room for both reads and a gap.
    const readMs = Math.ceil(now - started)
    const margin = 10
    const reserve = readMs + margin
    const latestDelay = Math.floor(left - reserve)
    if (!finalSample && latestDelay >= margin / 2) {
      finalSample = latestDelay <= interval + Math.min(interval, reserve)
      await timers.setTimeout(finalSample ? latestDelay : interval, undefined, { signal })
      checkRead(session, signal)
      // Starting a read invalidates the current refs, even if that read times out.
      if (end - performance.now() >= readMs + margin / 2) continue
    }
    const tail = end - performance.now()
    if (tail > 0) await timers.setTimeout(Math.ceil(tail), undefined, { signal })
    checkRead(session, signal)
    return { view, verification }
  }
}
