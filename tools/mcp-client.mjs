import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"

export function client(...args) {
  const proc = spawn(process.execPath, ["packages/agent/dist/server.js", "--stdio", ...args], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 120000,
  })
  const done = once(proc, "close")
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  let seq = 0
  function send(method, params, id) {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, id, params })}\n`)
  }
  async function rpc(method, params) {
    send(method, params, ++seq)
    const line = await lines.next()
    assert(!line.done, "Unexpected EOF")
    const reply = JSON.parse(line.value)
    assert.equal(reply.id, seq)
    assert(reply.result, "RPC failed")
    return reply.result
  }
  async function tool(name, args, expectedError) {
    const response = await rpc("tools/call", { name, arguments: args })
    if (expectedError) {
      assert.equal(response.isError, true)
      assert.equal(response.content[0].text, expectedError)
      return
    }
    if (response.isError) throw new Error(`${name} ${response.content[0].text}`)
    return response.structuredContent
  }

  return {
    rpc,
    send,
    tool,
    async close() {
      proc.stdin.end()
      const [code] = await done
      assert.equal(code, 0)
    },
  }
}
