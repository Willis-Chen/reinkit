import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"

async function fixture(t) {
  // Use a short path so the test stays below macOS's sockaddr_un limit.
  const home = mkdtempSync("/tmp/rk-local-")
  const socket = join(home, ".reinkit", "run", "mcp.sock")
  const adb = createServer((client) => {
    let request = ""
    client.on("data", (chunk) => {
      request += chunk
      if (request.length < 18) return
      assert.equal(request, "000ehost:devices-l")
      client.end("OKAY000ffixture device\n")
    })
  }).listen(0, "127.0.0.1")
  await once(adb, "listening")
  t.after(() => adb.close())
  const target = `adb://127.0.0.1:${adb.address().port}/fixture`
  const children = new Set()
  t.after(async () => {
    await Promise.all(
      [...children].map(async (child) => {
        const closed = once(child, "close")
        child.kill()
        await closed
      }),
    )
    rmSync(home, { recursive: true, force: true })
  })
  function start(argument = target) {
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "../dist/server.js"), "--control", argument],
      {
        env: { HOME: home },
        timeout: 7000,
      },
    )
    children.add(child)
    child.once("close", () => children.delete(child))
    const done = once(child, "close")
    const ready = Promise.race([
      once(child.stdout, "data").then(([data]) => String(data)),
      done.then(() => null),
    ])
    return { child, ready, done }
  }
  return { socket, home, start }
}

test("the stdio relay and Monitor share a private socket under the ReinKit home", async (t) => {
  const { home, socket, start } = await fixture(t)
  const service = start()
  assert.equal(await service.ready, "ready\n")
  assert.equal(lstatSync(socket).mode & 0o077, 0)
  assert(!existsSync(join(home, ".reinkit-monitor")))
  const relay = spawn(process.execPath, [join(import.meta.dirname, "../dist/relay.js")], {
    env: { HOME: home },
    timeout: 5000,
  })
  const response = createInterface({ input: relay.stdout })
  const closed = once(relay, "close")
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25" },
  }
  relay.stdin.write(`${JSON.stringify(request)}\n`)
  const { value } = await response[Symbol.asyncIterator]().next()
  assert.equal(JSON.parse(value).result.protocolVersion, request.params.protocolVersion)
  service.child.stdin.end()
  assert.equal((await service.done)[0], 0)
  assert.equal((await closed)[0], 0)
  assert(!existsSync(socket))
})

test("Monitor passes the allowlist privately and closing the pipe revokes access", async (t) => {
  const { socket, start } = await fixture(t)
  const service = start("--targets-stdin")
  const target = "hdcd://192.0.2.20:39002"
  assert.ok(!service.child.spawnargs.includes(target))
  service.child.stdin.write("[")
  service.child.stdin.write(`${JSON.stringify(target)}]\n`)
  assert.equal(await service.ready, "ready\n")
  service.child.stdin.end()
  assert.equal((await service.done)[0], 0)
  assert.equal(existsSync(socket), false)
  const corrupt = start("--targets-stdin")
  corrupt.child.stdin.end("[false]\n")
  assert.equal((await corrupt.done)[0], 1)
  assert.equal(existsSync(socket), false)
})

test("a second monitor cannot take over a running MCP service, but a crash is recoverable", async (t) => {
  const { socket, start } = await fixture(t)
  const first = start()
  assert.equal(await first.ready, "ready\n")
  const original = lstatSync(socket, { bigint: true })
  const other = start()
  assert.equal((await other.done)[0], 1)
  assert.equal(lstatSync(socket, { bigint: true }).ino, original.ino)
  first.child.kill("SIGKILL")
  await first.done
  assert(lstatSync(socket).isSocket())
  const fresh = start()
  assert.equal(await fresh.ready, "ready\n")
  fresh.child.stdin.end()
  assert.equal((await fresh.done)[0], 0)
  assert.equal(existsSync(socket), false)
})

test("a non-socket file at the MCP path stays untouched", async (t) => {
  const { home, socket, start } = await fixture(t)
  mkdirSync(join(home, ".reinkit", "run"), { mode: 0o700, recursive: true })
  writeFileSync(socket, "unrelated")
  assert.equal((await start().done)[0], 1)
  assert.equal(readFileSync(socket, "utf8"), "unrelated")
})
