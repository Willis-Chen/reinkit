import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { DeviceMcp } from "@reinkit/agent"

const node = { sensitive: false, visible: true, enabled: true, bounds: [0, 0, 1, 1] }
const button = { ...node, role: "button", name: "Open", clickable: true }
const field = { ...node, role: "editable", id: "q", editable: true, focused: true }
const tap = { op: "tap", target: { name: "Open" } }
const focus = { op: "wait", until: { editable: true, focused: true } }
const type = { op: "typeText", target: { editable: true }, text: "abc" }
const picture = 'return (await device.observe({include:["image"]})).image'
async function fixture(t, options = {}) {
  const actions = []
  let reads = 0,
    epoch
  const session = {
    connected: true,
    async describe() {
      return {
        controlEpoch: epoch,
        surfaces: [],
        capabilities: {
          "input.touch": { state: "ready", actions: options.touch ?? ["tap"] },
          "ui.observe": { state: "ready", constraints: { nativeCompact: options.nativeCompact } },
          "input.text": {
            state: "ready",
            actions: options.textActions,
            constraints: { imeObservation: options.ime },
          },
          "keyboard.press": options.keyboard?.(),
          "display.snapshot": { state: "ready" },
        },
      }
    },
    async observe(input) {
      options.read?.(input)
      const i = ++reads
      return {
        surfaceId: "main",
        geometryVersion: 1,
        observationId: `o${i}`,
        ...(options.nativeCompact && input.compact !== undefined ? { compact: input.compact } : {}),
        width: 1,
        height: 1,
        truncated: false,
        nodes: [
          { ...button, ref: `b${i}` },
          { ...field, ref: `f${i}` },
        ],
        image: { blobId: "image", mimeType: "image/png" },
        ...(await options.sample?.(i)),
      }
    },
    async readBlob() {
      if (options.png) return Buffer.from(options.png, "base64")
      return Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      )
    },
    async acquireControl() {
      await options.acquire?.()
      epoch = 1
      return { controlEpoch: epoch }
    },
    async releaseControl() {
      epoch = undefined
    },
    async act(input) {
      actions.push(input)
      if (options.revoke) epoch = undefined
      return {
        actionId: input.actionId,
        status: "dispatched",
        ...(await options.send?.(actions.length)),
      }
    },
    async cancel({ actionId }) {
      options.cancel?.(actionId)
      return { actionId, status: "cancelled" }
    },
    async wait({ actionId }) {
      return { actionId, status: "dispatched" }
    },
    async close() {},
  }
  const open = Object.assign(async () => session, {
    platform: options.platform ?? "android",
    profile: options.profile,
    windows: options.windows,
  })
  const peer = new DeviceMcp(
    new Map([
      ["a", open],
      ["b", open],
    ]),
    options.text ?? true,
    { cua: true, ...options.access },
  )
  t.after(() => peer.close())
  let next = 0
  const rpc = async (method, params, id = ++next) =>
    (await peer.receive({ jsonrpc: "2.0", method, params, id })).result
  await rpc("initialize", { protocolVersion: "2025-11-25" })
  await peer.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
  const request = (name, args = {}, id) =>
    rpc("tools/call", { name, arguments: { targetId: "a", ...args } }, id)
  const call = async (...args) => (await request(...args)).structuredContent
  return {
    actions,
    peer,
    request,
    call,
    js: (code, args = {}) => call("js", { code, ...args }),
    steps: (steps, args = {}, id) =>
      call(
        "js",
        {
          code: `const views=[]
        for(const step of ${JSON.stringify(steps)}) {
          const result=await device.step(step)
          views.push(step.op==="observe"||step.op==="wait" ? result : null)
        }
        return views`,
          ...args,
        },
        id,
      ),
    cancel: (requestId) =>
      peer.receive({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } }),
  }
}

test("compact JS views use one public read, preserving coordinates, flags and redactions", async (t) => {
  const h = await fixture(t, {
    sample: () => ({
      nodes: [
        { ...button, ref: "a", checked: false },
        { ...field, ref: "b", parent: "a" },
        { ...button, ref: "x", sensitive: true, name: "secret" },
      ],
    }),
  })
  const first = await h.js("return device.view()")
  assert.equal(first.ok, true)
  assert.equal(first.steps.length, 1)
  const { columns, rows, ...frame } = first.value
  assert.equal(frame.observationId, "o1")
  assert.equal(frame.width, 1)
  assert.equal(rows.length, 2)
  assert.equal(rows[0][columns.indexOf("checked")], false)
  assert.equal(rows[1][columns.indexOf("checked")], null)
  assert.equal(rows[1][columns.indexOf("parent")], "a")
  assert.deepEqual(rows[0][columns.indexOf("bounds")], node.bounds)
  assert(!JSON.stringify(first).includes("secret"))
  const next = await h.js("return device.view({filter:{name:'Open'}})")
  assert.equal(next.value.rows.length, 1)
  assert.equal(next.value.observationId, "o2")
  const image = await h.js("return device.view({include:['image']})")
  assert.equal(image.code, "IMAGE_NOT_GRANTED")
  const granted = await fixture(t, { access: { image: true } })
  const shot = await granted.js("return device.view({include:['image']})")
  assert(shot.value.image)
  assert(!("rows" in shot.value))
})

test("Android native tree mode is per read and follows since, verification and both image samples", async (t) => {
  const reads = []
  const h = await fixture(t, {
    access: { image: true },
    nativeCompact: true,
    read: (r) => reads.push(r.compact),
  })
  assert.equal((await h.call("device", { op: "describe" })).constraints.nativeCompact, true)
  const expanded = await h.call("observe", { compact: false })
  assert.equal(expanded.compact, false)
  const change = await h.call("wait", { since: expanded.observationId, timeoutMs: 0 })
  assert.equal(change.matched, false)
  const original = await h.call("observe", { compact: false })
  const result = await h.call("act", {
    observationId: original.observationId,
    actionId: "test",
    action: { type: "tap", target: { ref: "b3" } },
    verify: { timeoutMs: 0 },
    readBack: true,
  })
  assert.equal(result.verification.changedFromBefore, false)
  assert.equal(result.observation.compact, false)
  const normal = await h.call("observe")
  assert(!("compact" in normal))
  await h.call("observe", { compact: false, include: ["nodes", "image"] })
  assert.deepEqual(reads, [false, false, false, false, undefined, false, false])
  const js = await h.js("return (await device.view({compact:false})).compact")
  assert.equal(js.value, false)
  const batch = await h.steps([{ op: "observe", compact: true }, { op: "observe" }])
  assert.equal(batch.value[0].compact, true)
  assert(!("compact" in batch.value[1]))
  assert.deepEqual(reads.slice(7), [false, true, undefined])
})

test("missing support, non-boolean flags and image-only reads cannot silently switch modes", async (t) => {
  let count = 0
  for (const options of [{}, { platform: "ios", nativeCompact: true }]) {
    const h = await fixture(t, { ...options, access: { image: true }, read: () => count++ })
    assert((await h.request("observe", { compact: false })).isError)
    assert((await h.request("observe", { compact: "false" })).isError)
    assert((await h.request("observe", { include: ["image"], compact: false })).isError)
  }
  assert.equal(count, 0)
})

test("only published Android tree reads sample window metadata in programs", async (t) => {
  let reads = 0
  const windows = async () => {
    reads++
    return { complete: true, windows: [{ type: 1, active: true, windowId: 9 }] }
  }
  const h = await fixture(t, { windows, access: { image: true } })
  const image = await h.js("return device.view({include:['image']})")
  assert(image.value.image)
  assert(!("windowSummary" in image.value))
  assert.equal(reads, 0)
  const plain = await h.js("return device.view()")
  assert.deepEqual(plain.value.windowSummary, {
    application: 1,
    system: 0,
    active: "application",
    keyboardVisible: false,
  })
  assert.equal(reads, 1)
  const batch = await h.steps([tap, { op: "observe" }])
  assert.deepEqual(batch.value[1].windowSummary, plain.value.windowSummary)
  assert.equal(reads, 2)
  const other = await fixture(t, { windows, platform: "ios" })
  assert(!("windowSummary" in (await other.call("observe"))))
  assert.equal(reads, 2)
})

test("selector definitions resolve inside each tool without duplicating action branches", async (t) => {
  for (const readOnly of [false, true]) {
    const h = await fixture(t, { access: { readOnly, image: true }, text: !readOnly })
    const { result } = await h.peer.receive({ jsonrpc: "2.0", id: 42, method: "tools/list" })
    const schema = (name) => result.tools.find((x) => x.name === name).inputSchema
    const selector = schema("observe").properties.filter
    const root = schema("wait")
    assert.deepEqual(root.$defs.selector, selector)
    let count = 0
    JSON.stringify(root, (key, value) => {
      if (key === "$ref") {
        assert(["#/$defs/selector", "#/$defs/scope"].includes(value))
        assert(root.$defs[value.split("/").at(-1)])
        count++
      }
      return value
    })
    assert(count >= 2)
    assert.deepEqual(
      result.tools.map((t) => t.name).sort(),
      readOnly ? ["device", "js", "observe", "wait"] : ["act", "device", "js", "observe", "wait"],
    )
    const ops = schema("device").properties.op.enum
    assert.equal(ops.includes("cancel"), !readOnly)
    assert(ops.includes("describe") && ops.includes("js_reset"))
    const removed = await h.peer.receive({
      jsonrpc: "2.0",
      id: 43,
      method: "tools/call",
      params: { name: "sequence", arguments: { targetId: "a", steps: [tap] } },
    })
    assert.equal(removed.error.code, -32602)
    assert.equal(removed.error.message, "Unknown tool")
    assert.equal(h.actions.length, 0)
  }
})

test("script gestures require the same declared action and latest observation as act", async (t) => {
  const touch = ["tap", "input.longPress", "input.doubleTap", "input.back"]
  const h = await fixture(t, { touch })
  const limited = await fixture(t)
  const profile = await h.call("device", { op: "describe" })
  const press = { type: "longPress", target: { x: 0, y: 0 }, durationMs: 500 }
  for (const action of [press, { type: "doubleTap", target: press.target }, { type: "back" }]) {
    assert(profile.actions.includes(action.type))
    assert(profile.program.jsActions.includes(action.type))
    for (const host of [h, limited]) {
      const { observationId } = await host.call("observe")
      const code = `await device.act(${JSON.stringify({ observationId, action })})`
      const result = await host.js(code)
      if (host === limited) assert.equal(result.code, "UNSUPPORTED_ACTION")
      else {
        assert.equal(result.ok, true)
        assert.equal((await host.js(code)).code, "STALE_OBSERVATION")
      }
    }
  }
  assert.equal(limited.actions.length, 0)
  assert.equal(h.actions.length, 3)
  const { observationId } = await h.call("observe")
  const result = await h.call("act", { observationId, action: press, actionId: "press-once" })
  assert.equal(result.status, "dispatched")
  assert.equal(h.actions.length, 4)
})

