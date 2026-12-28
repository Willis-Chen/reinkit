import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { DeviceMcp } from "@reinkit/agent"
import { agentCatalog } from "@reinkit/host"

const contract = JSON.parse(
  readFileSync(new URL("../../../protocol/fixtures/mcp.json", import.meta.url), "utf8"),
)

const targetId = "lab"
const row = {
  visible: true,
  sensitive: false,
  enabled: true,
  ref: "n",
  role: "TextField",
  editable: true,
  focused: true,
  name: "Search",
}
const view = { surfaceId: "main", geometryVersion: 1, width: 320, height: 480, nodes: [row] }
const tap = { type: "tap", target: { x: 20, y: 40 } }
async function harness(t, options = {}) {
  let reads = 0,
    opens = 0,
    closed = 0,
    acquired = 0
  const writes = []
  const session = {
    get connected() {
      return options.link?.() ?? true
    },
    describe: async () => ({
      surfaces: [{ surfaceId: "main", geometryVersion: 1 }],
      capabilities: {
        "ui.observe": { state: "ready" },
        "input.touch": {
          state: "ready",
          actions: ["tap", "swipe", "activate", "input.drag", "input.longPress"],
          constraints: { coordinates: "points" },
        },
        "input.key": { state: "ready", actions: options.keys ?? ["input.home"] },
        "input.text": { state: "ready", constraints: { maxLength: 4 } },
      },
    }),
    observe: async () => ({ ...view, observationId: String(++reads) }),
    acquireControl: async () => acquired++,
    releaseControl: async () => {},
    act: async ({ actionId, action }) => {
      writes.push(action)
      return { status: "dispatched", actionId }
    },
    close: async () => closed++,
    ...options.session,
  }
  const open = async () => {
    opens++
    await options.gate
    return session
  }
  open.platform = options.platform ?? "ios"
  open.probe = async () => "device"
  if (options.rotation) open.rotation = options.rotation
  if (options.windows) open.windows = options.windows
  const peer = new DeviceMcp(new Map([[targetId, open]]), !options.readOnly, {
    readOnly: options.readOnly,
    image: options.image,
  })
  t.after(() => peer.close())
  const rpc = async (method, params) =>
    (await peer.receive({ jsonrpc: "2.0", method, id: 1, params })).result
  await rpc("initialize", { protocolVersion: "2025-11-25" })
  await peer.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
  const tools = (await rpc("tools/list")).tools
  const call = (name, args = {}) =>
    rpc("tools/call", { name, arguments: args.op === "list" ? args : { targetId, ...args } })
  const read = async (args) => (await call("observe", args)).structuredContent
  const act = (observationId, action = tap, actionId = "rk.seq.1") =>
    call("act", { actionId, observationId, action })
  return { call, read, act, writes, tools, counts: () => ({ opens, closed, acquired, reads }) }
}

test("list and status do not open sessions; disconnect during a pending open reaps exactly once", async (t) => {
  const gate = Promise.withResolvers()
  const { call, counts } = await harness(t, { gate: gate.promise })
  assert.equal(
    (await call("device", { op: "list" })).structuredContent.devices[0].session,
    "closed",
  )
  assert.equal((await call("device", { op: "status" })).structuredContent.transport, "device")
  assert.equal(counts().opens, 0)
  const opening = call("device", { op: "connect" })
  assert.equal((await call("device", { op: "status" })).structuredContent.session, "opening")
  const closing = call("device", { op: "disconnect" })
  assert((await call("observe")).isError)
  gate.resolve()
  assert((await opening).isError)
  assert.equal((await closing).structuredContent.session, "closed")
  await call("device", { op: "disconnect" })
  assert.equal(counts().closed, 1)
})

