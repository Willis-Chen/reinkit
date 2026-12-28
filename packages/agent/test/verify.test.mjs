import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import timers from "node:timers/promises"
import { DeviceMcp } from "@reinkit/agent"

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../../protocol/fixtures/${name}.json`, import.meta.url)))
const { verify, verifyWait, sequence, stopped } = fixture("mcp")
const { actionId } = verify
const editor = {
  ref: "field",
  role: "textbox",
  bounds: [0, 0, 150, 48],
  name: "private-editor",
  visible: true,
  sensitive: false,
  focused: true,
  editable: true,
  enabled: true,
}
const dispatched = { actionId, status: "dispatched", injected: true, elapsedMs: 8 }
async function connect(t, options = {}) {
  const reads = [],
    writes = [],
    control = [],
    waits = []
  const session = {
    connected: true,
    describe: async () => ({
      surfaces: [],
      capabilities: {
        "input.touch": { state: "ready", actions: ["tap"] },
        "input.text": { state: "ready" },
        "ui.observe": { state: "ready" },
        "keyboard.press": {
          state: "ready",
          version: "1",
          actions: ["keyboard.press"],
          constraints: { keys: ["Space", "Backspace"] },
          ...options.feature,
        },
      },
    }),
    observe: async (request) => {
      const i = reads.push(request)
      return {
        surfaceId: "main",
        geometryVersion: 1,
        width: 320,
        height: 480,
        observationId: `o${i}`,
        truncated: false,
        nodes: [
          { ...editor, ref: `e${i}` },
          {
            ...editor,
            ref: "s",
            bounds: [0, 50, 150, 98],
            focused: false,
            sensitive: true,
            name: `secret-${i}`,
          },
        ],
        ...(await options.sample?.(i)),
      }
    },
    acquireControl: async () => control.push("take"),
    releaseControl: async () => {
      await options.release?.()
      control.push("release")
    },
    act: async (intent) => {
      writes.push(intent)
      const result = options.send
        ? await options.send(writes.length)
        : (options.initial ?? options.receipt ?? dispatched)
      return { ...result, actionId: intent.actionId }
    },
    wait: async ({ actionId, timeoutMs }) => {
      waits.push(actionId)
      await options.wait?.(timeoutMs)
      return { ...(options.receipt ?? dispatched), actionId }
    },
    close: async () => {},
  }
  const open = Object.assign(async () => session, { platform: options.platform ?? "android" })
  if (options.windows) open.windows = options.windows
  const peer = new DeviceMcp(new Map([["lab", open]]), options.text ?? true)
  t.after(() => peer.close())
  const rpc = async (method, params) =>
    (await peer.receive({ jsonrpc: "2.0", id: 1, method, params })).result
  await rpc("initialize", { protocolVersion: "2025-11-25" })
  await peer.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
  const schema = (await rpc("tools/list")).tools.find((t) => t.name === "act").inputSchema
  const call = (name, args = {}) =>
    rpc("tools/call", { name, arguments: { targetId: "lab", ...args } })
  const act = (overrides) => call("act", { ...verify, ...overrides })
  return { schema, call, act, reads, writes, control, waits, peer, session }
}

test("verify is opt-in, rejects invalid limits before writing and never returns UI data", async (t) => {
  for (const value of [undefined, false, { timeoutMs: 0 }]) {
    const h = await connect(t)
    const [flag, limit] = h.schema.properties.verify.oneOf
    assert.equal(flag.type, "boolean")
    assert.equal(limit.additionalProperties, false)
    assert.deepEqual(limit.required, ["timeoutMs"])
    assert.deepEqual(limit.properties.timeoutMs, { type: "integer", minimum: 0, maximum: 10000 })
    assert(!h.schema.required.includes("verify"))
    await h.call("observe")
    for (const verify of [
      "false",
      1,
      null,
      {},
      [],
      { timeoutMs: 500, extra: true },
      ...[-1, 10001, 0.5, null, "500", true, NaN, Infinity].map((timeoutMs) => ({ timeoutMs })),
    ])
      assert.equal((await h.act({ verify })).content[0].text, "INVALID_ARGUMENT")
    assert.equal(h.control.length, 0)
    const args = { ...verify }
    if (value === undefined) delete args.verify
    else args.verify = value
    const result = await h.call("act", args)
    assert.deepEqual(JSON.parse(JSON.stringify(result.structuredContent)), {
      targetId: "lab",
      ...dispatched,
      ...(value
        ? { verification: { changedFromBefore: false, beforeNodes: 1, afterNodes: 1 } }
        : {}),
    })
    assert.doesNotMatch(JSON.stringify(result), /private-editor|secret-|signature|[a-f0-9]{64}/)
    assert.equal(h.reads.length, value ? 2 : 1)
    assert.equal(h.writes.length, 1)
    assert.deepEqual(h.control, ["take", "release"])
  }
})

function clock(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] })
  t.mock.method(performance, "now", () => Date.now())
  return async (ms = 0) => {
    t.mock.timers.tick(ms)
    await timers.setImmediate()
  }
}

for (const [delay, input, elapsed, samples, changed] of [
  [0, verify, 0, 1, true],
  [250, verify, 300, 5, true],
  [700, verify, 500, 8, false],
  [700, verifyWait, 750, 11, true],
  [Infinity, verifyWait, 2000, 28, false],
  [250, { ...verify, verify: { timeoutMs: 0 } }, 0, 1, false],
  [0, { ...verify, verify: { timeoutMs: 10000 } }, 0, 1, true],
]) {
  test(`verify ${JSON.stringify(input.verify)} on a ${delay} ms change finishes at ${elapsed} ms`, async (t) => {
    const advance = clock(t)
    let windows = 0
    const h = await connect(t, {
      sample: (i) => (i > 1 && performance.now() >= delay ? { geometryVersion: 2 } : {}),
      windows: () => {
        windows++
        return { windows: [], complete: true }
      },
    })
    await h.call("observe")
    let result
    const pending = h.call("act", input).then((r) => {
      result = r.structuredContent
    })
    await advance()
    assert.deepEqual(h.control, ["take", "release"])
    assert.equal(h.reads.length, 2)
    while (performance.now() < elapsed) {
      assert.equal(result, undefined)
      await advance(performance.now() < elapsed - 75 ? 25 : 1)
    }
    assert(result)
    await pending
    assert.equal(result.status, "dispatched")
    assert.equal(result.verification.changedFromBefore, changed)
    assert.equal(h.reads.length, 1 + samples)
    assert.equal(h.writes.length, 1)
    // The initial public observation samples once. Verification polls do not.
    assert.equal(windows, input.readBack ? 2 : 1)
    if (input.readBack) {
      assert.equal(result.observation.observationId, `o${1 + samples}`)
      assert.equal(result.observation.nodes[0].ref, `e${1 + samples}`)
      const next = await h.act({
        actionId: "next",
        observationId: result.observation.observationId,
        action: { type: "activate", target: { ref: result.observation.nodes[0].ref } },
        verify: false,
      })
      assert.equal(next.structuredContent?.status, "dispatched")
    } else {
      assert.equal(result.observation, undefined)
      assert.equal(
        (await h.call("wait", { since: "o1", timeoutMs: 0 })).structuredContent.matched,
        changed,
      )
    }
    await advance(10000)
    assert.equal(h.reads.length, 1 + samples + Number(!input.readBack))
  })
}

for (const [changeAt, readMs, starts, lastStart] of [
  [450, 10, [0, 87, 173, 261, 348, 434], 480],
  [475, 0, [0, 77, 155, 232, 309, 387, 464], 490],
  [475, 5, [0, 80, 160, 240, 320, 400], 485],
  [475, 4, [0, 79, 158, 237, 316, 395], 486],
  [Infinity, 10, [0, 87, 173, 261, 348, 434], 480],
  [Infinity, 100, [0, 175], 390],
]) {
  test(`last read with ${readMs} ms latency and change at ${changeAt} ms shares current refs`, async (t) => {
    const advance = clock(t)
    const sampled = []
    const h = await connect(t, {
      sample: async (i) => {
        const start = performance.now()
        if (i > 1) {
          sampled.push(start)
          if (readMs) await timers.setTimeout(readMs)
        }
        return {
          nodes: [{ ...editor, ref: `field-${i}`, name: start >= changeAt ? "after" : "before" }],
        }
      },
    })
    await h.call("observe")
    let finished
    const pending = h.act({ readBack: true }).then((r) => {
      finished = performance.now()
      return r.structuredContent
    })
    // Wake the regular polls at the observed times, then advance the tail precisely.
    for (const start of starts) {
      await advance(start - performance.now())
      if (readMs) await advance(readMs)
    }
    assert.deepEqual(sampled, starts)
    while (performance.now() < 500) await advance(1)
    const result = await pending
    const changed = Number.isFinite(changeAt)
    assert.equal(result.verification.changedFromBefore, changed)
    assert.equal(result.observation.nodes[0].name, changed ? "after" : "before")
    assert.equal(finished, changed ? sampled.at(-1) + readMs : 500)
    assert.equal(sampled.at(-1), lastStart)
    assert(sampled.length <= starts.length + 1)
    assert(sampled.at(-1) + readMs < 500)
    assert.equal(h.writes.length, 1)
    assert.equal(result.observation.observationId, `o${1 + sampled.length}`)
    const next = await h.act({
      actionId: "next",
      observationId: result.observation.observationId,
      action: { type: "activate", target: { ref: result.observation.nodes[0].ref } },
      verify: false,
    })
    assert.equal(next.structuredContent?.status, "dispatched")
  })
}

test("a late timer cannot start a final read without enough time to finish", async (t) => {
  const advance = clock(t)
  const h = await connect(t)
  await h.call("observe")
  const pending = h.act({ readBack: true })
  await advance()
  for (let i = 0; i < 6; i++) await advance(75)
  await advance(48)
  await advance(2)
  const result = (await pending).structuredContent
  assert.equal(result.verification.changedFromBefore, false)
  assert.equal(result.observation.observationId, "o8")
  assert.equal(h.reads.length, 8)
})

test("a final read that stalls cannot publish older or late refs", async (t) => {
  const advance = clock(t)
  const slow = Promise.withResolvers()
  const h = await connect(t, { sample: (i) => (i === 9 ? slow.promise : {}) })
  await h.call("observe")
  const pending = h.act({ readBack: true })
  await advance()
  for (let i = 0; i < 6; i++) await advance(75)
  while (performance.now() < 500) await advance(1)
  const result = (await pending).structuredContent
  assert.equal(h.reads.length, 9)
  assert.equal(result.verification.changedFromBefore, null)
  assert.equal(result.readBackError, "OBSERVATION_UNAVAILABLE")
  assert.equal(result.observation, undefined)
  const fresh = (await h.call("observe")).structuredContent
  slow.resolve({ geometryVersion: 2 })
  await advance(500)
  const next = await h.act({ actionId: "next", observationId: fresh.observationId, verify: false })
  assert.equal(next.structuredContent?.status, "dispatched")
})

test("the deadline starts at confirmation, includes release and leaves the receipt wait alone", async (t) => {
  const advance = clock(t)
  let budget
  const h = await connect(t, {
    initial: { status: "accepted" },
    wait: (ms) => {
      budget = ms
      return timers.setTimeout(1000)
    },
    release: () => timers.setTimeout(50),
  })
  await h.call("observe")
  let result
  const pending = h.act().then((r) => {
    result = r.structuredContent
  })
  await advance()
  assert.equal(budget, 6500)
  await advance(1000)
  assert.equal(h.reads.length, 1)
  await advance(50)
  assert.deepEqual(h.control, ["take", "release"])
  assert.equal(h.reads.length, 2)
  await advance(449)
  assert.equal(result, undefined)
  await advance(1)
  assert.equal(result.verification.changedFromBefore, false)
  await pending
  assert.equal(h.writes.length, 1)
})

test("a later failed sample preserves the receipt and cannot reuse invalidated refs", async (t) => {
  const advance = clock(t)
  const h = await connect(t, {
    sample: (i) => {
      if (i === 3) throw Error("private sample failure")
    },
  })
  await h.call("observe")
  const pending = h.call("act", verifyWait)
  await advance()
  await advance(75)
  const result = (await pending).structuredContent
  assert.equal(result.status, "dispatched")
  assert.equal(result.readBackError, "OBSERVATION_UNAVAILABLE")
  assert.equal(result.verification.changedFromBefore, null)
  assert.equal(result.observation, undefined)
  assert.doesNotMatch(JSON.stringify(result), /private/)
  assert((await h.act({ actionId: "next", observationId: "o2" })).isError)
  assert.equal(h.reads.length, 3)
  assert.equal(h.writes.length, 1)
})

test("only the completed sequence polls, using the original baseline and current editor refs", async (t) => {
  const advance = clock(t)
  const h = await connect(t, {
    sample: (i) => ({
      nodes: [{ ...editor, ref: `field-${i}`, name: i === 2 || i >= 6 ? "updated" : "initial" }],
    }),
  })
  await h.call("observe")
  const pending = h.act({ ...verifyWait, action: sequence })
  await advance()
  assert.equal(h.reads.length, 4)
  assert.equal(h.writes.length, 3)
  assert.deepEqual(h.control, ["take", "release"])
  assert.equal((await h.call("wait", { actionId })).structuredContent.completedKeys, 3)
  await advance(75)
  await advance(75)
  const result = (await pending).structuredContent
  assert.equal(result.completedKeys, 3)
  assert.equal(result.verification.changedFromBefore, true)
  assert.equal(result.observation.nodes[0].ref, "field-6")
  assert.equal(h.reads.length, 6)
  assert.equal(h.writes.length, 3)
})

for (const reason of ["timeout", "superseded", "disconnect", "close"]) {
  test(`a slow private sample is discarded on ${reason} without publishing refs`, async (t) => {
    const advance = clock(t)
    const slow = Promise.withResolvers()
    const h = await connect(t, { sample: (i) => (i === 3 ? slow.promise : {}) })
    await h.call("observe")
    const pending = h.act({ readBack: true })
    await advance()
    await advance(75)
    assert.equal(h.reads.length, 3)
    let fresh
    if (reason === "timeout") await advance(425)
    if (reason === "superseded") fresh = (await h.call("observe")).structuredContent
    if (reason === "disconnect") await h.call("device", { op: "disconnect" })
    if (reason === "close") await h.peer.close()
    const result = (await pending).structuredContent
    assert.equal(result.status, "dispatched")
    assert.equal(result.readBackError, "OBSERVATION_UNAVAILABLE")
    assert.deepEqual(result.verification, {
      changedFromBefore: null,
      code: "OBSERVATION_UNAVAILABLE",
    })
    assert.equal(result.observation, undefined)
    if (reason === "timeout") fresh = (await h.call("observe")).structuredContent
    slow.resolve({ geometryVersion: 2 })
    await advance(500)
    assert.equal(h.reads.length, fresh ? 4 : 3)
    if (fresh) {
      const next = await h.act({
        actionId: "next",
        observationId: fresh.observationId,
        verify: false,
      })
      assert.equal(next.structuredContent.status, "dispatched")
    }
  })
}

test("loss of the connection or read ownership stops polling between samples", async (t) => {
  const advance = clock(t)
  for (const reason of ["lost", "superseded", "closed"]) {
    const h = await connect(t)
    await h.call("observe")
    const pending = h.act({ readBack: true })
    await advance()
    if (reason === "lost") h.session.connected = false
    if (reason === "superseded") await h.call("observe")
    if (reason === "closed") await h.peer.close()
    await advance(75)
    const r = (await pending).structuredContent
    assert.equal(r.verification.changedFromBefore, null)
    assert.equal(r.observation, undefined)
    assert.equal(h.reads.length, reason === "superseded" ? 3 : 2)
    assert.equal(h.writes.length, 1)
  }
})

test("unconfirmed single actions never sample or replay", async (t) => {
  for (const status of ["rejected", "cancelled", "unknown", "accepted"]) {
    const h = await connect(t, { receipt: { status, code: "ORIGINAL" } })
    await h.call("observe")
    const result = (await h.call("act", verifyWait)).structuredContent
    assert.equal(result.status, status)
    assert.equal(result.code, "ORIGINAL")
    assert.equal(result.verification.code, "DISPATCH_NOT_CONFIRMED")
    assert.equal(result.observation, undefined)
    assert.equal(h.reads.length, 1)
    assert.equal(h.writes.length, 1)
  }
})

test("only text-authorized verification detects a changed ordinary editor value under a fixed label", async (t) => {
  for (const field of ["text", "value"])
    for (const text of [true, false]) {
      const h = await connect(t, {
        text,
        sample: (i) => ({
          nodes: [
            { ...editor, [field]: `hidden-editor-value-${i}` },
            { ...editor, ref: "s", sensitive: true, text: `secret-${i}` },
          ],
        }),
      })
      await h.call("observe")
      const result = await h.act({ verify: { timeoutMs: 0 } })
      assert.equal(result.structuredContent.verification.changedFromBefore, text)
      assert.doesNotMatch(JSON.stringify(result), /hidden-editor-value|secret-|[a-f0-9]{64}/)
      assert.equal(
        (await h.call("wait", { since: "o1", timeoutMs: 0 })).structuredContent.matched,
        false,
      )
    }
})

test("an immediately changed sequence uses three press receipts, two safety reads and one shared final sample when requested", async (t) => {
  for (const mode of [undefined, false, true])
    for (const readBack of [false, true]) {
      const h = await connect(t, {
        sample: (i) => (i > 1 ? { nodes: [{ ...editor, ref: "fresh", name: "updated" }] } : {}),
        initial: { status: "accepted" },
      })
      const desc = (await h.call("describe")).structuredContent
      assert(desc.actions.includes("keyboard.sequence"))
      assert.equal(desc.constraints.maxSequenceKeys, 16)
      await h.call("observe")
      const args = { ...verify, action: sequence, readBack }
      if (mode === undefined) delete args.verify
      else args.verify = mode
      const result = (await h.call("act", args)).structuredContent
      assert.equal(result.completedKeys, 3)
      assert.equal(result.status, "dispatched")
      assert.equal(result.actionId, actionId)
      assert.deepEqual(
        h.writes.map(({ action, observationId }) => ({ action, observationId })),
        sequence.params.keys.map((key, i) => ({
          observationId: `o${i + 1}`,
          action: { type: "keyboard.press", version: "1", params: { key } },
        })),
      )
      assert.deepEqual(
        h.waits,
        h.writes.map((intent) => intent.actionId),
      )
      assert.equal(new Set([...h.waits, actionId]).size, 4)
      assert.deepEqual(h.control, ["take", "release"])
      assert.equal(h.reads.length, 3 + Number(mode || readBack))
      for (const request of h.reads.slice(1, 3))
        assert.deepEqual(request, { surfaceId: "main", include: ["nodes"] })
      assert.equal(result.verification?.changedFromBefore, mode ? true : undefined)
      assert.equal(result.observation?.observationId, readBack ? "o4" : undefined)
      assert.equal((await h.call("wait", { actionId })).structuredContent.completedKeys, 3)
      assert((await h.call("wait", { actionId: h.waits[0] })).isError)
      assert((await h.act({ actionId: "next", observationId: "o3" })).isError)
      if (readBack) {
        assert.equal(result.observation.nodes[0].ref, "fresh")
        assert.equal(
          (await h.act({ actionId: "next", observationId: "o4", verify: false })).structuredContent
            .status,
          "dispatched",
        )
      } else {
        assert((await h.act({ actionId: "next", observationId: "o4" })).isError)
        assert.equal(
          (await h.call("wait", { since: "o1", timeoutMs: 0 })).structuredContent.matched,
          true,
        )
      }
    }
})

test("iOS uses only advertised keys and compares the final observation against the original", async (t) => {
  const h = await connect(t, {
    platform: "ios",
    feature: { constraints: { keys: ["Backspace", "Enter"] } },
    sample: (i) => ({ nodes: [{ ...editor, name: i === 2 ? "transient" : "initial" }] }),
  })
  const desc = (await h.call("describe")).structuredContent
  assert(desc.actions.includes("keyboard.sequence"))
  await h.call("observe")
  assert((await h.act({ action: sequence })).isError)
  const action = { ...sequence, params: { keys: ["Backspace", "Enter"] } }
  const result = (await h.act({ action, verify: { timeoutMs: 0 } })).structuredContent
  assert.equal(result.completedKeys, 2)
  assert.equal(result.verification.changedFromBefore, false)
  assert.equal(h.writes.length, 2)
  assert.equal(h.reads.length, 3)
})

test("incomplete or unavailable evidence cannot erase the receipt or permit replay", async (t) => {
  for (const [sample, code, readBack] of [
    [(i) => ({ truncated: i === 1 }), "NO_BASELINE", false],
    [(i) => ({ truncated: i === 2 }), "INCOMPLETE_TREE", true],
    [(i) => (i === 2 ? { nodes: [] } : {}), "INCOMPLETE_TREE", false],
    [(i) => (i === 2 ? { surfaceId: "other" } : {}), "INCOMPLETE_TREE", false],
    ...[true, false].map((back) => [
      (i) => {
        if (i === 2) throw Error("private-error")
      },
      "OBSERVATION_UNAVAILABLE",
      back,
    ]),
  ]) {
    const h = await connect(t, {
      sample,
      receipt: { ...dispatched, status: "matched", code: "ORIGINAL" },
    })
    await h.call("observe")
    const response = await h.act({ readBack })
    const r = response.structuredContent
    assert.equal(r.status, "matched")
    assert.equal(r.code, "ORIGINAL")
    assert.equal(r.injected, true)
    assert.deepEqual(r.verification, { changedFromBefore: null, code })
    assert.equal(r.readBackError, readBack && code === "OBSERVATION_UNAVAILABLE" ? code : undefined)
    assert.doesNotMatch(JSON.stringify(response), /private-error/)
    assert.equal(h.reads.length, code === "NO_BASELINE" ? 1 : 2)
    assert.equal((await h.act()).content[0].text, "ACTION_ALREADY_SUBMITTED")
    assert.equal(h.writes.length, 1)
  }
})

test("a superseded verification cannot replace a newer observation or report a later change", async (t) => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers()
  const h = await connect(t, {
    sample: async (i) => {
      if (i !== 2) return {}
      started.resolve()
      await release.promise
      return { geometryVersion: 2 }
    },
  })
  await h.call("observe")
  const pending = h.act()
  await started.promise
  const fresh = (await h.call("observe")).structuredContent
  release.resolve()
  const result = (await pending).structuredContent
  assert.equal(result.status, "dispatched")
  assert.equal(result.verification.changedFromBefore, null)
  const next = await h.act({ actionId: "next", observationId: fresh.observationId, verify: false })
  assert.equal(next.structuredContent.status, "dispatched")
})

test("failed or uncertain input stops at the first unconfirmed key with no verification, readBack or retry", async (t) => {
  for (const receipt of [
    stopped,
    ...["rejected", "cancelled", "accepted"].map((status) => ({ status, code: "STOP" })),
  ]) {
    const h = await connect(t, { send: (i) => (i === 1 ? dispatched : receipt), receipt })
    await h.call("observe")
    const r = (await h.act({ action: sequence, readBack: true })).structuredContent
    assert.deepEqual(r.verification, { changedFromBefore: null, code: "DISPATCH_NOT_CONFIRMED" })
    assert.equal(r.status, receipt.status === "accepted" ? "unknown" : receipt.status)
    assert.equal(r.code, receipt.code)
    assert.equal(r.completedKeys, 1)
    const saved = (await h.call("wait", { actionId })).structuredContent
    assert.equal(saved.completedKeys, 1)
    assert.equal(saved.code, receipt.code)
    assert.equal((await h.act()).content[0].text, "ACTION_ALREADY_SUBMITTED")
    assert.equal(h.writes.length, 2)
    assert.equal(h.reads.length, 2)
    assert.deepEqual(h.control, ["take", "release"])
  }
})

test("a lost key receipt or lost control stops the sequence, a failed final sample preserves all three presses", async (t) => {
  for (const failure of ["transport", "control", "sample"]) {
    const h = await connect(t, {
      send: (i) => {
        if (i === 2 && failure === "transport") throw Error("private-error")
        if (i === 2 && failure === "control")
          return { status: "rejected", code: "CONTROL_LOST", injected: false }
        return dispatched
      },
      sample: (i) => {
        if (i === 4) throw Error("private-error")
      },
    })
    await h.call("observe")
    const result = await h.act({ action: sequence, readBack: true })
    const r = result.structuredContent
    assert.equal(r.completedKeys, failure === "sample" ? 3 : 1)
    assert.equal(
      r.status,
      { transport: "unknown", control: "rejected", sample: "dispatched" }[failure],
    )
    assert.equal(r.code, { transport: "CHECK_RECEIPT", control: "CONTROL_LOST" }[failure])
    assert.equal(r.injected, true)
    assert.equal(r.verification.changedFromBefore, null)
    assert.equal(h.writes.length, failure === "sample" ? 3 : 2)
    assert.equal(h.reads.length, failure === "sample" ? 4 : 2)
    assert.doesNotMatch(JSON.stringify(result), /private-error/)
    assert.equal((await h.act({ action: sequence })).content[0].text, "ACTION_ALREADY_SUBMITTED")
  }
})

test("an unsafe or failed intermediate observation prevents further keys", async (t) => {
  for (const [next, code] of [
    [{ nodes: [{ ...editor, focused: false }] }, "NO_FOCUSED_EDITOR"],
    [{ nodes: [{ ...editor, sensitive: true }] }, "NO_FOCUSED_EDITOR"],
    [{ nodes: [editor, { ...editor, ref: "other" }] }, "NO_FOCUSED_EDITOR"],
    [{ nodes: [{ ...editor, id: "different" }] }, "EDITOR_CHANGED"],
    [{ nodes: [{ ...editor, windowId: 27 }] }, "EDITOR_CHANGED"],
    [{ surfaceId: "other" }, "EDITOR_CHANGED"],
    [{ geometryVersion: 3 }, "EDITOR_CHANGED"],
    [{ truncated: true }, "INCOMPLETE_TREE"],
    [{ observationId: "o1" }, "STALE_OBSERVATION"],
    [null, "OBSERVATION_UNAVAILABLE"],
  ]) {
    const h = await connect(t, {
      sample: (i) => {
        if (i === 1) return {}
        if (!next) throw Error("private")
        return next
      },
    })
    await h.call("observe")
    const r = (await h.act({ action: sequence })).structuredContent
    assert.equal(r.code, code)
    assert.equal(r.completedKeys, 1)
    assert.equal(r.verification.changedFromBefore, null)
    assert.equal(h.writes.length, 1)
    assert.equal(h.reads.length, 2)
  }
})

test("cancel reaches the parent while a private read is in flight, and a concurrent write cannot interleave", async (t) => {
  const started = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const h = await connect(t, {
    sample: async (i) => {
      if (i === 2) {
        started.resolve()
        await resume.promise
      }
    },
  })
  await h.call("observe")
  const pending = h.act({ action: sequence })
  await started.promise
  assert.equal((await h.act({ actionId: "concurrent" })).content[0].text, "CONTROL_BUSY")
  assert.equal((await h.call("cancel", { actionId })).structuredContent.status, "accepted")
  resume.resolve()
  const r = (await pending).structuredContent
  assert.equal(r.status, "cancelled")
  assert.equal(r.completedKeys, 1)
  assert.equal(h.writes.length, 1)
  assert.deepEqual(h.control, ["take", "release"])
})

test("sequence requires a current complete observation, editor, text grant, compatible target and valid entire list", async (t) => {
  for (const options of [
    { text: false },
    { platform: "harmony", feature: { actions: [] } },
    { feature: { state: "unsupported" } },
    { feature: { version: "2" } },
    { feature: { constraints: {} } },
    { sample: () => ({ truncated: true }) },
    { sample: () => ({ nodes: [{ ...editor, focused: false }] }) },
    { sample: () => ({ nodes: [{ ...editor, sensitive: true }] }) },
  ]) {
    const h = await connect(t, options)
    const desc = (await h.call("describe")).structuredContent
    if (!options.sample) assert(!desc.actions.includes("keyboard.sequence"))
    await h.call("observe")
    assert((await h.act({ action: sequence })).isError)
    assert.equal(h.control.length, 0)
  }
  const h = await connect(t)
  await h.call("observe")
  for (const action of [
    { ...sequence, version: "2" },
    { ...sequence, params: { ...sequence.params, code: 1 } },
    ...[
      [],
      ["Space"],
      Array(17).fill("Space"),
      ["Space", "Enter"],
      ["Space", 1],
      ["Space", "Other"],
      "Space",
    ].map((keys) => ({ ...sequence, params: { keys } })),
  ])
    assert((await h.act({ action })).isError)
  await h.call("observe")
  assert.equal((await h.act({ action: sequence })).content[0].text, "STALE_OBSERVATION")
  assert.equal(h.control.length, 0)
})
