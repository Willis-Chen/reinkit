import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { DeviceMcp } from "@reinkit/agent"

const contract = JSON.parse(
  readFileSync(new URL("../../../protocol/fixtures/mcp.json", import.meta.url), "utf8"),
)

async function connect(t, text = false, overrides = {}) {
  const calls = []
  const open = (serial) => async () => {
    calls.push(["open", serial])
    return {
      describe: async () => ({
        surfaces: [],
        capabilities: { "input.touch": { state: "ready" }, "input.text": { state: "ready" } },
      }),
      observe: async () => ({
        observationId: `${serial}-o`,
        width: 10,
        height: 20,
        surfaceId: "main",
        nodes: [
          {
            ref: "a",
            visible: true,
            sensitive: false,
            enabled: true,
            name: "go",
            focused: true,
            editable: true,
          },
          { ref: "b", visible: true, sensitive: true, name: "hidden" },
        ],
      }),
      acquireControl: async () => calls.push(["take", serial]),
      releaseControl: async () => calls.push(["release", serial]),
      act: async ({ actionId, action }) => {
        calls.push(["act", serial, action.type])
        if (actionId === "lost") throw Error("private transport error")
        return { status: "accepted", actionId }
      },
      wait: async ({ actionId }) => ({ actionId, status: "matched" }),
      cancel: async ({ actionId }) => ({ actionId, status: "cancelled" }),
      close: async () => calls.push(["close", serial]),
      ...overrides,
    }
  }
  const server = new DeviceMcp(
    new Map([
      ["left", open("left")],
      ["right", open("right")],
    ]),
    text,
  )
  t.after(() => server.close())
  const rpc = (method, params) => server.receive({ jsonrpc: "2.0", method, id: 1, params })
  const tool = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result
  assert((await rpc("tools/list")).error)
  const handshake = await rpc("initialize", { protocolVersion: "2025-11-25" })
  assert.equal(handshake.result.protocolVersion, "2025-11-25")
  await server.receive({ jsonrpc: "2.0", method: "notifications/initialized" })
  assert.deepEqual(
    (await rpc("tools/list")).result.tools.map((t) => t.name),
    contract.control,
  )
  return { server, tool, calls, rpc }
}
const left = { targetId: "left" }
const act = {
  ...left,
  actionId: "1",
  observationId: "left-o",
  action: { type: "activate", target: { ref: "a" } },
}

test("ordered IDs survive 4096 writes without losing uncertain receipts or accepting gaps as submitted", async (t) => {
  let writes = 0
  const { tool } = await connect(t, false, {
    act: async ({ actionId }) => {
      writes++
      if (actionId === "rk.seq.2") throw Error("lost")
      return { actionId, status: "dispatched" }
    },
  })
  const submit = async (i) => {
    await tool("observe", left)
    return tool("act", { ...act, actionId: `rk.seq.${i}` })
  }
  assert.equal((await submit(2)).structuredContent.status, "unknown")
  assert((await tool("wait", { ...left, actionId: "rk.seq.1" })).isError)
  assert.equal((await submit(1)).structuredContent.status, "dispatched")
  for (let i = 3; i <= 4100; i++)
    assert.equal((await submit(i)).structuredContent.status, "dispatched")
  assert((await submit(2)).isError)
  assert((await submit(4100)).isError)
  assert.equal(
    (await tool("wait", { ...left, actionId: "rk.seq.2" })).structuredContent.status,
    "matched",
  )
  assert((await tool("cancel", { ...left, actionId: "rk.seq.4101" })).isError)
  assert.equal(writes, 4100)
})

test("only the operator's targets and validated actions reach host methods", async (t) => {
  const { tool, calls, server, rpc } = await connect(t)
  assert.deepEqual((await tool("describe", {})).structuredContent.targets, ["left", "right"])
  assert.equal((await tool("observe", { targetId: "other" })).isError, true)
  assert.equal((await tool("observe", { ...left, serial: "other" })).isError, true)
  assert((await rpc("tools/call", { name: "invoke" })).error)
  assert.deepEqual(calls, [])
  const view = await tool("observe", left)
  assert(!JSON.stringify(view).includes("hidden"))
  for (const action of [
    { type: "activate", target: { ref: "b" } },
    { type: "tap", target: { x: 10, y: 1 } },
    { type: "input.key", params: { code: 3 } },
    { type: "typeText", text: "x" },
    { type: "activate", target: { ref: "a" }, params: {} },
  ])
    assert.equal((await tool("act", { ...act, action })).isError, true)
  assert.deepEqual(calls, [["open", "left"]])
  await tool("observe", { targetId: "right" })
  assert.equal((await tool("act", { ...act, targetId: "right" })).isError, true)
  const both = await Promise.all([
    tool("act", act),
    tool("act", { ...act, targetId: "right", observationId: "right-o" }),
  ])
  assert(both.every((v) => v.structuredContent.status === "matched"))
  assert.equal((await tool("act", act)).isError, true)
  assert.equal((await tool("wait", { ...left, actionId: "1" })).structuredContent.status, "matched")
  assert.equal(
    (await tool("cancel", { ...left, actionId: "1" })).structuredContent.status,
    "cancelled",
  )
  assert.equal(calls.filter(([op]) => op === "release").length, 2)
  await server.close()
  assert.equal(calls.filter(([op]) => op === "close").length, 2)
})