test("disconnect cannot race a write and reconnect never resubmits uncertain IDs or exposes prior receipts", async (t) => {
  const started = Promise.withResolvers(),
    done = Promise.withResolvers()
  const { call, act, read, counts } = await harness(t, {
    session: {
      act: async () => {
        started.resolve()
        await done.promise
        throw Error("lost")
      },
    },
  })
  const first = await read()
  const pending = act(first.observationId)
  await started.promise
  assert.equal((await call("device", { op: "disconnect" })).content[0].text, "CONTROL_BUSY")
  done.resolve()
  assert.equal((await pending).structuredContent.status, "unknown")
  await call("device", { op: "reconnect" })
  assert.equal((await act(first.observationId, tap, "new")).content[0].text, "STALE_OBSERVATION")
  assert.equal(
    (await act((await read()).observationId)).content[0].text,
    "ACTION_ALREADY_SUBMITTED",
  )
  assert.equal((await call("wait", { actionId: "rk.seq.1" })).content[0].text, "ACTION_UNKNOWN")
  assert.equal(counts().acquired, 1)
})

test("type and capability checks precede control acquisition; common role queries keep native roles", async (t) => {
  const { call, act, read, counts, writes, tools } = await harness(t)
  const listed = JSON.stringify(tools.find((tool) => tool.name === "act"))
  assert(listed.includes('"recents"'))
  for (const type of ["back", "power", "pressKey", "hideKeyboard", "pinch"])
    assert(!listed.includes(JSON.stringify(type)))
  const desc = (await call("device", { op: "connect" })).structuredContent
  assert.equal(desc.constraints.coordinates, "points")
  assert.equal(desc.constraints.maxLength, 4)
  assert(!desc.actions.includes("back"))
  const o = await read({ filter: { role: "textbox" }, controlDetails: true })
  assert.equal(o.nodes[0].role, "TextField")
  assert.equal(o.nodes[0].commonRole, "textbox")
  for (const a of [
    { type: "back" },
    { type: "recents" },
    { type: "home", params: {} },
    { type: "typeText", text: "12345" },
    { type: "input.key" },
    { type: "drag", durationMs: 4500, start: tap.target, end: tap.target },
  ]) {
    assert((await act(o.observationId, a)).isError)
  }
  assert.equal(counts().acquired, 0)
  assert.equal(
    (await act(o.observationId, { type: "home" })).structuredContent.status,
    "dispatched",
  )
  assert.deepEqual(writes, [{ type: "input.home", version: "1", params: {} }])
})

test("MCP navigation follows provider keys without exposing power", async (t) => {
  for (const platform of ["ios", "harmony"]) {
    const actions = platform === "ios" ? ["home", "recents"] : ["home", "back", "recents"]
    const keys = [...actions.map((key) => `input.${key}`), "input.power"]
    const { tools, call, read, act, writes } = await harness(t, { platform, keys })
    const listed = JSON.stringify(tools.find((tool) => tool.name === "act"))
    const desc = (await call("device", { op: "connect" })).structuredContent
    assert(!listed.includes('"power"'))
    assert(!desc.actions.includes("power"))
    for (const [i, type] of actions.entries()) {
      assert(listed.includes(JSON.stringify(type)))
      assert(desc.actions.includes(type))
      const r = await act((await read()).observationId, { type }, `rk.seq.${i + 1}`)
      assert.equal(r.structuredContent.status, "dispatched")
      assert.deepEqual(writes[i], { type: `input.${type}`, version: "1", params: {} })
    }
  }
})

test("wait filters untrusted nodes and invalidates old refs even on timeout", async (t) => {
  const { call, act, read } = await harness(t)
  const o = await read()
  const miss = await call("wait", { until: { name: "missing" }, timeoutMs: 0 })
  assert.equal(miss.structuredContent.code, "WAIT_TIMEOUT")
  assert((await act(o.observationId)).isError)
  assert((await call("wait", { until: {}, timeoutMs: 0 })).isError)
  for (const { name, args, code } of contract.reject)
    assert.equal((await call(name, args)).content[0].text, code)
  const matched = await call("wait", { until: { focused: true, role: "textbox" } })
  assert(matched.structuredContent.matched)
  assert.equal(
    (await act(matched.structuredContent.observationId)).structuredContent.status,
    "dispatched",
  )
})