test("unsupported Enter preserves the typed prefix and gives recovery guidance without text", async (t) => {
  const h = await fixture(t)
  const result = await h.js(
    'const f={editable:true,focused:true}; await device.typeText(f,"private"); await device.press(f,"Enter")',
  )
  assert.equal(result.code, "UNSUPPORTED_ACTION")
  assert.match(result.hint, /keyboardKeys/)
  assert(!JSON.stringify(result).includes("private"))
  assert.equal(h.actions.length, 1)
  assert.equal(result.steps[0].actionId, h.actions[0].actionId)
})

test("mixed steps refresh every ref, issue separate queryable receipts and return a final view", async (t) => {
  const h = await fixture(t, { send: () => ({ status: "accepted" }) })
  const result = await h.steps([
    tap,
    focus,
    type,
    { op: "wait", until: tap.target },
    tap,
    { op: "observe" },
  ])
  assert.equal(result.ok, true)
  assert.deepEqual(
    h.actions.map((a) => a.observationId),
    ["o1", "o3", "o5"],
  )
  assert.equal(h.actions[2].action.target.ref, "b5")
  assert.equal(result.value.at(-1).observationId, "o6")
  assert.equal(new Set(h.actions.map((a) => a.actionId)).size, 3)
  for (const { actionId } of h.actions)
    assert.equal((await h.call("wait", { actionId })).status, "dispatched")
  assert.equal((await h.steps([{ ...tap, target: { ref: "b6" } }, tap])).ok, false)
  assert.equal(h.actions.length, 3)
})

test("mobile JS gives a new target time to appear and only dispatches the freshly located ref", async (t) => {
  let sent, firstRead
  const h = await fixture(t, {
    send: (i) => {
      if (i === 1) sent = performance.now()
    },
    sample: (i) => {
      if (i === 2) firstRead = performance.now()
      return i < 3 ? {} : { nodes: [{ ...button, name: "Back", ref: "new" }] }
    },
  })
  const r = await h.steps([tap, { op: "tap", target: { name: "Back" } }])
  assert.equal(r.ok, true, r.code)
  assert(firstRead - sent >= 95)
  assert.equal(r.steps.length, 2)
  assert.deepEqual(
    h.actions.map((a) => a.action.target.ref),
    ["b1", "new"],
  )
})

test("repeated named taps refresh once each, including selectors with reordered fields", async (t) => {
  const h = await fixture(t, {
    sample: (i) => (i === 3 ? { nodes: [{ ...field, ref: "f3" }] } : {}),
  })
  const a = { op: "tap", target: { name: "Open", clickable: true } }
  const b = { op: "tap", target: { clickable: true, name: "Open" } }
  const r = await h.steps([a, b, a])
  assert.equal(r.code, "TARGET_NOT_FOUND")
  assert.deepEqual(
    h.actions.map((a) => a.action.target.ref),
    ["b1", "b2"],
  )
  assert.equal(r.lastDispatchedStep, 2)
})

test("repeat tap waits for an unfocused field but resolves a focused field just once", async (t) => {
  const h = await fixture(t, {
    sample: (i) => {
      if (i === 2 || i === 4) return { nodes: [{ ...button, ref: "other" }] }
      return { nodes: [{ ...field, ref: `f${i}`, focused: i > 1 }] }
    },
  })
  const select = { op: "tap", target: { id: "q" } }
  const r = await h.steps([select, select, select])
  assert.equal(r.code, "TARGET_NOT_FOUND")
  assert.equal(r.failedStep, 3)
  assert.deepEqual(
    h.actions.map((a) => a.action.target.ref),
    ["f1", "f3"],
  )
})

test("late focus is sampled before typing without extra script steps or an extra write", async (t) => {
  for (const text of [type, { op: "typeText", text: "abc" }]) {
    const h = await fixture(t, {
      sample: (i) => (i === 2 ? { nodes: [{ ...field, ref: "idle", focused: false }] } : {}),
    })
    const r = await h.steps([tap, text])
    assert.equal(r.ok, true, r.code)
    assert.equal(r.steps.length, 2)
    assert.deepEqual(
      h.actions.map((a) => a.observationId),
      ["o1", "o3"],
    )
  }
})

test("post-tap observe bridges an empty truncated frame and a bare root, never a filter miss", async (t) => {
  const h = await fixture(t, {
    sample: (i) =>
      i === 2
        ? { nodes: [], truncated: true }
        : i === 3
          ? { nodes: [{ ...node, role: "group", ref: "root" }] }
          : {},
  })
  const r = await h.steps([
    tap,
    { op: "observe" },
    tap,
    { op: "observe", filter: { name: "Absent" } },
  ])
  assert.equal(r.ok, true, r.code)
  assert.equal(r.value[1].observationId, "o4")
  assert.equal(r.value[3].observationId, "o6")
  assert.deepEqual(r.value[3].nodes, [])
  assert.equal(h.actions.length, 2)
})

test("after a swipe JS follows moving bounds, ignores ref churn and uses only the last sample", async (t) => {
  for (const next of [
    "return (await device.observe()).observationId",
    'await device.tap({name:"Open"})',
  ]) {
    const h = await fixture(t, {
      touch: ["tap", "swipe"],
      sample: (i) => {
        const y = Math.min(i, 3) * 20
        return {
          width: 300,
          height: 600,
          nodes: [{ ...button, ref: `row${i}`, bounds: [20, y, 200, y + 18] }],
        }
      },
    })
    const r = await h.js(`
      const {observationId}=await device.observe()
      await device.act({observationId,action:{type:"swipe",start:{x:144,y:450},end:{x:144,y:120},durationMs:380}})
      ${next}
    `)
    assert.equal(r.ok, true, r.code)
    assert.equal(r.steps.length, 3)
    assert.equal(r.steps[2].observationId, "o4")
    if (next.startsWith("return")) assert.equal(r.value, "o4")
    else assert.equal(h.actions[1].action.target.ref, "row4")
  }
})

test("automatic pacing cannot turn an ambiguous or truncated target into a later write", async (t) => {
  for (const [code, sample] of [
    [
      "AMBIGUOUS_TARGET",
      {
        nodes: [
          { ...button, name: "Next", ref: "a" },
          { ...button, name: "Next", ref: "b" },
        ],
      },
    ],
    ["INCOMPLETE_TREE", { nodes: [{ ...button, name: "Next", ref: "a" }], truncated: true }],
  ]) {
    const h = await fixture(t, {
      sample: (i) =>
        i === 2 ? sample : i > 2 ? { nodes: [{ ...button, name: "Next", ref: "later" }] } : {},
    })
    const r = await h.steps([tap, { op: "tap", target: { name: "Next" } }])
    assert.equal(r.code, code)
    assert.equal(h.actions.length, 1)
  }
})

test("a missing focus times out with the original error, while explicit wait owns its own timeout", async (t) => {
  let reads = 0
  const h = await fixture(t, {
    sample: (i) => {
      reads++
      return { nodes: [{ ...button, ref: `b${i}` }] }
    },
  })
  const r = await h.steps([tap, { op: "typeText", text: "abc" }, tap])
  assert.equal(r.code, "NO_FOCUSED_EDITOR")
  assert.equal(r.lastDispatchedStep, 1)
  assert.equal(r.failedStep, 2)
  assert(reads > 2)
  const before = reads
  const wait = await h.steps([tap, { op: "wait", until: { name: "Absent" }, timeoutMs: 0 }, tap])
  assert.equal(wait.code, "WAIT_TIMEOUT")
  assert.equal(reads - before, 2)
  assert.equal(h.actions.length, 2)
})

test("cancel during target polling keeps the first receipt and stops before dispatch", async (t) => {
  const sampled = Promise.withResolvers()
  const h = await fixture(t, {
    sample: (i) => {
      if (i === 2) sampled.resolve()
    },
  })
  const result = h.steps([tap, { op: "tap", target: { name: "Pending" } }, tap], {}, "pace")
  await sampled.promise
  await setImmediate()
  await h.cancel("pace")
  const r = await result
  assert.equal(r.code, "CANCELLED")
  assert.equal(r.lastDispatchedStep, 1)
  assert.equal(r.failedStep, 2)
  assert.deepEqual(r.pending, [])
  assert.equal(h.actions.length, 1)
})