test("lost result stays queryable and cannot be submitted again", async (t) => {
  const { tool, calls } = await connect(t, true)
  await tool("observe", left)
  const input = { ...act, actionId: "lost", action: { type: "typeText", text: "x" } }
  const result = await tool("act", input)
  assert.equal(result.structuredContent.status, "unknown")
  assert(!JSON.stringify(result).includes("private"))
  await tool("observe", left)
  assert.equal((await tool("act", input)).isError, true)
  assert.equal(
    (await tool("wait", { ...left, actionId: "lost" })).structuredContent.status,
    "matched",
  )
  assert.equal(calls.filter(([op]) => op === "act").length, 1)
  assert.equal(calls.at(-1)[0], "release")
})

test("delayed and failed observations cannot restore an older action target", async (t) => {
  const late = Promise.withResolvers()
  const started = Promise.withResolvers()
  const screen = (observationId) => ({ observationId, surfaceId: "main", width: 10, height: 20 })
  let reads = 0
  const { tool, calls } = await connect(t, false, {
    observe: async () => {
      reads++
      if (reads === 1) {
        started.resolve()
        return late.promise
      }
      if (reads === 4) throw Error("device offline")
      return screen(String(reads))
    },
  })
  const pending = tool("observe", left)
  await started.promise
  const latest = await tool("observe", left)
  assert.equal(latest.structuredContent.observationId, "2")
  late.resolve(screen("1"))
  assert.equal((await pending).isError, true)
  const tap = (observationId) =>
    tool("act", {
      ...left,
      observationId,
      actionId: observationId,
      action: { type: "tap", target: { x: 1, y: 2 } },
    })
  assert.equal((await tap("1")).isError, true)
  assert.equal((await tap("2")).structuredContent.status, "matched")
  await tool("observe", left)
  assert.equal((await tool("observe", left)).isError, true)
  assert.equal((await tap("3")).isError, true)
  assert.equal(calls.filter(([op]) => op === "act").length, 1)
})

test("observe supplies local hints without renaming actions or accepting hints as references", async (t) => {
  const menu = {
    name: "More",
    role: "image",
    clickable: true,
    visible: true,
    sensitive: false,
    enabled: true,
  }
  const { tool, calls } = await connect(t, false, {
    observe: async () => ({
      observationId: "left-o",
      surfaceId: "main",
      width: 100,
      height: 200,
      nodes: [
        { ...menu, parent: "p", ref: "a" },
        { ...menu, parent: "p", ref: "add", role: "button", name: "Add" },
        { ...menu, parent: "q", ref: "b" },
        { ...menu, parent: "q", ref: "s", role: "button", name: "secret", sensitive: true },
      ],
    }),
  })
  const result = await tool("observe", left)
  assert(!JSON.stringify(result).includes("secret"))
  assert.deepEqual(
    result.structuredContent.nodes.map(({ name, hint }) => [name, hint]),
    [
      ["More", "1/2 · Add"],
      ["Add", undefined],
      ["More", "2/2"],
    ],
  )
  const bad = { ...act, action: { type: "activate", target: { ref: "1/2 · Add" } } }
  assert.equal((await tool("act", bad)).isError, true)
  assert.deepEqual(calls, [["open", "left"]])
  assert.equal((await tool("act", act)).structuredContent.status, "matched")
})

test("control details are opt-in, typed, and scoped to the current safe observation", async (t) => {
  const row = {
    role: "button",
    name: "Open",
    visible: true,
    sensitive: false,
    enabled: true,
    editable: false,
    clickable: true,
    text: "omit-me",
  }
  let reads = 0
  const { tool, rpc } = await connect(t, false, {
    observe: async () => ({
      surfaceId: "main",
      observationId: `o${++reads}`,
      width: 100,
      height: 200,
      nodes: [
        { ...row, ref: "a", text: "Yoga", longClickable: false },
        { ...row, ref: "b", text: "Books", clickable: false, longClickable: true },
        { ...row, ref: "editor", editable: true },
        { ...row, ref: "unknown", editable: undefined },
        { ...row, ref: "static", clickable: false },
        { ...row, ref: "bad", text: { nested: "omit-me" }, longClickable: "yes" },
        { ...row, ref: "hidden", visible: false },
        { ...row, ref: "unsafe", sensitive: true },
        { ...row, ref: "unstated", sensitive: undefined },
      ],
    }),
  })
  const list = (await rpc("tools/list")).result.tools
  const schema = list.find((t) => t.name === "observe").inputSchema
  assert.deepEqual(schema.required, ["targetId"])
  assert.equal(schema.properties.controlDetails.type, "boolean")
  const clean = async (args) => {
    const result = await tool("observe", args)
    const projected = JSON.parse(JSON.stringify(result.structuredContent))
    assert.deepEqual(JSON.parse(result.content[0].text), projected)
    assert(!JSON.stringify(result).includes("omit-me"))
    return projected.nodes
  }
  const basic = await clean(left)
  assert(basic.every((n) => !("text" in n) && !("longClickable" in n)))
  assert.equal((await tool("observe", { ...left, controlDetails: "true" })).isError, true)
  assert.equal(reads, 1)
  const detailed = await clean({ ...left, controlDetails: true })
  assert.deepEqual(
    detailed.map(({ ref }) => ref),
    ["a", "b", "editor", "unknown", "static", "bad"],
  )
  assert.deepEqual(
    detailed.map(({ text, longClickable, commonRole, ...rest }) => rest),
    basic,
  )
  assert.deepEqual(
    detailed.slice(0, 2).map((n) => [n.text, n.longClickable]),
    [
      ["Yoga", false],
      ["Books", true],
    ],
  )
  assert(detailed.slice(2).every((n) => !("text" in n) && !("longClickable" in n)))
  assert.deepEqual(await clean({ ...left, controlDetails: false }), basic)
  assert.deepEqual(await clean(left), basic)
})
