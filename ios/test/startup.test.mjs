import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { launch } from "../src/runner.mjs"

// Stand in for Xcode without selecting a device. Record only the port, never
// the per-launch credential. Keep the child alive until the launcher stops it.
async function fixture(t, script) {
  const dir = await mkdtemp(join(tmpdir(), "reinkit-startup-test-"))
  const path = process.env.PATH
  t.after(async () => {
    process.env.PATH = path
    await rm(dir, { recursive: true, force: true })
  })
  const plan = join(dir, "ports")
  await writeFile(plan, "")
  await writeFile(
    join(dir, "xcodebuild"),
    `#!/bin/sh
ports="$3"
echo "$TEST_RUNNER_REINKIT_PORT" >> "$ports"
${script}
exec sleep 15
`,
    { mode: 0o700 },
  )
  process.env.PATH = `${dir}:${path}`
  const controller = new AbortController()
  t.after(() => controller.abort())
  const ports = async () =>
    (await readFile(plan, "utf8")).trim().split("\n").filter(Boolean).map(Number)
  async function waitPort() {
    for (let i = 0; i < 200; i++) {
      const [port] = await ports()
      if (port) return port
      await sleep(10)
    }
    assert.fail("Xcode was never launched")
  }
  return {
    start: () => launch("fixture", { plan }, controller.signal),
    controller,
    ports,
    waitPort,
  }
}

async function bind(port) {
  const server = createServer()
  server.listen(port, "127.0.0.1")
  await once(server, "listening")
  server.close()
}

test("the simulator port is reserved before Xcode starts and released on cancellation", async (t) => {
  const { start, controller, waitPort, ports } = await fixture(t, "")
  const cancelled = assert.rejects(start(), /已取消/)
  const port = await waitPort()
  await assert.rejects(bind(port), { code: "EADDRINUSE" })
  controller.abort()
  await cancelled
  await bind(port)
  assert.deepEqual(await ports(), [port])
})

test("only a successful empty run gets a single retry", async (t) => {
  const { start, ports } = await fixture(t, "exit 0")
  await assert.rejects(start(), /without connecting/)
  const attempts = await ports()
  assert.equal(attempts.length, 2)
  for (const port of attempts) await bind(port)
})

test("an Xcode error is not retried", async (t) => {
  const { start, ports } = await fixture(t, "exit 65")
  await assert.rejects(start(), /runner unavailable/)
  assert.equal((await ports()).length, 1)
})

test("a connection closed during authentication never starts another Runner", async (t) => {
  const { start, ports, waitPort } = await fixture(t, "")
  const failed = assert.rejects(start(), /Connection closed/)
  const peer = createConnection(await waitPort(), "127.0.0.1")
  await once(peer, "connect")
  peer.end()
  await failed
  assert.equal((await ports()).length, 1)
})
