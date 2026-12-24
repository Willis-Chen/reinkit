import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { createInterface } from "node:readline"

const contract = JSON.parse(
  readFileSync(new URL("../protocol/fixtures/mcp.json", import.meta.url), "utf8"),
)

export async function verifyMcp(home, targets) {
  const base = "apps/monitor/macos/build/Smoke.app/Contents"
  const relay = spawn(
    `${base}/MacOS/node`,
    [`${base}/Resources/node_modules/@reinkit/agent/dist/relay.js`],
    {
      env: { ...process.env, HOME: home },
      timeout: 16000,
      stdio: ["pipe", "pipe", "inherit"],
    },
  )
  const done = once(relay, "close")
  const lines = createInterface({ input: relay.stdout })[Symbol.asyncIterator]()
  let id = 0
  const send = (data) => relay.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...data })}\n`)
  async function invokeAll(method, calls) {
    const pending = new Map()
    const results = []
    for (const [index, params] of calls.entries()) {
      pending.set(++id, index)
      send({ id, method, params })
    }
    while (pending.size) {
      const message = await lines.next()
      assert(!message.done, "relay closed")
      const response = JSON.parse(message.value)
      assert(pending.has(response.id), "unexpected MCP response")
      assert(response.result, "MCP request failed")
      results[pending.get(response.id)] = response.result
      pending.delete(response.id)
    }
    return results
  }
  const invoke = async (method, params) => (await invokeAll(method, [params]))[0]
  const tool = (name, args) => invoke("tools/call", { name, arguments: args })
  const each = (name, args) =>
    invokeAll(
      "tools/call",
      args.map((item) => ({ name, arguments: item })),
    )
  try {
    const init = await invoke("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "smoke", version: "1" },
    })
    assert(init.capabilities.tools)
    send({ method: "notifications/initialized" })
    assert.deepEqual(
      (await invoke("tools/list")).tools.map((t) => t.name),
      contract.control,
    )
    const list = await tool("describe", {})
    assert.deepEqual(list.structuredContent.targets, [...targets].sort())
    assert((await tool("observe", { targetId: "not-shared" })).isError)
    const views = await each(
      "observe",
      targets.map((targetId) => ({ targetId })),
    )
    const commands = views.map(({ structuredContent: view }, index) => {
      const targetId = targets[index]
      assert.equal(view?.targetId, targetId)
      const button = view.nodes.find(
        (n) =>
          n.name === "ReinKit button" &&
          (targetId.startsWith("ios:") ? n.role === "Button" && n.enabled : n.clickable),
      )
      assert(button)
      return {
        targetId,
        observationId: view.observationId,
        actionId: "test",
        action: { type: "activate", target: { ref: button.ref } },
      }
    })
    for (const [i, reply] of (await each("act", commands)).entries()) {
      assert.equal(reply.structuredContent?.targetId, targets[i])
      assert.equal(reply.structuredContent?.status, "dispatched")
    }
    assert((await each("act", commands)).every((reply) => reply.isError))
    console.log("PASS MCP relay, scoped concurrent actions and replay rejection", targets.length)
  } finally {
    relay.stdin.end()
    const [code] = await done
    assert.equal(code, 0)
  }
}