test("ambiguity, incomplete data, stale observations, focus changes and unmet conditions stop writes", async (t) => {
  for (const [code, sample, steps] of [
    [
      "AMBIGUOUS_TARGET",
      () => ({
        nodes: [
          { ...button, ref: "a" },
          { ...button, ref: "b" },
        ],
      }),
      [tap],
    ],
    ["INCOMPLETE_TREE", () => ({ truncated: true }), [tap]],
    ["STALE_OBSERVATION", () => ({ observationId: "o1" }), [focus, type]],
    [
      "EDITOR_CHANGED",
      (i) => (i === 2 ? { nodes: [{ ...field, ref: "other", id: "new" }] } : {}),
      [focus, type],
    ],
    [
      "NO_FOCUSED_EDITOR",
      (i) => (i === 2 ? { nodes: [{ ...field, ref: "other", focused: false }] } : {}),
      [focus, type],
    ],
    ["WAIT_TIMEOUT", () => ({}), [{ op: "wait", until: { name: "absent" }, timeoutMs: 0 }, tap]],
  ]) {
    const h = await fixture(t, { sample })
    assert.equal((await h.steps(steps)).code, code)
    assert.equal(h.actions.length, 0)
  }
})
test("rejection, lost control, lost or mismatched receipt: no later steps or retries", async (t) => {
  for (const response of [
    { status: "rejected", code: "DENIED" },
    { status: "unknown" },
    { actionId: "wrong" },
    null,
  ]) {
    const h = await fixture(t, {
      send: (n) => {
        if (n !== 2) return {}
        if (!response) throw Error()
        return response
      },
    })
    const r = await h.steps([tap, tap, tap])
    assert.equal(r.failedStep, 2)
    assert.equal(r.steps[0].status, "dispatched")
    assert.deepEqual(r.pending, response?.status === "rejected" ? [] : [h.actions[1].actionId])
    assert.equal(h.actions.length, 2)
  }
  const h = await fixture(t, { revoke: true })
  assert.equal((await h.steps([tap, tap])).code, "CONTROL_LOST")
  assert.equal(h.actions.length, 1)
})
test("cancel during acquisition fences late dispatch, cancel after send marks pending", async (t) => {
  for (const phase of ["acquire", "send"]) {
    const ready = Promise.withResolvers(),
      resume = Promise.withResolvers()
    const h = await fixture(t, {
      [phase]: () => {
        ready.resolve()
        return resume.promise
      },
    })
    const result = h.steps([tap, tap], {}, "run")
    await ready.promise
    assert.equal((await h.request("device", { op: "reconnect" })).content[0].text, "PROGRAM_BUSY")
    assert.equal((await h.request("device", { op: "js_reset" })).content[0].text, "PROGRAM_BUSY")
    await h.cancel("run")
    const r = await result
    assert.equal(r.code, "CANCELLED")
    assert.deepEqual(
      r.pending,
      h.actions.map((a) => a.actionId),
    )
    resume.resolve()
    await setImmediate()
    assert.equal(h.actions.length, phase === "send" ? 1 : 0)
  }
})
test("JS persistent JSON, loops, conditional writes, fresh observations, stale handles and reset", async (t) => {
  const h = await fixture(t)
  assert.equal(
    (
      await h.js(
        'state.target={name:"Open"}; state.view=await device.observe(); return state.view.nodes.length',
      )
    ).value,
    2,
  )
  assert.equal((await h.js("return !!state.target", { targetId: "b" })).value, false)
  const r = await h.js(
    "if(state.view.nodes.length)for(let i=0;i<2;++i) await device.tap(state.target); return (await device.observe()).observationId",
  )
  assert.equal(r.value, "o4")
  assert.equal(h.actions.length, 2)
  assert.equal(
    (
      await h.js(
        'await device.act({observationId:state.view.observationId,action:{type:"tap",target:{ref:"b1"}}})',
      )
    ).code,
    "STALE_OBSERVATION",
  )
  assert.equal((await h.call("device", { op: "js_reset" })).reset, true)
  assert.equal((await h.js("return Object.keys(state)")).value.length, 0)
  assert.equal((await h.call("wait", { actionId: h.actions[0].actionId })).status, "dispatched")
})
test("JS has no host globals, unauthorized device APIs, dynamic import or background writes", async (t) => {
  const h = await fixture(t)
  const check = await h.js(
    'return [typeof process,typeof require,typeof fetch,typeof setTimeout,typeof device.shell,device.tap.constructor("return typeof process")()]',
  )
  assert.deepEqual(check.value, Array(6).fill("undefined"))
  for (const code of [
    'await import("node:fs")',
    'device.tap({name:"Open"})',
    'await Promise.all([device.tap({name:"Open"}),device.observe()])',
    'try {await device.wait({until:{name:"absent"},timeoutMs:0})}catch{} await device.tap({name:"Open"})',
    'await device.step({op:"device",targetId:"b"})',
    'return "a".repeat(70000)',
    "for(let i=0;i<25;++i) await device.observe()",
  ])
    assert.equal((await h.js(code)).ok, false, code)
  assert.equal((await h.js("while(true){}", { timeoutMs: 200 })).code, "PROGRAM_TIMEOUT")
  assert.equal(h.actions.length, 0)
})
test("JS stops at unknown write, state is committed only on success", async (t) => {
  const h = await fixture(t, { send: () => ({ status: "unknown" }) })
  const r = await h.js(
    'state.n=1; await device.tap({name:"Open"}); await device.tap({name:"Open"})',
  )
  assert.equal(r.failedStep, 1)
  assert.equal(h.actions.length, 1)
  assert.deepEqual(r.pending, [h.actions[0].actionId])
  assert.equal((await h.js("return state.n??0")).value, 0)
})
test("grants apply to device.step and named helpers even after reset", async (t) => {
  const h = await fixture(t, { access: { readOnly: true }, text: false })
  assert.deepEqual((await h.call("device", { op: "describe" })).program.steps, ["observe", "wait"])
  assert.equal((await h.steps([tap])).code, "CONTROL_NOT_GRANTED")
  await h.call("device", { op: "js_reset" })
  assert.equal((await h.js('await device.tap({name:"Open"})')).code, "CONTROL_NOT_GRANTED")
  assert.equal((await h.js(picture)).code, "IMAGE_NOT_GRANTED")
  const c = await fixture(t, { text: false, platform: "ios" })
  assert.equal((await c.steps([type, tap])).code, "TEXT_NOT_GRANTED")
  assert.equal((await c.js('await device.typeText({editable:true},"x")')).code, "TEXT_NOT_GRANTED")
  assert.equal(c.actions.length + h.actions.length, 0)
  const p = await fixture(t, { access: { image: true } })
  const r = await p.request("js", { code: picture })
  assert.equal(r.structuredContent.value.source, "display.snapshot")
  assert.deepEqual(
    r.content.map((b) => b.type),
    ["text", "image"],
  )
})
test("invalid JS step reports its position, no suffix is executed", async (t) => {
  const h = await fixture(t)
  const r = await h.steps([{ op: "tap", target: { ref: "old" } }, tap])
  assert.equal(r.failedStep, 1)
  assert.deepEqual(r.steps, [])
  assert.deepEqual(h.actions, [])
})

test("timed-out acquisition cannot dispatch late, shutdown fences queued JS", async (t) => {
  const resume = Promise.withResolvers()
  const h = await fixture(t, { acquire: () => resume.promise })
  const result = await h.steps([tap, tap], { timeoutMs: 30 })
  assert.equal(result.code, "PROGRAM_TIMEOUT")
  assert.deepEqual(result.pending, [])
  resume.resolve()
  await setImmediate()
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers()
  const running = await fixture(t, {
    sample: async () => {
      ready.resolve()
      await release.promise
    },
  })
  const call = running.js('await device.tap({name:"Open"})')
  await ready.promise
  await running.peer.close()
  release.resolve()
  assert.equal((await call).code, "SESSION_CLOSED")
  await setImmediate()
  assert.equal(h.actions.length + running.actions.length, 0)
})

test("redacted Harmony editors need explicit acceptsText, never expose the value", async (t) => {
  for (const acceptsText of [true, false]) {
    const h = await fixture(t, {
      platform: "harmony",
      sample: (i) => ({
        nodes: [{ ...field, sensitive: true, acceptsText, ref: `h${i}`, name: "hidden" }],
      }),
    })
    const result = await h.steps([{ op: "observe" }, type])
    assert.equal(result.ok, acceptsText)
    assert.doesNotMatch(JSON.stringify(result), /hidden/)
    assert.equal(h.actions.length, Number(acceptsText))
  }
})

