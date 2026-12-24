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
          "ui.observe": { state: "ready" },
          "input.text": { state: "ready" },
          "keyboard.press": options.keyboard?.(),
          "display.snapshot": { state: "ready" },
        },
      }
    },
    async observe() {
      const i = ++reads
      return {
        surfaceId: "main",
        geometryVersion: 1,
        observationId: `o${i}`,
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
    async wait({ actionId }) {
      return { actionId, status: "dispatched" }
    },
    async close() {},
  }
  const open = Object.assign(async () => session, {
    platform: options.platform ?? "android",
    profile: options.profile,
  })
  const peer = new DeviceMcp(
    new Map([
      ["a", open],
      ["b", open],
    ]),
    options.text ?? true,
    { sequence: true, cua: true, ...options.access },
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
    sequence: (steps, args = {}) => call("sequence", { steps, ...args }),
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

test("selector definitions resolve inside each tool without duplicating action branches", async (t) => {
  for (const readOnly of [false, true]) {
    const h = await fixture(t, { access: { readOnly, image: true }, text: !readOnly })
    const { result } = await h.peer.receive({ jsonrpc: "2.0", id: 42, method: "tools/list" })
    const schema = (name) => result.tools.find((x) => x.name === name).inputSchema
    const selector = schema("observe").properties.filter
    for (const name of ["wait", "sequence"]) {
      const root = schema(name)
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
    }
    const steps = schema("sequence").properties.steps.items.oneOf.flatMap(
      (s) => s.properties.op.enum ?? [s.properties.op.const],
    )
    assert.equal(steps.includes("typeText"), !readOnly)
    assert.equal(steps.includes("tap"), !readOnly)
    assert(Buffer.byteLength(JSON.stringify(schema("sequence"))) < 5000)
  }
})

test("script gestures follow the program allowlist, distinct from standalone act", async (t) => {
  const touch = ["tap", "input.longPress", "input.doubleTap", "input.back"]
  const h = await fixture(t, { touch })
  const profile = await h.call("describe")
  const press = { type: "longPress", target: { x: 0, y: 0 }, durationMs: 500 }
  for (const action of [press, { type: "doubleTap", target: press.target }, { type: "back" }]) {
    assert(profile.actions.includes(action.type))
    assert(!profile.program.jsActions.includes(action.type))
    const { observationId } = await h.call("observe")
    const result = await h.js(`await device.act(${JSON.stringify({ observationId, action })})`)
    assert.equal(result.code, "UNSUPPORTED_ACTION")
  }
  assert.equal(h.actions.length, 0)
  const { observationId } = await h.call("observe")
  const result = await h.call("act", { observationId, action: press, actionId: "press-once" })
  assert.equal(result.status, "dispatched")
  assert.equal(h.actions.length, 1)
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
  const result = await h.sequence([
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
  assert.equal(result.steps.at(-1).observation.observationId, "o6")
  assert.equal(new Set(h.actions.map((a) => a.actionId)).size, 3)
  for (const { actionId } of h.actions)
    assert.equal((await h.call("wait", { actionId })).status, "dispatched")
  assert.equal((await h.sequence([tap, { ...tap, target: { ref: "b6" } }])).ok, false)
  assert.equal(h.actions.length, 3)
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
    assert.equal((await h.sequence(steps)).code, code)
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
    const r = await h.sequence([tap, tap, tap])
    assert.equal(r.failedStep, 2)
    assert.equal(r.steps[0].status, "dispatched")
    assert.deepEqual(r.pending, response?.status === "rejected" ? [] : [h.actions[1].actionId])
    assert.equal(h.actions.length, 2)
  }
  const h = await fixture(t, { revoke: true })
  assert.equal((await h.sequence([tap, tap])).code, "CONTROL_LOST")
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
    const result = h.call("sequence", { steps: [tap, tap] }, "run")
    await ready.promise
    assert.equal((await h.request("device", { op: "reconnect" })).content[0].text, "PROGRAM_BUSY")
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
  assert.equal((await h.call("js_reset")).reset, true)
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
test("permissions and capability declarations apply to both tools and after reset", async (t) => {
  const h = await fixture(t, { access: { readOnly: true }, text: false })
  assert.deepEqual((await h.call("describe")).program.steps, ["observe", "wait"])
  assert.equal((await h.sequence([tap])).code, "CONTROL_NOT_GRANTED")
  await h.call("js_reset")
  assert.equal((await h.js('await device.tap({name:"Open"})')).code, "CONTROL_NOT_GRANTED")
  assert.equal((await h.js(picture)).code, "IMAGE_NOT_GRANTED")
  const c = await fixture(t, { text: false, platform: "ios" })
  assert.equal((await c.sequence([tap, type])).code, "TEXT_NOT_GRANTED")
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
test("invalid preflight reports its position, no prefix is executed", async (t) => {
  const h = await fixture(t)
  const r = await h.sequence([tap, { op: "tap", target: { ref: "old" } }])
  assert.equal(r.failedStep, 2)
  assert.deepEqual(r.steps, [])
  assert.deepEqual(h.actions, [])
})

test("timed-out acquisition cannot dispatch late, shutdown fences queued JS", async (t) => {
  const resume = Promise.withResolvers()
  const h = await fixture(t, { acquire: () => resume.promise })
  const result = await h.sequence([tap, tap], { timeoutMs: 30 })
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
    const result = await h.sequence([{ op: "observe" }, type])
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
    [
      join(import.meta.dirname, "../dist/server.js"),
      "--stdio",
      "--view",
      "--sequence",
      "--cua",
      "fixture",
    ],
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
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "describe",
    "device",
    "js",
    "js_reset",
    "observe",
    "sequence",
    "wait",
  ])
  assert.doesNotMatch(
    JSON.stringify(tools.find((t) => t.name === "sequence")),
    /typeText|activate|tap|keyboard\.press/,
  )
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
  assert.equal((await h.sequence([tap])).code, "UNSUPPORTED_ACTION")
  const view = await h.call("observe")
  const code = `await device.act({observationId:"${view.observationId}", action:{type:"activate", target:{ref:"b2"}}})`
  assert.equal((await h.js(code, { surfaceId: "other" })).code, "STALE_OBSERVATION")
  assert.equal(h.actions.length, 0)
  assert.equal((await h.js(code)).ok, true)
  assert.equal(h.actions.length, 1)
})

test("bounded output keeps earlier receipts and suppresses later writes", async (t) => {
  const h = await fixture(t, {
    sample: (i) =>
      i === 2 ? { nodes: [{ ...button, ref: "big", name: "x".repeat(270000) }] } : {},
  })
  const r = await h.sequence([tap, { op: "observe" }, tap])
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
test("sequence and js send v1 Enter in the same editor with a fresh observation and queryable ID", async (t) => {
  for (const js of [false, true]) {
    const h = await fixture(t, { keyboard })
    assert((await h.call("describe")).program.steps.includes(enter.op))
    const r = js
      ? await h.js(
          `await device.tap({name:"Open"}); await device.wait({until:{editable:true,focused:true}}); await device.typeText({editable:true},"Amazon"); ${press}; return await device.observe()`,
        )
      : await h.sequence([tap, focus, { ...type, text: "Amazon" }, enter, { op: "observe" }])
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
    assert.equal((js ? r.value : r.steps[4].observation).observationId, "o5")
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
    const result = await h.sequence([tap, enter])
    assert.equal(result.code, code)
    assert.equal(result.failedStep, options.access?.readOnly ? 1 : 2)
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
    assert.equal((await h.sequence([tap, { ...enter, ...change }])).ok, false)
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
  assert.equal((await revoked.sequence([type, enter, tap])).code, "UNSUPPORTED_ACTION")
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
      : await h.sequence([type, focus, enter, tap])
    assert.equal(result.code, "EDITOR_CHANGED")
    assert.equal(h.actions.length, 1)
  }
  const h = await fixture(t, {
    keyboard,
    sample: () => ({ nodes: [{ ...field, ref: "e", focused: false }] }),
  })
  assert.equal((await h.sequence([enter])).code, "NO_FOCUSED_EDITOR")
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
    const r = await h.sequence([type, enter, tap])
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
  const result = await h.sequence([
    { op: "wait", until: target },
    { op: "tap", target },
    { op: "tap", target },
  ])
  assert.equal(result.code, "AMBIGUOUS_TARGET")
  assert.equal(result.failedStep, 3)
  assert.equal(h.actions.length, 1)
  assert.equal(h.actions[0].action.target.ref, "north2")
  assert.equal(result.steps[0].observation.nodes[0].id, undefined)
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
    assert.equal((await h.sequence([tap, { op: "tap", target }])).code, "INVALID_ARGUMENT")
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
  const r = await h.sequence([tap, tap, { op: "wait", since: first.observationId }])
  assert.equal(r.ok, true)
  assert.equal(r.steps.at(-1).observation.observationId, "o4")
  const stale = await h.sequence([{ op: "wait", since: first.observationId }])
  assert.equal(stale.code, "STALE_OBSERVATION")
  const js = await h.js(
    "const v=await device.observe();await device.tap({name:'Open'});return (await device.wait({since:v.observationId})).observationId",
  )
  assert.equal(js.ok, true)
  const replaced = await h.sequence([tap, { op: "observe" }, { op: "wait", since: js.value }])
  assert.equal(replaced.code, "STALE_OBSERVATION")
  assert.equal(replaced.failedStep, 3)
})

test("observations last preserves receipts and most recent successful read on failure", async (t) => {
  const h = await fixture(t)
  const invalid = await h.request("sequence", { observations: "none", steps: [tap] })
  assert.equal(invalid.structuredContent.code, "INVALID_ARGUMENT")
  assert.equal(h.actions.length, 0)
  const steps = [
    { op: "observe" },
    tap,
    { op: "wait", until: { name: "Open" } },
    { op: "tap", target: { name: "missing" } },
  ]
  const last = await h.sequence(steps, { observations: "last" })
  assert.equal(last.failedStep, 4)
  assert.equal(last.steps[0].observation, undefined)
  assert.equal(last.steps[0].observationId, "o1")
  assert.equal(last.steps[1].actionId, h.actions[0].actionId)
  assert.equal(last.steps[2].observation.nodes[0].name, "Open")
  assert.equal(last.steps[3].code, "TARGET_NOT_FOUND")
  const all = await h.sequence(steps.slice(0, 3))
  assert.ok(all.steps[0].observation)
  assert.ok(all.steps[2].observation)
})

test("settled program reads ignore rotating refs, reset on tree changes and do not replay", async (t) => {
  const h = await fixture(t, {
    sample: (i) => ({ nodes: [{ ...button, ref: `b${i}`, name: i <= 2 ? "Open" : "Ready" }] }),
  })
  const r = await h.sequence([tap, { op: "observe", settleMs: 50 }])
  assert.equal(r.ok, true)
  assert.equal(h.actions.length, 1)
  assert.equal(r.steps[1].observation.nodes[0].name, "Ready")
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
      : await h.sequence([tap, { op: "observe", settleMs: 50 }])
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
  const r = await h.sequence([tap, { op: "observe", settleMs: 50 }, tap])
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
  const pending = h.call("sequence", { steps: [{ op: "observe", settleMs: 50 }, tap] }, "gap")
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
    const r = await h.sequence([tap, { op: "observe", settleMs }])
    assert.equal(r.code, "INVALID_ARGUMENT")
  }
  const img = await h.sequence([tap, { op: "observe", settleMs: 100, include: ["image"] }])
  assert.equal(img.ok, false)
  const v = await h.sequence([{ op: "observe", settleMs: 50 }, tap])
  assert.equal(v.code, "VIEW_UNSTABLE")
  assert.match(v.hint, /without settleMs/)
  assert.equal(h.actions.length, 0)
})

test("invalid calls give operation-specific syntax without reflecting rejected values", async (t) => {
  const h = await fixture(t)
  const selector = { ref: "private-marker" }
  const v = await h.sequence([tap, { op: "tap", target: selector }])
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
      : await h.sequence([tap, { op: "observe", ...options }])
    assert.equal(r.ok, true)
    assert.equal(h.actions.length, 1)
    assert.equal(r.steps.length, 2)
    const view = js ? r.value : r.steps[1].observation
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
  const first = await h.sequence([{ op: "observe", scope }])
  assert.equal(first.ok, true)
  const since = first.steps[0].observationId
  const r = await h.sequence([tap, { op: "wait", since, scope, timeoutMs: 0 }, tap])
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
    const first = await h.sequence([{ op: "observe", ...before }])
    assert.equal(first.ok, true)
    const since = first.steps[0].observationId
    const r = await h.sequence([{ op: "wait", since, ...after, timeoutMs: 0 }, tap])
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
    const r = await h.sequence([{ op: "observe", scope, filter: tap.target }, tap])
    assert.equal(r.code, code)
    assert.equal(r.failedStep, 1)
    assert.equal(h.actions.length, 0)
  }
})

test("invalid comparison scopes stop sequence preflight before the first tap", async (t) => {
  const h = await fixture(t, { access: { image: true } })
  const scope = { name: "Item A" }
  for (const step of [
    { op: "observe", scope: {} },
    { op: "observe", scope: { ref: "row1" } },
    { op: "observe", scope: { ...scope, enabled: true } },
    { op: "observe", scope, include: ["nodes", "image"] },
    { op: "wait", scope, until: tap.target },
  ]) {
    const r = await h.sequence([tap, step])
    assert.equal(r.code, "INVALID_ARGUMENT")
    assert.equal(r.failedStep, 2)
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
  const first = await h.sequence([{ op: "observe", scope }])
  const r = await h.sequence([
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
  const r = await h.sequence([{ op: "observe", scope: { name: "Item A" } }, tap])
  assert.equal(r.code, "INCOMPLETE_TREE")
  assert.equal(h.actions.length, 0)
})