test("read-only and screenshot consent are independent and tool metadata stays bounded", async (t) => {
  const { tools, call, counts } = await harness(t, { readOnly: true })
  assert.deepEqual(
    tools.map((x) => x.name),
    contract.view,
  )
  assert(!JSON.stringify(tools).includes("typeText"))
  assert.equal((await call("observe", { include: ["image"] })).content[0].text, "IMAGE_NOT_GRANTED")
  assert.equal(counts().reads, 0)
  const large = new DeviceMcp(
    new Map(Array.from({ length: 50 }, (_, i) => [`test-${i}`, () => assert.fail()])),
    false,
    { readOnly: true },
  )
  await large.receive({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  })
  await large.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
  assert.deepEqual(
    (await large.receive({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools,
    tools,
  )
  await large.close()
  const catalog = agentCatalog(["hdcd://192.0.2.1:1234"], { readOnly: true })
  assert.deepEqual([...catalog.keys()], ["harmony-1"])
  assert.equal(await catalog.get("harmony-1").probe(), "unknown")
  assert.throws(() => agentCatalog(["a"], { readOnly: true, text: true }))
})

test("newer reads supersede a waiting selector; a late result cannot authorize input", async (t) => {
  const start = Promise.withResolvers(),
    old = Promise.withResolvers()
  let n = 0
  const { read, call, act } = await harness(t, {
    session: {
      observe: async () => {
        if (++n === 1) {
          start.resolve()
          return old.promise
        }
        return { ...view, observationId: "new" }
      },
    },
  })
  const waiting = call("wait", { until: { name: "Search" } })
  await start.promise
  await read()
  old.resolve({ ...view, observationId: "old" })
  assert.equal((await waiting).content[0].text, "STALE_OBSERVATION")
  assert((await act("old")).isError)
  assert.equal((await act("new")).structuredContent.status, "dispatched")
})

test("loss is distinct from a reachable transport and needs an explicit reconnect", async (t) => {
  let connected = true
  const { call, counts } = await harness(t, { link: () => connected })
  await call("device", { op: "connect" })
  connected = false
  const status = (await call("device", { op: "status" })).structuredContent
  assert.equal(status.transport, "device")
  assert.equal(status.session, "lost")
  assert.equal((await call("observe")).content[0].text, "SESSION_LOST")
  assert.equal(counts().opens, 1)
  connected = true
  assert.equal((await call("device", { op: "reconnect" })).structuredContent.session, "open")
  assert.equal(counts().closed, 1)
  assert.equal(counts().opens, 2)
})

test("invalid input and requests without authority do not open lazy targets", async (t) => {
  const { call, counts, tools } = await harness(t)
  for (const [name, args] of [
    ["observe", { filter: { id: "" } }],
    ["observe", { include: ["image"] }],
    ["observe", { include: ["nodes", "nodes"] }],
    ["act", { action: { type: "launch" } }],
    ["wait", { gone: {}, timeoutMs: 0 }],
    ["wait", { until: { enabled: true }, gone: { enabled: false } }],
    ["wait", { since: "old" }],
    ["wait", { actionId: "old" }],
    ["cancel", { actionId: "old" }],
  ])
    assert((await call(name, args)).isError)
  assert.equal(counts().opens, 0)
  const actions = tools.find((t) => t.name === "act").inputSchema.properties.action.oneOf
  assert.equal(
    actions.find((a) => a.properties.type.enum?.includes("drag")).properties.durationMs.maximum,
    4400,
  )
})

test("changes ignore new refs, hints preserve iOS button roles and missing fields, absence needs a complete tree", async (t) => {
  let i = 0,
    truncated = false,
    present = true
  const { read, call } = await harness(t, {
    session: {
      observe: async () => {
        const button = {
          ...row,
          role: "Button",
          editable: false,
          focused: false,
          name: "More",
          parent: "group",
        }
        return {
          ...view,
          observationId: String(++i),
          truncated,
          nodes: [
            { ...button, ref: `a${i}`, id: "tap" },
            { ...button, ref: `b${i}`, parent: "another" },
            ...(present ? [{ ...button, name: "Add", ref: `c${i}` }] : []),
            { ...button, ref: `d${i}`, id: "password", sensitive: true },
          ],
        }
      },
    },
  })
  const first = await read({ filter: { id: "tap" }, controlDetails: true })
  assert.equal(first.nodes[0].hint, "1/2 · Add")
  assert.equal(first.nodes[0].role, "Button")
  assert.equal(first.nodes[0].clickable, undefined)
  assert.equal(first.nodes[0].longClickable, undefined)
  const wait = async (args) => (await call("wait", { ...args, timeoutMs: 0 })).structuredContent
  assert.equal((await wait({ since: first.observationId })).matched, false)
  const baseline = await read()
  present = false
  assert.equal((await wait({ since: baseline.observationId })).matched, true)
  truncated = true
  assert.equal((await wait({ gone: { name: "Add" } })).matched, false)
  truncated = false
  assert.equal((await wait({ gone: { name: "Add" } })).matched, true)
})

test("target-bound app grants restrict discovery, links, read-only mode and cross-tool replay", async (t) => {
  const appId = "dev.example.app",
    url = "https://example.org/detail"
  for (const grant of [
    { targetId: "another", appId },
    { targetId, appId: "*" },
    { targetId, appId: "dev.reinkit.companion" },
    ...["intent://a", "javascript://a", "file://a", "https://a/b?key=1", "https://u:p@a/b"].map(
      (link) => ({ targetId, appId, links: [link] }),
    ),
  ])
    assert.throws(() => agentCatalog([targetId], { apps: [grant] }))
  for (const readOnly of [true, false]) {
    const grants = agentCatalog([targetId, "other"], {
      readOnly,
      apps: [{ targetId, appId, links: [url] }],
    })
    let writes = 0,
      opens = 0
    const open = Object.assign(
      async () => {
        opens++
        return {
          describe: async () => ({
            surfaces: [],
            capabilities: { "app.manage": { state: "ready" }, "input.touch": { state: "ready" } },
          }),
          acquireControl: async () => {},
          releaseControl: async () => {},
          close: async () => {},
        }
      },
      grants.get(targetId),
      {
        applications: () => ({
          ops: ["list", "current", "status", "wait", "launch", "stop", "restart", "open"],
          async write() {
            writes++
            throw Error("connection lost")
          },
          async list() {
            return { apps: [{ appId }] }
          },
        }),
      },
    )
    grants.set(targetId, open)
    const peer = new DeviceMcp(grants, false, { readOnly })
    t.after(() => peer.close())
    const rpc = async (method, params) =>
      (await peer.receive({ jsonrpc: "2.0", method, id: 1, params })).result
    await rpc("initialize", { protocolVersion: "2025-11-25" })
    await peer.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
    const call = (args, name = "app") =>
      rpc("tools/call", { name, arguments: { targetId, ...args } })
    const command = { op: "open", appId, url, actionId: "once" }
    const schema = (await rpc("tools/list")).tools.find((t) => t.name === "app").inputSchema
    assert.equal(schema.properties.op.enum.includes("launch"), !readOnly)
    for (const args of [
      { ...command, url: `${url}/x` },
      { ...command, appId: "dev.other" },
      { ...command, targetId: "other" },
      { ...command, op: "clear" },
      { ...command, params: {} },
    ])
      assert((await call(args)).isError)
    assert.equal(opens, 0)
    assert.equal((await call({ op: "list" })).structuredContent.apps.length, 1)
    const sent = await call(command)
    assert.equal(writes, readOnly ? 0 : 1)
    if (readOnly) assert(sent.isError)
    else {
      assert.equal(sent.structuredContent.status, "unknown")
      assert.equal(
        (await call({ actionId: "once" }, "wait")).structuredContent.code,
        "CHECK_APP_STATE",
      )
      assert.equal(
        (await call({ observationId: "new", actionId: "once", action: tap }, "act")).content[0]
          .text,
        "ACTION_ALREADY_SUBMITTED",
      )
      await call({ op: "reconnect" }, "device")
      assert.equal((await call(command)).content[0].text, "ACTION_ALREADY_SUBMITTED")
      assert.equal(writes, 1)
    }
  }
})

test("Android text tools tell agents when submit is available", async (t) => {
  for (const platform of ["android", "ios", "harmony"]) {
    const { tools } = await harness(t, { platform })
    const { description } = tools.find((tool) => tool.name === "act")
    assert.equal(description.includes("describe.constraints.ime"), platform === "android")
    if (platform === "android") {
      assert.match(description, /submit requires describe.constraints.ime=ready/)
      assert.match(description, /keyboard.press.*Enter/)
    }
  }
})

test("Android submit rechecks IME both after focus and after loss before taking control", async (t) => {
  let ready = false
  const { call, read, act, counts, writes } = await harness(t, {
    platform: "android",
    session: {
      describe: async () => ({
        surfaces: [],
        capabilities: {
          "input.touch": { state: "ready" },
          "input.ime": { state: ready ? "ready" : "unavailable" },
          "input.text": { state: "ready", actions: ["typeText", "ui.setText", "ime.action"] },
        },
      }),
      observe: async () => ({
        ...view,
        observationId: "o",
        nodes: [{ ...row, package: "dev.test" }],
      }),
    },
  })
  const profile = async () => (await call("describe")).structuredContent
  assert(!(await profile()).actions.includes("submit"))
  const o = await read()
  ready = true
  assert.equal(
    (await act(o.observationId, { type: "submit" })).structuredContent.status,
    "dispatched",
  )
  assert.equal(writes[0].params.package, "dev.test")
  assert((await profile()).actions.includes("submit"))
  ready = false
  assert.equal(
    (await act((await read()).observationId, { type: "submit" }, "new")).content[0].text,
    "IME_NOT_READY",
  )
  assert.equal(counts().acquired, 1)
})

function androidProfile() {
  return {
    surfaces: [{ surfaceId: "main", geometryVersion: 1, rotation: 1 }],
    capabilities: {
      "device.read": { state: "ready" },
      "device.manage": { state: "ready" },
      control: { state: "ready" },
      "ui.observe": { state: "ready" },
      "input.touch": { state: "ready", actions: ["tap", "swipe", "ui.scroll", "input.gesture"] },
      "input.key": { state: "ready", actions: ["input.hideKeyboard", "input.key"] },
    },
  }
}
test("rotation grant is scoped, idempotent and cannot be used for arbitrary settings", async (t) => {
  for (const id of ["ios:device", "hdcd://192.0.2.1:1234", "other"])
    assert.throws(() =>
      agentCatalog(["lab", "ios:device", "hdcd://192.0.2.1:1234"], { rotationTargets: [id] }),
    )
  const targets = agentCatalog(["lab", "two"], { rotationTargets: ["lab"] })
  assert(targets.get("lab").rotation)
  assert(!targets.get("two").rotation)
  const log = []
  const options = {
    platform: "android",
    session: { describe: async () => androidProfile() },
    rotation: () => ({
      read: async () => ({ rotation: 90, auto: true }),
      set: async (rotation) => {
        log.push(rotation)
        if (rotation === "auto") throw Error("lost")
        return { rotation, auto: false }
      },
    }),
  }
  const a = await harness(t, options)
  const write = { ...contract.rotation, actionId: "rk.seq.1" }
  for (const args of [
    { ...write, rotation: 1 },
    { ...write, setting: "debug" },
    { ...write, op: "disconnect" },
    { op: "list", rotation: "auto" },
  ]) {
    assert((await a.call("device", args)).isError)
  }
  assert.equal(a.counts().opens, 0)
  const d = (await a.call("device", { op: "connect" })).structuredContent
  assert.equal(d.surface.rotation, 90)
  assert(d.deviceOps.includes("setRotation"))
  const old = await a.read()
  assert.equal((await a.call("device", write)).structuredContent.display.rotation, 90)
  assert.equal((await a.call("device", write)).content[0].text, "ACTION_ALREADY_SUBMITTED")
  assert.equal((await a.act(old.observationId, tap, "new")).content[0].text, "STALE_OBSERVATION")
  assert.equal(
    (await a.act((await a.read()).observationId)).content[0].text,
    "ACTION_ALREADY_SUBMITTED",
  )
  const lost = { ...write, rotation: "auto", actionId: "rk.seq.2" }
  assert.equal((await a.call("device", lost)).structuredContent.code, "CHECK_ROTATION")
  assert.equal(
    (await a.call("wait", { actionId: lost.actionId })).structuredContent.status,
    "unknown",
  )
  assert.equal(
    (await a.call("cancel", { actionId: lost.actionId })).content[0].text,
    "NOT_CANCELLABLE",
  )
  assert.deepEqual(log, [90, "auto"])
  for (const h of [
    await harness(t, { ...options, readOnly: true }),
    await harness(t, { platform: "android" }),
  ]) {
    assert(!JSON.stringify(h.tools).includes("setRotation"))
    assert((await h.call("device", write)).isError)
    assert.equal(h.counts().opens, 0)
  }
})

test("window metadata gates keyboard dismissal; absence requires complete evidence", async (t) => {
  let complete = false
  const { call, act, writes, counts, read } = await harness(t, {
    platform: "android",
    session: {
      describe: async () => androidProfile(),
      observe: async () => ({
        ...view,
        observationId: "k",
        rotation: 1,
        nodes: [{ ...row, windowId: 4 }],
      }),
    },
    windows: async () => ({
      complete,
      windows: [
        { windowId: 4, type: 1, active: true, focused: true },
        { windowId: 5, type: 2, ime: true },
        { windowId: 8, type: 3, layer: 2, bounds: [0, 0, 10, 20] },
      ],
    }),
  })
  assert.equal(
    (await call("wait", { keyboardVisible: false, timeoutMs: 0 })).structuredContent.matched,
    false,
  )
  assert.equal(
    (await call("wait", { keyboardVisible: true, timeoutMs: 0 })).structuredContent.matched,
    false,
  )
  assert((await call("wait", { rotation: 90, timeoutMs: 0 })).structuredContent.matched)
  assert((await call("wait", { rotation: 90, keyboardVisible: true })).isError)
  assert.equal((await act("k", { type: "hideKeyboard" })).content[0].text, "KEYBOARD_NOT_VISIBLE")
  for (const key of ["__proto__", "power", "paste", 4])
    assert((await act("k", { type: "pressKey", key })).isError)
  assert.equal(counts().acquired, 0)
  assert(!("windowSummary" in (await read())))
  complete = true
  const details = await read({ context: true })
  assert(details.context.keyboardVisible)
  assert.equal(details.context.windows.length, 3)
  assert(!("windowSummary" in details))
  assert.equal((await act("k", { type: "hideKeyboard" })).structuredContent.status, "dispatched")
  assert.deepEqual(writes[0].params, { imeId: 5, focusId: 4 })
  const plain = await read()
  assert.deepEqual(plain.windowSummary, {
    application: 1,
    system: 1,
    active: "application",
    keyboardVisible: true,
  })
  assert(!("context" in plain || "imeReady" in plain))
  assert.equal(
    (await act("k", { type: "hideKeyboard" }, "next")).structuredContent.status,
    "dispatched",
  )
  assert.deepEqual(writes[1].params, { imeId: 5, focusId: 4 })
  await read()
  complete = false
  assert(!("windowSummary" in (await read())))
  assert((await act("k", { type: "hideKeyboard" }, "stale")).isError)
  assert.equal(writes.length, 2)
})

test("Android defaults count windows without reading other trees or inferring a missing keyboard", async (t) => {
  let reads = 0
  let windows = [
    { type: 1, windowId: 1 },
    { type: 1, windowId: 2 },
    { type: 3, windowId: 3, active: true },
    { type: 4, windowId: 4 },
  ]
  const h = await harness(t, {
    platform: "android",
    windows: async () => {
      reads++
      if (!windows) throw new Error("unavailable")
      return { complete: true, windows }
    },
  })
  const skipped = await h.read({ context: false })
  assert(!("windowSummary" in skipped))
  assert.equal(
    (await h.call("wait", { until: { name: "Missing" }, timeoutMs: 0 })).structuredContent.matched,
    false,
  )
  assert.equal(reads, 0)
  const plain = await h.read()
  assert.deepEqual(plain.windowSummary, {
    application: 2,
    system: 1,
    other: 1,
    active: "system",
    keyboardVisible: false,
  })
  assert.deepEqual(plain.nodes, skipped.nodes)
  assert.equal(reads, 1)
  windows = []
  assert(!("windowSummary" in (await h.read())))
  assert(
    !(await h.call("wait", { keyboardVisible: false, timeoutMs: 0 })).structuredContent.matched,
  )
  windows = undefined
  assert.deepEqual((await h.read()).nodes, skipped.nodes)
  assert(!("windowSummary" in (await h.read())))
  assert((await h.call("observe", { context: true })).isError)
})

test("a visible keyboard with ambiguous focus never authorizes dismissal", async (t) => {
  const h = await harness(t, {
    platform: "android",
    session: {
      describe: async () => androidProfile(),
      observe: async () => ({ ...view, observationId: "k", nodes: [{ ...row, windowId: 4 }] }),
    },
    windows: async () => ({
      complete: true,
      windows: [
        { type: 1, windowId: 4, focused: true },
        { type: 1, windowId: 6, focused: true },
        { type: 2, windowId: 5, ime: true },
      ],
    }),
  })
  assert.equal((await h.read()).windowSummary.keyboardVisible, true)
  assert.equal((await h.act("k", { type: "hideKeyboard" })).content[0].text, "KEYBOARD_NOT_VISIBLE")
  assert.equal(h.counts().acquired, 0)
})

test("pinch is bounded and releases both contacts, semantic scrolling requires a visible scrollable ref", async (t) => {
  const { call, act, read, writes, counts } = await harness(t, {
    platform: "android",
    session: { describe: async () => androidProfile() },
  })
  const o = await read()
  assert((await act(o.observationId, { ...contract.scroll, target: { ref: "n" } })).isError)
  assert(
    (await act(o.observationId, { type: "pinch", target: { x: 8, y: 100 }, direction: "out" }))
      .isError,
  )
  assert.equal(counts().acquired, 0)
  await act(o.observationId, { type: "pinch", target: { x: 100, y: 100 }, direction: "in" })
  const steps = writes[0].params.steps
  assert.deepEqual(
    steps.filter((s) => s.phase === "up").map((s) => s.id),
    [0, 1],
  )
  assert(steps.every((s) => s.x >= 0 && s.x < 320 && s.y === 100))
  assert((await call("observe", { region: { x: 1, y: 1, width: 4, height: 5 } })).isError)
})

function listView(index, name, windowId = 3) {
  const ref = `l${index}`
  return {
    ...view,
    truncated: false,
    observationId: ref,
    nodes: [
      {
        ...row,
        ref,
        role: "list",
        windowId,
        scrollable: true,
        name: "list",
        bounds: [0, 0, 100, 200],
      },
      { ...row, ref: `item${index}`, windowId, parent: ref, role: "text", name },
      { ...row, ref: "sibling", name: "target" },
    ],
  }
}
const search = {
  type: "scrollTo",
  direction: "forward",
  target: { ref: "l0" },
  until: { name: "target" },
  maxScrolls: 2,
}
test("bounded search stops on changed window, no progress, limit and unknown results", async (t) => {
  for (const [end, code] of [
    ["changed", "SCROLL_CONTEXT_CHANGED"],
    ["unchanged", "SCROLL_NO_PROGRESS"],
    ["limit", "SCROLL_LIMIT"],
    ["lost", "CHECK_SCROLL_STATE"],
  ]) {
    let reads = 0,
      submitted = 0
    const h = await harness(t, {
      platform: "android",
      session: {
        describe: async () => androidProfile(),
        observe: async () => {
          const i = reads++
          return listView(
            i,
            end === "unchanged" ? "same" : String(i),
            i && end === "changed" ? 7 : 3,
          )
        },
        act: async ({ action }) => {
          assert.equal(action.params.ref, `l${submitted++}`)
          return { status: end === "lost" ? "unknown" : "dispatched" }
        },
      },
    })
    const v = await h.read({ filter: { scrollable: true } })
    assert((await h.act(v.observationId, { ...search, maxScrolls: 6 })).isError)
    const r = (await h.act(v.observationId, search)).structuredContent
    assert.equal(r.code, code)
    assert.equal(submitted, end === "limit" ? 2 : 1)
    const stored = (await h.call("wait", { actionId: r.actionId })).structuredContent
    assert.equal(stored.code, code)
    assert.equal(stored.steps, r.steps)
    assert.equal(stored.matched, false)
  }
})
test("search cancellation never submits another step", async (t) => {
  const started = Promise.withResolvers(),
    complete = Promise.withResolvers()
  let n = 0
  const h = await harness(t, {
    platform: "android",
    session: {
      describe: async () => androidProfile(),
      observe: async () => listView(0, "start"),
      act: async () => {
        n++
        started.resolve()
        return complete.promise
      },
    },
  })
  const v = await h.read()
  const pending = h.act(v.observationId, search)
  await started.promise
  assert.equal(
    (await h.call("cancel", { actionId: "rk.seq.1" })).structuredContent.status,
    "accepted",
  )
  complete.resolve({ status: "dispatched" })
  assert.equal((await pending).structuredContent.status, "cancelled")
  assert.equal(n, 1)
})

for (const platform of ["android", "ios"]) {
  test(`${platform} MCP accepts shared editor keys only with an advertised key, text grant and focus`, async (t) => {
    const { pressBackspace } = JSON.parse(
      readFileSync(new URL("../../../protocol/fixtures/keyboard.json", import.meta.url)),
    )
    let focus = true
    const { read, act, call, writes } = await harness(t, {
      platform,
      session: {
        describe: async () => ({
          surfaces: [{ surfaceId: "main", geometryVersion: 1 }],
          capabilities: {
            "input.touch": { state: "ready" },
            "input.text": { state: "ready" },
            "keyboard.press": {
              state: "ready",
              version: "1",
              actions: ["keyboard.press"],
              constraints: { keys: ["Backspace", "Enter"] },
            },
          },
        }),
        observe: async () => ({ ...view, observationId: "v", nodes: [{ ...row, focused: focus }] }),
      },
    })
    const desc = (await call("describe")).structuredContent
    assert(desc.actions.includes("keyboard.press"))
    assert.deepEqual(desc.surfaces, [desc.surface])
    assert((await call("observe", { surfaceId: "tab2" })).isError)
    const current = await read({ surfaceId: "main", include: ["nodes"] })
    for (const action of [
      { ...pressBackspace, version: "2" },
      { ...pressBackspace, params: { key: "Tab" } },
      { ...pressBackspace, params: { key: "Backspace", code: 66 } },
    ])
      assert((await act(current.observationId, action)).isError)
    assert.equal(
      (await act(current.observationId, pressBackspace)).structuredContent.status,
      "dispatched",
    )
    focus = false
    assert.equal(
      (await act((await read()).observationId, pressBackspace, "next")).content[0].text,
      "NO_FOCUSED_EDITOR",
    )
    assert.deepEqual(writes, [pressBackspace])
  })
}
