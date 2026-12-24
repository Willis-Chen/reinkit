import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import test from "node:test"
import { decodeFrame, decodeServerMessage, encodeRequest } from "@reinkit/protocol"

test("TS requests → JVM wire peer → TS replies, errors and unsigned PTS", () => {
  const { calls, bad, invalid } = JSON.parse(readFileSync("protocol/fixtures/control.json", "utf8"))
  const input = Object.entries(calls).map(([method, [params]]) =>
    encodeRequest({ jsonrpc: "2.0", id: method, method, params }),
  )
  const rejected = bad
    .map(([method, params]) => [
      JSON.stringify({ jsonrpc: "2.0", id: "bad", method, params }),
      -32602,
    ])
    .concat(invalid)
  const requests = [...input, ...rejected.map(([text]) => text)]
  const peer = spawnSync(
    process.env.REINKIT_TEST_JAVA,
    ["-cp", process.env.REINKIT_TEST_CLASSPATH, "dev.reinkit.core.InteropPeer"],
    { encoding: "utf8", input: `${requests.join("\n")}\n`, timeout: 15000 },
  )
  assert.equal(peer.status, 0, peer.error?.message ?? peer.stderr)
  const lines = peer.stdout.trimEnd().split(/\r?\n/)
  assert.equal(lines.length, requests.length + 1)
  for (const [method, [, expected]] of Object.entries(calls)) {
    const reply = decodeServerMessage(lines.shift(), (id) => id)
    assert.equal(reply.id, method)
    assert.deepEqual(reply.result, expected)
  }
  for (const [, code] of rejected) {
    const reply = decodeServerMessage(lines.shift(), () => undefined)
    assert.equal(reply.error.code, code)
  }
  assert.equal(decodeFrame("video", Buffer.from(lines.shift(), "base64")).ptsUs, 2n ** 64n - 1n)
})