test("JS cancel during an unresponsive guest does not block other targets", async (t) => {
  const h = await fixture(t)
  const loop = h.call("js", { code: "while(true){}" }, "loop")
  assert.equal((await h.js("return 5", { targetId: "b" })).value, 5)
  await h.cancel("loop")
  assert.equal((await loop).code, "CANCELLED")
  assert.equal((await h.js("return 6")).value, 6)
})
test("stdio opt-ins are discoverable, request cancellation works and EOF tears down the isolate", async (t) => {
  // No observation, probe or device session is needed to test this transport.
  const server = spawn(
    process.execPath,
    [join(import.meta.dirname, "../dist/server.js"), "--stdio", "--view", "--cua", "fixture"],
    { timeout: 10000 },
  )
  t.after(() => server.kill())
  const closed = once(server, "close")
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
  const send = (method, params, id) =>
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`)
  const receive = async () => JSON.parse((await lines.next()).value).result
  send("initialize", { protocolVersion: "2025-11-25" }, 1)
  await receive()
  send("notifications/initialized", {})
  send("tools/list", {}, 2)
  const tools = (await receive()).tools
  assert.deepEqual(tools.map((t) => t.name).sort(), ["device", "js", "observe", "wait"])
  const call = (id, code) =>
    send("tools/call", { name: "js", arguments: { targetId: "fixture", code } }, id)
  call(3, "state.total=10")
  assert.equal((await receive()).structuredContent.ok, true)
  call(4, "return state.total+1")
  assert.equal((await receive()).structuredContent.value, 11)
  call(5, "while(true){}")
  send("notifications/cancelled", { requestId: 5 })
  assert.equal((await receive()).structuredContent.code, "CANCELLED")
  call(6, "while(true){}")
  server.stdin.end()
  assert.equal((await closed)[0], 0)
})
test("Web profile limits raw actions and prevents stale cross-tab writes", async (t) => {
  const h = await fixture(t, {
    platform: "web",
    profile: () => ({
      image: false,
      actions: [{ type: "activate", json: {} }],
      parse: (raw) => (raw.type === "activate" ? raw : undefined),
    }),
  })
  const program = (await h.call("describe")).program
  assert.deepEqual(program.steps, ["observe", "wait", "activate"])
  assert.deepEqual(program.jsActions, ["activate"])
  assert.equal((await h.steps([tap])).code, "UNSUPPORTED_ACTION")
  const view = await h.call("observe")
  const code = `await device.act({observationId:"${view.observationId}", action:{type:"activate", target:{ref:"b2"}}})`
  assert.equal((await h.js(code, { surfaceId: "other" })).code, "STALE_OBSERVATION")
  assert.equal(h.actions.length, 0)
  assert.equal((await h.js(code)).ok, true)
  assert.equal(h.actions.length, 1)
})

test("large native projections survive MCP, JS, expanded mode and invisible parents", async (t) => {
  const name = "文字😀".repeat(300)
  const nodes = [
    { ...node, ref: "list", name: "List", role: "list" },
    ...Array.from({ length: 3000 }, (_, i) => ({
      ...button,
      name: `row ${i}`,
      ref: `item${i}`,
      parent: "list",
    })),
    { ...button, name: "private", ref: "hidden", visible: false, parent: "list" },
    { ...button, name: "unsafe", ref: "secret", sensitive: true, parent: "list" },
    {
      ...button,
      ref: "tail",
      name,
      description: name,
      text: `${name}!`,
      editable: false,
      parent: "hidden",
    },
  ]
  const h = await fixture(t, { nativeCompact: true, sample: () => ({ nodes }) })
  for (const query of [{}, { compact: false, controlDetails: true }]) {
    const read = await h.request("observe", query)
    const view = JSON.parse(read.content[0].text)
    assert(Buffer.byteLength(read.content[0].text) > 256 * 1024)
    assert.equal(view.nodes.length, 3002)
    assert.equal(view.nodes.at(-1).name, name)
    assert.equal(view.nodes.at(-1).parent, "hidden")
    assert.equal(view.nodes.at(-1).text, query.controlDetails ? `${name}!` : undefined)
    assert(!/private|unsafe/.test(read.content[0].text))
    const js = await h.js(`return device.observe(${JSON.stringify(query)})`)
    assert.equal(js.ok, true, js.code)
    assert.deepEqual(js.value.nodes, view.nodes)
  }
  const tail = await h.js(
    "const v=await device.observe({controlDetails:true});return v.nodes.at(-1)",
  )
  assert.equal(tail.value.ref, "tail")
  const match = await h.call("observe", { filter: { name, within: { name: "List" } } })
  assert.deepEqual(
    match.nodes.map((n) => n.ref),
    ["tail"],
  )
  const hidden = await h.call("observe", { filter: { name, within: { name: "private" } } })
  assert.deepEqual(hidden.nodes, [])
  assert.equal(
    (await h.js('await device.observe();state.value="x".repeat(70000)')).code,
    "OUTPUT_LIMIT",
  )
  assert.equal((await h.js('return "x".repeat(70000)')).code, "OUTPUT_LIMIT")
})

test("Android can return an image and a large visible tree together", async (t) => {
  const name = "字".repeat(700000)
  const h = await fixture(t, {
    access: { image: true },
    sample: () => ({
      nodes: [
        { ...button, name, ref: "long" },
        { ...button, ref: "last" },
      ],
    }),
  })
  const read = await h.request("observe", { include: ["nodes", "image"] })
  assert.equal(read.content[1].type, "image")
  assert.equal(read.structuredContent.nodes[0].name, name)
  assert.equal(JSON.parse(read.content[0].text).nodes.at(-1).ref, "last")
})

test("scoped changes follow hidden links without matching private names", async (t) => {
  const h = await fixture(t, {
    sample: (i) => ({
      nodes: [
        { ...node, role: "group", ref: "root", name: "Item" },
        { ...node, role: "group", ref: "skip", parent: "root", visible: false, name: `hide${i}` },
        { ...button, ref: "inside", parent: "skip", name: i < 3 ? "Old" : "New" },
      ],
    }),
  })
  const scope = { name: "Item" }
  const before = await h.steps([{ op: "observe", scope }])
  const since = before.steps[0].observationId
  const r = await h.steps([{ op: "wait", since, scope, timeoutMs: 1000 }])
  assert.equal(r.ok, true)
  assert.equal(r.value[0].observationId, "o3")
  assert.deepEqual(
    r.value[0].nodes.map((n) => n.name),
    ["Item", "New"],
  )
})

test("bounded non-tree output keeps earlier receipts and suppresses later writes", async (t) => {
  const h = await fixture(t, {
    windows: async () => ({ complete: true, windows: [{ name: "x".repeat(270000) }] }),
  })
  const r = await h.steps([tap, { op: "observe", context: true }, tap])
  assert.equal(r.code, "OUTPUT_LIMIT")
  assert.equal(r.failedStep, 2)
  assert.equal(r.steps[0].actionId, h.actions[0].actionId)
  assert(JSON.stringify(r).length < 1024)
  assert.equal(h.actions.length, 1)
})

const keyboard = () => ({
  state: "ready",
  version: "1",
  actions: ["keyboard.press"],
  constraints: { keys: ["Enter", "Backspace"] },
})
const enter = {
  op: "keyboard.press",
  version: "1",
  target: { editable: true },
  params: { key: "Enter" },
}
const press = 'await device.press({editable:true},"Enter")'
test("device.step and device.press send v1 Enter in the same editor with a fresh observation and queryable ID", async (t) => {
  for (const js of [false, true]) {
    const h = await fixture(t, { keyboard })
    assert((await h.call("device", { op: "describe" })).program.steps.includes(enter.op))
    const r = js
      ? await h.js(
          `await device.tap({name:"Open"}); await device.wait({until:{editable:true,focused:true}}); await device.typeText({editable:true},"Amazon"); ${press}; return await device.observe()`,
        )
      : await h.steps([tap, focus, { ...type, text: "Amazon" }, enter, { op: "observe" }])
    assert.equal(r.ok, true)
    assert.deepEqual(
      h.actions.map((a) => a.observationId),
      ["o1", "o3", "o4"],
    )
    assert.deepEqual(h.actions.at(-1).action, {
      type: "keyboard.press",
      version: "1",
      params: { key: "Enter" },
    })
    const { actionId } = r.steps[3]
    assert.equal((await h.call("wait", { actionId })).status, "dispatched")
    assert.equal((js ? r.value : r.value[4]).observationId, "o5")
  }
})

test("keyboard steps require text, declared v1 keys and valid params before execution", async (t) => {
  for (const [options, code] of [
    [{ keyboard, text: false }, "TEXT_NOT_GRANTED"],
    [{ keyboard, text: false, access: { readOnly: true } }, "CONTROL_NOT_GRANTED"],
    [{}, "UNSUPPORTED_ACTION"],
    [{ keyboard: () => ({ ...keyboard(), version: "2" }) }, "UNSUPPORTED_ACTION"],
    [
      { keyboard: () => ({ ...keyboard(), constraints: { keys: ["Backspace"] } }) },
      "UNSUPPORTED_KEY",
    ],
  ]) {
    const h = await fixture(t, options)
    const result = await h.steps([enter, tap])
    assert.equal(result.code, code)
    assert.equal(result.failedStep, 1)
    assert.equal((await h.js(press)).code, code)
    assert.equal(h.actions.length, 0)
  }
  const h = await fixture(t, { keyboard })
  for (const change of [
    { params: { key: "Power" } },
    { version: "2" },
    { target: { ref: "old" } },
    { params: { key: "Enter", code: 66 } },
  ])
    assert.equal((await h.steps([{ ...enter, ...change }, tap])).ok, false)
  assert.equal(
    (
      await h.js(
        'await device.act({observationId:"o1", action:{type:"keyboard.press",version:"1",params:{key:"Enter"}}})',
      )
    ).code,
    "UNSUPPORTED_ACTION",
  )
  assert.equal(h.actions.length, 0)
})

test("keyboard rechecks capability, unique focus and editor after typing", async (t) => {
  let count = 0
  const revoked = await fixture(t, { keyboard: () => (++count < 2 ? keyboard() : undefined) })
  assert.equal((await revoked.steps([type, enter, tap])).code, "UNSUPPORTED_ACTION")
  assert.equal(revoked.actions.length, 1)
  for (const js of [false, true]) {
    const h = await fixture(t, {
      keyboard,
      sample: (i) => (i === 1 ? {} : { nodes: [{ ...field, id: "other", ref: "e" }] }),
    })
    const result = js
      ? await h.js(
          `await device.typeText({editable:true},"abc"); await device.wait({until:{focused:true}}); ${press}; await device.tap({name:"Open"})`,
        )
      : await h.steps([type, focus, enter, tap])
    assert.equal(result.code, "EDITOR_CHANGED")
    assert.equal(h.actions.length, 1)
  }
  const h = await fixture(t, {
    keyboard,
    sample: () => ({ nodes: [{ ...field, ref: "e", focused: false }] }),
  })
  assert.equal((await h.steps([enter])).code, "NO_FOCUSED_EDITOR")
  assert.equal(h.actions.length, 0)
})

test("cancelling an in-flight JS key keeps its ID pending and suppresses later steps", async (t) => {
  const ready = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const h = await fixture(t, {
    keyboard,
    send: (n) => {
      if (n !== 2) return {}
      ready.resolve()
      return reply.promise
    },
  })
  const result = h.call(
    "js",
    {
      code: `await device.typeText({editable:true},"abc"); ${press}; await device.tap({name:"Open"})`,
    },
    "key",
  )
  await ready.promise
  await h.cancel("key")
  const r = await result
  reply.resolve({})
  await setImmediate()
  assert.equal(r.code, "CANCELLED")
  assert.equal(r.failedStep, 2)
  assert.equal(r.steps[0].status, "dispatched")
  assert.equal(r.steps[1].status, "unknown")
  assert.deepEqual(r.pending, [h.actions[1].actionId])
  assert.equal(h.actions.length, 2)
})

test("a rejected or uncertain key stops later writes, never translates to submit", async (t) => {
  for (const status of ["rejected", "unknown"]) {
    const h = await fixture(t, {
      keyboard,
      send: (n) => (n === 2 ? { status, code: "CHECK_KEY" } : {}),
    })
    const r = await h.steps([type, enter, tap])
    assert.equal(r.failedStep, 2)
    assert.deepEqual(
      h.actions.map((a) => a.action.type),
      ["typeText", "keyboard.press"],
    )
    assert.deepEqual(r.pending, status === "unknown" ? [h.actions[1].actionId] : [])
  }
})

test("scope follows visible ancestors after a reorder and rejects ambiguous descendants", async (t) => {
  const h = await fixture(t, {
    sample: (i) => ({
      nodes: [
        { ...node, ref: "g", id: "store", role: "group", name: "North" },
        { ...node, ref: "n", parent: "g", role: "layout" },
        { ...node, ref: "other", role: "group", name: "South" },
        { ...button, ref: "south", parent: "other" },
        { ...button, ref: `north${i}`, parent: "n" },
        ...(i === 3 ? [{ ...button, ref: "duplicate", parent: "g" }] : []),
      ],
    }),
  })
  const target = { name: "Open", within: { id: "store", name: "North" } }
  const result = await h.steps([
    { op: "wait", until: target },
    { op: "tap", target },
    { op: "tap", target },
  ])
  assert.equal(result.code, "AMBIGUOUS_TARGET")
  assert.equal(result.failedStep, 3)
  assert.equal(h.actions.length, 1)
  assert.equal(h.actions[0].action.target.ref, "north2")
  assert.equal(result.steps[0].observationId, "o1")
  assert.equal(result.value, undefined)
})

test("invalid, cyclic and hidden scopes cannot select an arbitrary button", async (t) => {
  const h = await fixture(t, {
    sample: (i) => ({
      nodes: [
        { ...button, ref: "child", parent: "box" },
        { ...node, ref: "box", name: "Store", parent: "child", sensitive: i === 1 },
      ],
    }),
  })
  for (const target of [
    { within: { name: "Store" } },
    { name: "Open", within: {} },
    { name: "Open", within: { ref: "box" } },
    { name: "Open", within: { name: "Store", within: { name: "Outer" } } },
  ]) {
    assert.equal((await h.steps([{ op: "tap", target }, tap])).code, "INVALID_ARGUMENT")
  }
  for (let i = 0; i < 2; i++) {
    const v = await h.js("await device.tap({name:'Open',within:{name:'Store'}})")
    assert.equal(v.code, "TARGET_NOT_FOUND")
  }
  assert.equal(h.actions.length, 0)
})

test("wait.since accepts a caller-visible digest across private reads only in its own call", async (t) => {
  const h = await fixture(t, {
    sample: (i) => ({
      nodes: [
        { ...button, ref: `b${i}` },
        { ...node, ref: "count", name: String(i) },
      ],
    }),
  })
  const first = await h.call("observe")
  const r = await h.steps([tap, tap, { op: "wait", since: first.observationId }])
  assert.equal(r.ok, true)
  assert.equal(r.value.at(-1).observationId, "o4")
  const stale = await h.steps([{ op: "wait", since: first.observationId }])
  assert.equal(stale.code, "STALE_OBSERVATION")
  const js = await h.js(
    "const v=await device.observe();await device.tap({name:'Open'});return (await device.wait({since:v.observationId})).observationId",
  )
  assert.equal(js.ok, true)
  const replaced = await h.steps([tap, { op: "observe" }, { op: "wait", since: js.value }])
  assert.equal(replaced.code, "STALE_OBSERVATION")
  assert.equal(replaced.failedStep, 3)
})

test("JS returns only selected fields and preserves prior receipts on failure", async (t) => {
  const h = await fixture(t)
  const script =
    'await device.observe(); await device.tap({name:"Open"}); const v=await device.observe();'
  const success = await h.js(`${script}return v.nodes[0].name`)
  assert.equal(success.value, "Open")
  assert.equal(success.steps[2].observationId, "o3")
  assert.equal(success.steps[2].observation, undefined)
  const last = await h.js(`${script}await device.tap({name:"Missing"})`)
  assert.equal(last.code, "TARGET_NOT_FOUND")
  assert.equal(last.steps[1].actionId, h.actions.at(-1).actionId)
  assert.equal(last.steps[2].observationId, "o6")
  assert.equal(last.failedStep, 4)
  assert.equal(last.value, undefined)
})

test("settled program reads ignore rotating refs, reset on tree changes and do not replay", async (t) => {
  const h = await fixture(t, {
    sample: (i) => ({ nodes: [{ ...button, ref: `b${i}`, name: i <= 2 ? "Open" : "Ready" }] }),
  })
  const r = await h.steps([tap, { op: "observe", settleMs: 50 }])
  assert.equal(r.ok, true)
  assert.equal(h.actions.length, 1)
  assert.equal(r.value[1].nodes[0].name, "Ready")
  assert(Number(r.steps[1].observationId.slice(1)) >= 4)
  const v = await h.js("return (await device.observe({settleMs:50})).nodes[0].name")
  assert.equal(v.value, "Ready")
})

test("settle discards missing frames and restarts the quiet window without replaying a tap", async (t) => {
  for (const js of [false, true]) {
    const h = await fixture(t, {
      sample: (i) => (i === 2 ? { nodes: [] } : i === 4 ? { truncated: true } : {}),
    })
    const r = js
      ? await h.js(
          'await device.tap({name:"Open"}); return (await device.observe({settleMs:50})).observationId',
        )
      : await h.steps([tap, { op: "observe", settleMs: 50 }])
    assert.equal(r.ok, true)
    assert.equal(r.steps.length, 2)
    assert.equal(h.actions.length, 1)
    // A complete sample before the gap must not count towards the final quiet period.
    assert(Number(r.steps[1].observationId.slice(1)) >= 6)
    if (js) assert.equal(r.value, r.steps[1].observationId)
  }
})

test("persistent incomplete reads stop the program without another write or a partial result", async (t) => {
  let reads = 0
  const h = await fixture(t, {
    sample: () => ({ truncated: ++reads > 1 }),
  })
  const r = await h.steps([tap, { op: "observe", settleMs: 50 }, tap])
  assert.equal(r.code, "INCOMPLETE_TREE")
  assert.equal(r.failedStep, 2)
  assert.match(r.hint, /without settleMs/)
  assert.equal(r.steps[1].observation, undefined)
  assert.equal(h.actions.length, 1)
  assert.equal(reads, 5)
})

test("cancelling a settling read with a gap never dispatches the next step", async (t) => {
  const gap = Promise.withResolvers()
  const h = await fixture(t, {
    sample: () => {
      gap.resolve()
      return { nodes: [] }
    },
  })
  const pending = h.steps([{ op: "observe", settleMs: 50 }, tap], {}, "gap")
  await gap.promise
  await setImmediate()
  await h.cancel("gap")
  assert.equal((await pending).code, "CANCELLED")
  assert.equal(h.actions.length, 0)
})

test("settle validates before writes, cannot sample images and stops on a continuously changing page", async (t) => {
  const h = await fixture(t, {
    sample: (i) => ({ nodes: [{ ...button, ref: `b${i}`, id: String(i) }] }),
  })
  for (const settleMs of [0, 49, 1001, 80.5, "100"]) {
    const r = await h.steps([{ op: "observe", settleMs }, tap])
    assert.equal(r.code, "INVALID_ARGUMENT")
  }
  const img = await h.steps([{ op: "observe", settleMs: 100, include: ["image"] }, tap])
  assert.equal(img.ok, false)
  const v = await h.steps([{ op: "observe", settleMs: 50 }, tap])
  assert.equal(v.code, "VIEW_UNSTABLE")
  assert.match(v.hint, /without settleMs/)
  assert.equal(h.actions.length, 0)
})

test("invalid calls give operation-specific syntax without reflecting rejected values", async (t) => {
  const h = await fixture(t)
  const selector = { ref: "private-marker" }
  const v = await h.steps([{ op: "observe" }, { op: "tap", target: selector }, tap])
  assert.equal(v.code, "INVALID_ARGUMENT")
  assert.equal(v.failedStep, 2)
  assert.match(v.hint, /within/)
  assert(!JSON.stringify(v).includes(selector.ref))
  const js = await h.js(
    "await device.observe();await device.typeText({ref:'private-marker'},'private-marker')",
  )
  assert.equal(js.failedStep, 2)
  assert.match(js.hint, /device.typeText/)
  assert(!JSON.stringify(js).includes(selector.ref))
  assert.equal(h.actions.length, 0)
})

function itemFrame(i, ready = false) {
  const row = { ...node, role: "group", id: "item-a", name: "Item A", ref: `row${i}` }
  const box = { ...node, ref: `box${i}`, parent: row.ref, role: "layout" }
  return {
    nodes: [
      row,
      box,
      { ...node, ref: `status${i}`, parent: box.ref, name: ready ? "Ready" : "Pending" },
      { ...node, ref: `hidden${i}`, parent: row.ref, name: String(i), visible: false },
      { ...button, ref: `open${i}` },
      { ...node, ref: `clock${i}`, id: "clock", name: `Tick ${i}` },
    ],
  }
}

test("scoped settle restarts on a descendant change and returns the latest filtered clock", async (t) => {
  for (const js of [false, true]) {
    const h = await fixture(t, { sample: (i) => itemFrame(i, i >= 3) })
    const options = { scope: { name: "Item A" }, settleMs: 100, filter: { id: "clock" } }
    const r = js
      ? await h.js(
          `await device.tap({name:"Open"}); return device.observe(${JSON.stringify(options)})`,
        )
      : await h.steps([tap, { op: "observe", ...options }])
    assert.equal(r.ok, true)
    assert.equal(h.actions.length, 1)
    assert.equal(r.steps.length, 2)
    const view = js ? r.value : r.value[1]
    const frame = Number(view.observationId.slice(1))
    // The tap reads frame 1. Frame 3 changes the row, which must settle again.
    assert(frame >= 4)
    assert.deepEqual(
      view.nodes.map((n) => n.name),
      [`Tick ${frame}`],
    )
  }
})

test("scoped wait.since ignores the clock and hidden changes across a private tap read", async (t) => {
  const h = await fixture(t, { sample: (i) => itemFrame(i) })
  const scope = { id: "item-a" }
  const first = await h.steps([{ op: "observe", scope }])
  assert.equal(first.ok, true)
  const since = first.steps[0].observationId
  const r = await h.steps([tap, { op: "wait", since, scope, timeoutMs: 0 }, tap])
  assert.equal(r.code, "WAIT_TIMEOUT")
  assert.equal(r.failedStep, 2)
  assert.equal(h.actions.length, 1)
})

test("JS wait.since sees a nested change outside the original filter and returns the full view", async (t) => {
  const h = await fixture(t, { sample: (i) => itemFrame(i, i >= 4) })
  const r = await h.js(`
    const scope = {role:"group"}
    const first = await device.observe({scope, filter:{name:"Open"}})
    await device.tap({name:"Open"})
    return device.wait({scope, since:first.observationId, timeoutMs:1000})
  `)
  assert.equal(r.ok, true)
  assert.equal(r.value.matched, true)
  assert.equal(r.value.observationId, "o4")
  assert(r.value.nodes.some((n) => n.name === "Ready"))
  assert(r.value.nodes.some((n) => n.name === "Tick 4"))
  assert.equal(h.actions.length, 1)
})

test("wait.since rejects a global or differently scoped baseline before later writes", async (t) => {
  const scope = { name: "Item A" }
  for (const [before, after] of [
    [{}, { scope }],
    [{ scope }, {}],
    [{ scope }, { scope: { id: "clock" } }],
  ]) {
    const h = await fixture(t, { sample: (i) => itemFrame(i) })
    const first = await h.steps([{ op: "observe", ...before }])
    assert.equal(first.ok, true)
    const since = first.steps[0].observationId
    const r = await h.steps([{ op: "wait", since, ...after, timeoutMs: 0 }, tap])
    assert.equal(r.code, "STALE_OBSERVATION")
    assert.equal(h.actions.length, 0)
  }
})

test("a scoped observation requires one visible anchor even if the filter matches one button", async (t) => {
  const scope = { name: "Item A" }
  const anchor = { ...node, ...scope, ref: "row" }
  for (const [code, rows] of [
    ["TARGET_NOT_FOUND", [{ ...anchor, visible: false }]],
    ["AMBIGUOUS_TARGET", [anchor, { ...anchor, ref: "other" }]],
  ]) {
    const h = await fixture(t, {
      sample: () => ({ nodes: [...rows, { ...button, ref: "open" }] }),
    })
    const r = await h.steps([{ op: "observe", scope, filter: tap.target }, tap])
    assert.equal(r.code, code)
    assert.equal(r.failedStep, 1)
    assert.equal(h.actions.length, 0)
  }
})

test("invalid comparison scopes stop JS before the first tap", async (t) => {
  const h = await fixture(t, { access: { image: true } })
  const scope = { name: "Item A" }
  for (const step of [
    { op: "observe", scope: {} },
    { op: "observe", scope: { ref: "row1" } },
    { op: "observe", scope: { ...scope, enabled: true } },
    { op: "observe", scope, include: ["nodes", "image"] },
    { op: "wait", scope, until: tap.target },
  ]) {
    const r = await h.steps([step, tap])
    assert.equal(r.code, "INVALID_ARGUMENT")
    assert.equal(r.failedStep, 1)
  }
  assert.equal(h.actions.length, 0)
})

test("a duplicate button added outside the scope only affects global position hints", async (t) => {
  const h = await fixture(t, {
    sample: (i) => ({
      nodes: [
        { ...node, name: "Item A", ref: "row" },
        { ...button, parent: "row", ref: "inside" },
        ...(i > 1 ? [{ ...button, ref: "outside" }] : []),
      ],
    }),
  })
  const scope = { name: "Item A" }
  const first = await h.steps([{ op: "observe", scope }])
  const r = await h.steps([
    { op: "wait", scope, since: first.steps[0].observationId, timeoutMs: 0 },
  ])
  assert.equal(r.code, "WAIT_TIMEOUT")
})

test("a cycle under the requested anchor cannot become a scoped baseline", async (t) => {
  const h = await fixture(t, {
    sample: () => ({
      nodes: [
        { ...node, ref: "r", name: "Item A", parent: "leaf" },
        { ...button, ref: "leaf", parent: "r" },
      ],
    }),
  })
  const r = await h.steps([{ op: "observe", scope: { name: "Item A" } }, tap])
  assert.equal(r.code, "INCOMPLETE_TREE")
  assert.equal(h.actions.length, 0)
})

test("image-only reads invalidate the editor without reporting loss of focus or authorizing input", async (t) => {
  const h = await fixture(t, { access: { image: true } })
  const edit = (observationId, actionId) => ({
    observationId,
    actionId,
    action: { type: "typeText", text: "safe" },
  })
  await h.call("observe")
  const image = await h.call("observe", { include: ["image"] })
  const denied = await h.request("act", edit(image.observationId, "image"))
  assert.equal(denied.isError, true)
  assert.equal(denied.content[0].text, "EDITOR_NOT_OBSERVED")
  assert.match(denied.structuredContent.hint, /If nodes are allowed/)
  assert.equal(h.actions.length, 0)
  const refreshed = await h.call("wait", {
    until: { focused: true, editable: true, enabled: true },
    timeoutMs: 0,
  })
  assert.equal(
    (await h.call("act", edit(refreshed.observationId, "confirmed"))).status,
    "dispatched",
  )
  assert.equal(h.actions.length, 1)
  const other = await h.call("observe", { filter: { name: "Open" } })
  assert.equal(
    (await h.request("act", edit(other.observationId, "other"))).content[0].text,
    "NO_FOCUSED_EDITOR",
  )
  const restricted = await fixture(t, { text: false, access: { image: true } })
  const snapshot = await restricted.call("observe", { include: ["image"] })
  assert.equal(
    (await restricted.request("act", edit(snapshot.observationId, "forbidden"))).content[0].text,
    "TEXT_NOT_GRANTED",
  )
  assert.equal(restricted.actions.length, 0)
})

test("details and since surface distinct public static text, never private or editable values", async (t) => {
  const label = {
    ...node,
    role: "text",
    name: "Expires",
    description: "Expires",
    editable: false,
    clickable: false,
  }
  const h = await fixture(t, {
    sample: (i) => ({
      nodes: [
        { ...label, ref: "static", text: i < 3 ? "1 day" : "5 days" },
        { ...label, ref: "editor", editable: true, text: `private${i}` },
        { ...label, ref: "hidden", visible: false, text: `private${i}` },
        { ...label, ref: "redacted", sensitive: true, text: `private${i}` },
        { ...label, ref: "unspecified", editable: undefined, text: `private${i}` },
        { ...label, ref: "other", role: "group", text: `private${i}` },
        { ...label, ref: "duplicate", text: label.name },
      ],
    }),
  })
  const plain = await h.call("observe")
  assert(plain.nodes.every((n) => !("text" in n)))
  const first = await h.call("observe", { controlDetails: true })
  assert.equal(first.nodes[0].text, "1 day")
  assert(first.nodes.slice(1).every((n) => !("text" in n)))
  const changed = await h.call("wait", { since: first.observationId, timeoutMs: 0 })
  assert.equal(changed.matched, true)
  const next = await h.call("observe", { controlDetails: true })
  assert.equal(next.nodes[0].text, "5 days")
  const stable = await h.call("wait", { since: next.observationId, timeoutMs: 0 })
  assert.equal(stable.code, "WAIT_TIMEOUT")
  assert(!JSON.stringify([plain, first, changed, next, stable]).includes("private"))
})

const peerButton = { name: "Open", sibling: { name: "North" } }
const row = { ...node, ref: "row", role: "group", windowId: 1, longClickable: true }
const title = { ...node, ref: "title", name: "North", parent: "row", windowId: 1 }
const openNorth = { ...button, ref: "open", parent: "row", windowId: 1 }

test("only a direct public sibling qualifies, including after row reorder", async (t) => {
  const h = await fixture(t, {
    sample: (i) => {
      const rows = [
        [row, title, { ...openNorth, ref: `n${i}` }],
        [
          { ...row, ref: "b", longClickable: false },
          { ...title, ref: "s", name: "South", parent: "b" },
          { ...openNorth, ref: "other", parent: "b" },
        ],
      ]
      return { nodes: (i % 2 ? rows : rows.reverse()).flat() }
    },
  })
  const v = await h.call("observe", { filter: { longClickable: true } })
  assert.deepEqual(
    v.nodes.map((n) => [n.ref, n.longClickable]),
    [["row", true]],
  )
  const within = await h.call("observe", { filter: { name: "Open", within: { name: "North" } } })
  assert.deepEqual(within.nodes, [])
  const q = await h.steps([
    { op: "wait", until: peerButton },
    { op: "tap", target: peerButton },
  ])
  assert.equal(q.ok, true)
  assert.equal(q.value[0].nodes[0].windowId, undefined)
  assert.equal(h.actions[0].action.target.ref, "n4")
  assert.equal((await h.js('await device.tap({name:"Open",sibling:{name:"North"}})')).ok, true)
  assert.equal(h.actions[1].action.target.ref, "n5")
})

test("sibling selectors stop on missing, private, ambiguous, cross-window or invalid rows", async (t) => {
  for (const nodes of [
    [row, openNorth],
    [row, title],
    [title, openNorth],
    [{ ...row, sensitive: true }, title, openNorth],
    [row, { ...title, visible: false }, openNorth],
    [row, { ...title, sensitive: true }, openNorth],
    [row, title, { ...title, ref: "repeat" }, openNorth],
    [row, title, openNorth, { ...openNorth, ref: "repeat" }],
    [row, title, { ...openNorth, windowId: 2 }],
    [{ ...row, parent: "title" }, title, openNorth],
    [row, title, { ...openNorth, ref: "title" }],
    [row, title, { ...node, parent: "row", ref: "nest" }, { ...openNorth, parent: "nest" }],
  ]) {
    const h = await fixture(t, { sample: () => ({ nodes }) })
    assert.equal((await h.steps([{ op: "tap", target: peerButton }])).ok, false)
    assert.equal(h.actions.length, 0)
  }
  const h = await fixture(t, { sample: () => ({ nodes: [row, openNorth] }) })
  const absent = await h.request("wait", { gone: peerButton, timeoutMs: 0 })
  assert.equal(absent.content[0].text, "TARGET_NOT_FOUND")
  for (const target of [
    { sibling: { name: "North" } },
    { ...peerButton, within: { name: "group" } },
    { name: "Open", sibling: { name: " " } },
    { name: "Open", sibling: { ref: "a" } },
  ]) {
    assert.equal((await h.steps([{ op: "tap", target }, tap])).code, "INVALID_ARGUMENT")
  }
  assert.equal(h.actions.length, 0)
})

test("remainingSteps lets JS save a verified checkpoint without repeating writes", async (t) => {
  const h = await fixture(t)
  const split = await h.js(`
    while(device.remainingSteps>=3) {
      await device.observe()
      await device.tap({name:"Open"})
      await device.wait({until:{name:"Open"}})
      state.position=(state.position??0)+1
    }
    return device.remainingSteps`)
  assert.equal(split.ok, true)
  assert.equal(split.value, 0)
  assert.equal(split.steps.length, 24)
  const after = await h.js("await device.observe();return [state.position,device.remainingSteps]")
  assert.deepEqual(after.value, [8, 23])
  assert.equal(h.actions.length, 8)
  assert.equal((await h.js("device.remainingSteps=99")).code, "SCRIPT_ERROR")
  const overflow = await h.js("state.position=99;for(let i=0;i<25;i++)await device.observe()")
  assert.equal(overflow.code, "STEP_LIMIT")
  assert.equal(overflow.failedStep, 25)
  assert.match(overflow.hint, /not saved/)
  assert.deepEqual((await h.js("return [state.position,device.remainingSteps]")).value, [8, 24])
  assert.equal(h.actions.length, 8)
})

test("containing selects a visible ancestor, never the label or an arbitrary match", async (t) => {
  const menu = { ...openNorth, ref: "menu", name: "", parent: undefined }
  const group = { ...node, windowId: 1, ref: "container", parent: "menu" }
  const label = { ...title, parent: "container", clickable: false }
  const target = { clickable: true, containing: { name: "North" } }
  const h = await fixture(t, {
    sample: (i) => ({
      nodes: [
        { ...menu, ref: `row${i}` },
        { ...group, parent: `row${i}` },
        label,
        { ...button, ref: "unrelated" },
      ],
    }),
  })
  const q = await h.steps([
    { op: "wait", until: target },
    { op: "tap", target },
  ])
  assert.equal(q.ok, true)
  assert.deepEqual(
    q.value[0].nodes.map((n) => n.ref),
    ["row1"],
  )
  assert.equal(h.actions[0].action.target.ref, "row2")
  for (const [nodes, code, truncated = false] of [
    [[menu, { ...group, clickable: true }, label], "AMBIGUOUS_TARGET"],
    [[menu, group, label, { ...title, ref: "repeat" }], "AMBIGUOUS_TARGET"],
    [[menu, group, { ...label, sensitive: true }], "TARGET_NOT_FOUND"],
    [[menu, { ...group, visible: false }, label], "INCOMPLETE_TREE"],
    [[{ ...menu, windowId: 2 }, group, label], "INCOMPLETE_TREE"],
    [[{ ...menu, parent: "container" }, group, label], "INCOMPLETE_TREE"],
    [[menu, group, label], "INCOMPLETE_TREE", true],
    [[{ ...menu, clickable: false }, group, { ...label, clickable: true }], "TARGET_NOT_FOUND"],
  ]) {
    const bad = await fixture(t, { sample: () => ({ nodes, truncated }) })
    const result = await bad.steps([{ op: "tap", target }])
    assert.equal(result.code, code)
    assert.equal(bad.actions.length, 0)
  }
  for (const extra of [
    { within: { name: "menu" } },
    { sibling: { name: "other" } },
    { containing: { name: "North", id: "x" } },
  ]) {
    assert.equal(
      (await h.steps([{ op: "tap", target: { ...target, ...extra } }, tap])).code,
      "INVALID_ARGUMENT",
    )
  }
  assert.equal(h.actions.length, 1)
})

test("a timed out wait invalidates the previous reference and suggests a new read", async (t) => {
  const h = await fixture(t)
  const first = await h.call("observe")
  const result = await h.js('await device.wait({until:{name:"missing"},timeoutMs:0})')
  assert.equal(result.code, "WAIT_TIMEOUT")
  assert.match(result.hint, /previous observation/)
  const act = await h.request("act", {
    observationId: first.observationId,
    actionId: "expired",
    action: { type: "tap", target: { ref: first.nodes[0].ref } },
  })
  assert.equal(act.content[0].text, "STALE_OBSERVATION")
  assert.equal(h.actions.length, 0)
})

test("Android can insert once from a bound IME without exposing its identity or requiring an AX editor", async (t) => {
  const reads = []
  const h = await fixture(t, {
    ime: true,
    access: { image: true },
    read: (r) => reads.push(r.include),
    sample: () => ({
      imeConnectionId: "private-id",
      nodes: [{ ...button, ref: "b" }],
      truncated: true,
    }),
  })
  for (const image of [true, false]) {
    const v = await h.call("observe", image ? { include: ["image"] } : {})
    assert.equal(v.imeReady, true)
    assert.equal(JSON.stringify(v).includes("private-id"), false)
    assert.equal(v.nodes === undefined, image)
    const result = await h.call("act", {
      observationId: v.observationId,
      actionId: `write${image}`,
      action: { type: "typeText", text: "abc" },
    })
    assert.equal(result.status, "dispatched")
  }
  assert.equal(h.actions.length, 2)
  assert.deepEqual(h.actions[0].action, { type: "typeText", text: "abc" })
  assert.deepEqual(reads, [
    ["nodes", "image", "ime"],
    ["nodes", "ime"],
    ["nodes", "ime"],
  ])
})
test("An IME connection does not authorize replacing, clearing, submitting or pressing a key", async (t) => {
  const h = await fixture(t, {
    ime: true,
    access: { image: true },
    sample: () => ({ imeConnectionId: "a" }),
  })
  for (const action of [
    { type: "replaceText", text: "abc" },
    { type: "clearText" },
    { type: "submit" },
    { type: "keyboard.press", version: "1", params: { key: "Enter" } },
  ]) {
    const v = await h.call("observe", { include: ["image"] })
    assert.equal(v.imeReady, true)
    const r = await h.request("act", {
      observationId: v.observationId,
      actionId: action.type,
      action,
    })
    assert.equal(r.content[0].text, "EDITOR_NOT_OBSERVED")
  }
  assert.equal(h.actions.length, 0)
})
test("No implicit IME grant through filters, conflicting focus, sensitive fields, lack of permission or legacy runtimes", async (t) => {
  for (const [opts, nodes, query] of [
    [
      {},
      [
        { ...button, ref: "b" },
        { ...field, ref: "f" },
      ],
      { filter: { name: "Open" } },
    ],
    [
      {},
      [
        { ...field, ref: "a" },
        { ...field, ref: "b" },
      ],
      {},
    ],
    [{}, [{ ...field, ref: "a", sensitive: true }], {}],
    [{}, [{ ...field, ref: "a", enabled: false }], {}],
    [{ text: false }, [], {}],
    [{ ime: false }, [], {}],
    [{ platform: "ios" }, [], {}],
  ]) {
    const h = await fixture(t, {
      ime: true,
      ...opts,
      sample: () => ({ nodes, imeConnectionId: "hidden" }),
    })
    const v = await h.call("observe", query)
    assert.equal(v.imeReady, undefined)
    const r = await h.request("act", {
      observationId: v.observationId,
      actionId: "wrong",
      action: { type: "typeText", text: "abc" },
    })
    assert.equal(r.isError, true)
    assert.equal(h.actions.length, 0)
  }
})
test("An editor switch during an Android image capture invalidates the whole observation", async (t) => {
  const h = await fixture(t, {
    ime: true,
    access: { image: true },
    sample: (i) => ({ imeConnectionId: `connection${i}` }),
  })
  const v = await h.call("observe", { include: ["image"] })
  assert.equal(v.actionable, false)
  assert.equal(v.code, "UI_CHANGED")
  assert.equal(v.imeReady, undefined)
  assert.equal(h.actions.length, 0)
})

const cursorType = { op: "typeText", text: "plain" }
const cursorKey = { op: "keyboard.press", version: "1", params: { key: "Enter" } }
const movingField = (i) => ({
  ...field,
  ref: `f${i}`,
  package: "org.test",
  windowId: 17,
  bounds: [0, 0, 30 + i, 40],
})

test("cursor uses one exposed frame once, then refreshes after writing across relayout", async (t) => {
  for (const js of [true, false]) {
    const h = await fixture(t, { keyboard, sample: (i) => ({ nodes: [movingField(i)] }) })
    const result = js
      ? await h.js(
          'await device.view(); await device.typeText("plain"); await device.press("Enter")',
        )
      : await h.steps([{ op: "observe" }, cursorType, cursorKey])
    assert.equal(result.ok, true, result.code)
    assert.deepEqual(
      h.actions.map((x) => x.observationId),
      ["o1", "o2"],
    )
    const targeted = await h.steps([type, enter])
    assert.equal(targeted.ok, true, targeted.code)
  }
})

test("changed window, identity or ambiguous relayout stops the key after typing", async (t) => {
  for (const nodes of [
    (i) => [{ ...movingField(i), windowId: i }],
    (i) => [{ ...movingField(i), package: `app${i}` }],
    (i) => [{ ...movingField(i), id: `q${i}` }],
    (i) => [{ ...movingField(i), id: undefined }],
    (i) => [movingField(i), { ...movingField(8), focused: false }],
  ]) {
    const h = await fixture(t, { keyboard, sample: (i) => ({ nodes: nodes(i) }) })
    const r = await h.steps([cursorType, cursorKey])
    assert.equal(r.code, "EDITOR_CHANGED")
    assert.equal(r.lastDispatchedStep, 1)
    assert.equal(h.actions.length, 1)
    assert.equal(r.readError, undefined)
  }
})

test("a partial Android tree can expose a cursor but cannot prove selector uniqueness", async (t) => {
  const h = await fixture(t, {
    keyboard,
    textActions: ["ui.setText"],
    sample: () => ({ truncated: true }),
  })
  const r = await h.js('await device.replaceText("test");await device.press("Enter")')
  assert.equal(r.ok, true, r.code)
  for (const step of [type, enter, tap])
    assert.equal((await h.steps([step])).code, "INCOMPLETE_TREE")
  assert.deepEqual(
    h.actions.map((x) => x.action.type),
    ["ui.setText", "keyboard.press"],
  )
  const missing = await fixture(t)
  assert.equal(
    (await missing.steps([{ op: "replaceText", text: "new" }, tap])).code,
    "UNSUPPORTED_ACTION",
  )
  assert.equal(missing.actions.length, 0)
})

test("bound Android connection permits insertion only and stays private", async (t) => {
  const h = await fixture(t, {
    keyboard,
    ime: true,
    textActions: ["ui.setText"],
    sample: (i) => ({
      truncated: true,
      nodes: [{ ...button, ref: `b${i}` }],
      imeConnectionId: `private-${i}`,
    }),
  })
  const r = await h.js(
    'await device.observe();await device.typeText("plain");await device.typeText("more")',
  )
  assert.equal(r.code, "EDITOR_CHANGED")
  assert.equal(r.lastDispatchedStep, 2)
  assert.equal(JSON.stringify(r).includes("private-"), false)
  assert.equal((await h.steps([cursorKey])).code, "NO_FOCUSED_EDITOR")
  assert.equal((await h.js('await device.replaceText("all")')).code, "NO_FOCUSED_EDITOR")
  assert.deepEqual(
    h.actions.map((x) => x.observationId),
    ["o1"],
  )
  for (const options of [
    { text: false },
    {
      sample: () => ({
        nodes: [{ ...field, sensitive: true, ref: "f" }],
        imeConnectionId: "private",
      }),
    },
  ]) {
    const no = await fixture(t, { ime: true, ...options })
    assert.equal((await no.steps([cursorType])).ok, false)
    assert.equal(no.actions.length, 0)
  }
})

test("read failure reports the dispatched prefix without retry", async (t) => {
  const h = await fixture(t, { sample: (i) => ({ truncated: i > 1 }) })
  const r = await h.steps([tap, { op: "observe", settleMs: 50 }, tap])
  assert.equal(r.readError, "INCOMPLETE_TREE")
  assert.equal(r.lastDispatchedStep, 1)
  assert.equal(r.failedStep, 2)
  assert.equal(r.steps[0].status, "dispatched")
  assert.equal(h.actions.length, 1)
})

test("mobile CUA device routes authorized operations without granting new control", async (t) => {
  const h = await fixture(t)
  const profile = await h.call("device", { op: "describe" })
  for (const op of ["cancel", "describe", "js_reset"]) assert(profile.deviceOps.includes(op))
  assert.equal((await h.request("device", { op: "describe", actionId: "x" })).isError, true)
  assert.equal((await h.request("device", { op: "cancel" })).isError, true)
  const ro = await fixture(t, { access: { readOnly: true }, text: false })
  assert.equal((await ro.request("device", { op: "cancel", actionId: "x" })).isError, true)
  assert.equal(
    (await ro.request("device", { op: "cancel" })).content[0].text,
    "CONTROL_NOT_GRANTED",
  )
  const plain = await fixture(t, { access: { cua: false } })
  const { result } = await plain.peer.receive({ jsonrpc: "2.0", method: "tools/list", id: 51 })
  assert.deepEqual(result.tools.map((x) => x.name).sort(), [
    "act",
    "cancel",
    "describe",
    "device",
    "observe",
    "wait",
  ])
  assert.equal((await plain.request("device", { op: "js_reset" })).isError, true)
  assert.equal((await plain.call("describe")).program, undefined)
})
test("device cancel uses the same target ledger as wait and survives a JS state reset", async (t) => {
  const seen = []
  const h = await fixture(t, { cancel: (id) => seen.push(id) })
  const write = await h.js('state.n=1; await device.tap({name:"Open"})')
  const { actionId } = write.steps[0]
  assert.equal((await h.call("device", { op: "js_reset" })).reset, true)
  assert.equal((await h.call("wait", { actionId })).status, "dispatched")
  assert.equal(
    (await h.request("device", { op: "cancel", actionId, targetId: "b" })).content[0].text,
    "ACTION_UNKNOWN",
  )
  assert.equal(
    (await h.request("device", { op: "cancel", actionId: "unseen" })).content[0].text,
    "ACTION_UNKNOWN",
  )
  assert.deepEqual(seen, [])
  assert.equal((await h.call("device", { op: "cancel", actionId })).actionId, actionId)
  assert.deepEqual(seen, [actionId])
  assert.equal(h.actions.length, 1)
})

test("JS and act give gesture corrections without echo, then accept a swipe and read its result", async (t) => {
  const h = await fixture(t, {
    touch: ["tap", "swipe"],
    sample: () => ({ width: 300, height: 600 }),
  })
  const profile = await h.call("device", { op: "describe" })
  assert(profile.program.jsActions.includes("scroll"))
  for (const [type, hint] of [
    ["swipe", /start:.*end:.*durationMs/],
    ["scroll", /forward.*backward/],
  ]) {
    const { observationId } = await h.call("observe")
    const input = { observationId, action: { type, direction: "private-marker" } }
    const r = await h.js(`await device.act(${JSON.stringify(input)})`)
    assert.equal(r.code, "INVALID_ARGUMENT")
    assert.match(r.hint, hint)
    assert(!JSON.stringify(r).includes("private-marker"))
    const s = await h.request("act", { ...input, actionId: `bad-${type}` })
    assert.equal(s.isError, true)
    assert.match(s.structuredContent.hint, hint)
    assert(!JSON.stringify(s).includes("private-marker"))
  }
  assert.equal(h.actions.length, 0)
  const r = await h.js(`const {observationId}=await device.observe()
    await device.act({observationId,action:{type:"swipe",start:{x:144,y:450},end:{x:144,y:120},durationMs:380}})
    return (await device.observe()).nodes[0].name`)
  assert.equal(r.value, "Open")
  assert.equal(h.actions.length, 1)
  const { observationId } = await h.call("observe")
  const out = await h.call("act", {
    observationId,
    actionId: "with-read",
    action: { type: "tap", target: { x: 1, y: 1 } },
    readBack: true,
  })
  assert.equal(out.observation.nodes[0].name, "Open")
  assert.equal(h.actions.length, 2)
})

test("brief JS returns the script value and only the last usable observation, keeping receipts for clients", async (t) => {
  const h = await fixture(t, { access: { brief: true } })
  const r = await h.request("js", {
    code: 'await device.tap({name:"Open"}); const v=await device.observe(); return v.nodes.length',
  })
  const summary = JSON.parse(r.content[0].text)
  assert.deepEqual(summary, {
    targetId: "a",
    ok: true,
    ops: ["tap", "observe"],
    observationId: "o2",
    value: 2,
  })
  assert.deepEqual(r.structuredContent, summary)
  const steps = r._meta["reinkit/steps"]
  assert.equal(steps[0].actionId, h.actions[0].actionId)
  assert.equal(steps[1].observationId, "o2")
  assert(!r.content[0].text.includes(steps[0].actionId))
  const view = await h.js("return device.observe()")
  assert.equal(view.value.observationId, "o3")
  assert(!("observationId" in view))
  const written = await h.js('await device.observe(); await device.tap({name:"Open"})')
  assert.deepEqual(written.ops, ["observe", "tap"])
  assert(!("observationId" in written))
  const single = await h.call("observe")
  assert.equal(single.observationId, "o6")
  const fail = await h.request("js", {
    code: 'await device.tap({name:"Open"}); await device.step({op:"invalid"})',
  })
  assert.equal(fail.structuredContent.failedStep, 2)
  assert.equal(fail.structuredContent.steps[0].actionId, h.actions[2].actionId)
  assert.equal(fail._meta, undefined)
})
test("brief mobile images use text and PNG blocks together for both observe and JS", async (t) => {
  const h = await fixture(t, { access: { brief: true, image: true } })
  const direct = await h.request("observe", { include: ["image"] })
  const r = await h.request("js", { code: picture })
  for (const out of [direct, r]) {
    assert.equal(out.structuredContent, undefined)
    assert.deepEqual(
      out.content.map((x) => x.type),
      ["text", "image"],
    )
    assert.equal(out.content[1].mimeType, "image/png")
    assert(out.content[1].data)
    const data = JSON.parse(out.content[0].text)
    assert.equal((data.value ?? data.image).source, "display.snapshot")
    assert.equal(data.image.space, "image")
    assert.equal(data.image.observationId, data.observationId)
    assert.equal(data.image.actionable, true)
  }
  assert.equal(r._meta["reinkit/steps"][0].op, "observe")
})
test("a rejected stale selector is rechecked once without replaying or continuing", async (t) => {
  for (const [nodes, count] of [
    [[{ ...button, ref: "new", clickable: false }], 1],
    [[{ ...button, name: "Other", ref: "other" }], 0],
    [
      [
        { ...button, ref: "x" },
        { ...button, ref: "y" },
      ],
      2,
    ],
  ]) {
    let reads = 0
    const h = await fixture(t, {
      access: { brief: true },
      read: () => reads++,
      sample: (i) => (i === 2 ? { nodes } : {}),
      send: () => ({ status: "rejected", code: "STALE_NODE" }),
    })
    const result = await h.steps([tap, tap])
    assert.equal(result.code, "STALE_NODE")
    assert.equal(result.failedStep, 1)
    assert.deepEqual(result.pending, [])
    assert.equal(result.steps[0].actionId, h.actions[0].actionId)
    assert.deepEqual(result.steps[0].recheck, {
      observationId: "o2",
      matches: count,
      ...(count === 1 ? { ref: "new", enabled: true, clickable: false } : {}),
    })
    assert.equal(reads, 2)
    assert.equal(h.actions.length, 1)
  }
})
test("stale recovery does not alter raw coordinates, raw refs, text, unknown receipts or incomplete observations", async (t) => {
  for (const [code, response, n] of [
    [
      'const v=await device.observe();await device.act({observationId:v.observationId,action:{type:"tap",target:{x:0,y:0}}})',
      {},
      1,
    ],
    [
      'const v=await device.observe();await device.act({observationId:v.observationId,action:{type:"tap",target:{ref:"b1"}}})',
      {},
      1,
    ],
    ['await device.typeText("a")', {}, 1],
    ['await device.tap({name:"Open"})', { status: "unknown" }, 1],
    ['await device.tap({name:"Open"})', { injected: true }, 1],
    ['await device.tap({name:"Open"})', {}, 2],
  ]) {
    let reads = 0
    const h = await fixture(t, {
      read: () => reads++,
      sample: (i) => (i === 2 ? { truncated: true } : {}),
      send: () => ({ status: "rejected", code: "STALE_NODE", ...response }),
    })
    const result = await h.js(code)
    assert.equal(result.code, "STALE_NODE")
    assert.equal(result.steps.at(-1).recheck, undefined)
    assert.equal(reads, n)
    assert.equal(h.actions.length, 1)
    assert.deepEqual(result.pending, response.status === "unknown" ? [h.actions[0].actionId] : [])
  }
})
test("clickable false alone does not reject an enabled selector tap", async (t) => {
  const h = await fixture(t, {
    sample: () => ({ nodes: [{ ...button, clickable: false, ref: "b" }] }),
  })
  const r = await h.steps([tap])
  assert.equal(r.ok, true)
  assert.equal(h.actions[0].action.target.ref, "b")
})

test("brief CUA maps a cropped PNG once, even if JS discards the frame", async (t) => {
  const h = await fixture(t, {
    access: { image: true, brief: true },
    // A 4 by 8 PNG over an 8 by 16 screen.
    png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAICAYAAADeM14FAAAAIUlEQVR4AV3BwREAMAiAMMr+O1ufHsmbxSEhISEhISHxARjQBAxrGGegAAAAAElFTkSuQmCC",
    sample: () => ({ width: 8, height: 16 }),
  })
  const shot = await h.request("js", {
    code: 'await device.observe({include:["image"],region:{x:2,y:4,width:4,height:8}});return 1',
  })
  const { image, value } = JSON.parse(shot.content[0].text)
  assert.equal(value, 1)
  assert.equal(image.actionable, true)
  assert.deepEqual([image.width, image.height], [2, 4])
  assert.deepEqual(image.region, { x: 2, y: 4, width: 4, height: 8 })
  const { observationId, space } = image
  const action = { type: "tap", target: { x: 1, y: 3 } }
  const r = await h.js(`return device.act(${JSON.stringify({ observationId, space, action })})`)
  assert.equal(r.ok, true)
  assert.deepEqual(h.actions[0].action.target, { x: 4, y: 10 })
  const retry = await h.request("act", { actionId: "late", observationId, space, action })
  assert.equal(retry.content[0].text, "STALE_OBSERVATION")
  assert.equal(h.actions.length, 1)
})
test("a later read cannot lend its ID to an earlier PNG", async (t) => {
  const h = await fixture(t, { access: { image: true, brief: true } })
  const r = await h.request("js", {
    code: 'await device.observe({include:["image"]}); await device.observe()',
  })
  const { image, observationId } = JSON.parse(r.content[0].text)
  assert.equal(image.actionable, false)
  assert.notEqual(image.observationId, observationId)
  for (const [id, why] of [
    [image.observationId, "STALE_OBSERVATION"],
    [observationId, "NO_IMAGE"],
  ]) {
    const result = await h.request("act", {
      actionId: `id-${id}`,
      observationId: id,
      space: "image",
      action: { type: "tap", target: { x: 0, y: 0 } },
    })
    assert.equal(result.content[0].text, why)
  }
  assert.equal(h.actions.length, 0)
})
