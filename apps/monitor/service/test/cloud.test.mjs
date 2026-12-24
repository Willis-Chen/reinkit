import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as settle } from "node:timers/promises"
import { CloudWall } from "../dist/cloud.js"

const item = { platform: "android", serial: "A", model: "test", version: "14", borrowed: false }
const list = {
  type: "cloudList",
  mine: false,
  request: "page",
  page: 1,
  query: "",
  platform: item.platform,
}
const add = { type: "cloudAdd", request: list.request, serial: item.serial }
const select = {
  type: "select",
  serial: "cloud://1",
  id: 1,
  platform: item.platform,
  quality: "medium",
  codec: "avc1",
}

function setup(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1800000000000 })
  const messages = [],
    calls = [],
    previews = []
  let nth = 0
  const lease = {
    owned: true,
    expiresAt: Date.now() + 90_000,
    async check() {
      calls.push("check")
    },
    async release() {
      calls.push("release")
    },
    async addresses() {
      calls.push("resolve")
      return [`address-${++nth}`]
    },
  }
  const provider = {
    async list() {
      return { items: [item], pageSize: 24, total: 1 }
    },
    async acquire() {
      calls.push("acquire")
      return lease
    },
    async close() {
      calls.push("closed")
    },
  }
  const fake = { open: async (_item, address) => ({ target: address }) }
  const wall = new CloudWall(
    provider,
    async (event) => {
      messages.push(event)
    },
    async () => {},
    (send, device, signal) => {
      const commands = []
      const preview = {
        send,
        device,
        signal,
        commands,
        async dispatch(c) {
          commands.push(c)
        },
        async close() {
          calls.push("detach")
        },
      }
      previews.push(preview)
      return preview
    },
    (...args) => fake.open(...args),
  )
  async function start() {
    await wall.dispatch(list)
    await wall.dispatch(add)
    await wall.dispatch(select)
    await settle()
  }
  async function tick(ms) {
    t.mock.timers.tick(ms)
    await settle()
  }
  return { provider, lease, messages, calls, wall, start, tick, previews, fake }
}

test("a dead proxy is replaced in place; retired frames and user actions are not replayed", async (t) => {
  const { start, wall, tick, calls, fake, previews, messages } = setup(t)
  fake.open = async (_item, address) => {
    if (address === "address-1") throw Error("network")
    return { target: address }
  }
  await start()
  assert.equal(previews.length, 0)
  await tick(1000)
  const first = previews[0]
  assert.equal(first.device.target, "address-2")
  await first.send({ type: "format", quality: "high", codec: "hvc1" })
  await first.send({ type: "frame" })
  await wall.dispatch({ ...select, type: "navigate", stream: "old", key: "home" })
  await first.send({ type: "error" })
  assert.ok(first.signal.aborted)
  await first.send({ type: "frame" })
  await wall.dispatch({ ...select, type: "navigate", stream: "old", key: "back" })
  await tick(1000)
  assert.equal(wall.devices()[0].targetId, "cloud://1")
  assert.equal(messages.filter((e) => e.type === "frame").length, 1)
  assert.deepEqual(previews[1].commands, [
    { ...select, serial: "address-3", quality: "high", codec: "hvc1" },
  ])
  await wall.dispatch({ type: "cloudRelease", serial: "cloud://1" })
  await tick(90000)
  await wall.close()
  assert.deepEqual(calls, [
    "acquire",
    "resolve",
    "resolve",
    "detach",
    "resolve",
    "detach",
    "release",
    "closed",
  ])
})

test("time limit kills a stalled attempt and maintenance still runs during handshake", async (t) => {
  const { fake, lease, tick, wall, start, calls, previews, messages } = setup(t)
  const slow = Promise.withResolvers()
  let signal
  fake.open = async (_item, _address, s) => {
    signal = s
    return slow.promise
  }
  lease.check = async () => {
    calls.push("check")
    lease.expiresAt = 1800000120000
  }
  await start()
  await tick(30000)
  assert.ok(calls.includes("check"))
  await tick(61000)
  assert.equal(signal.aborted, false)
  await tick(30000)
  assert.ok(signal.aborted)
  slow.resolve({ target: "late" })
  await settle()
  assert.equal(previews.length, 0)
  assert.equal(wall.devices().length, 0)
  assert.ok(messages.some((e) => e.type === "cloudLost"))
  await wall.close()
  assert.ok(!calls.includes("release"))
})

test("lost ownership stops access and cancels reconnect", async (t) => {
  const { lease, tick, wall, start, calls, previews } = setup(t)
  await start()
  lease.check = async () => {
    throw Error("LEASE_LOST")
  }
  await tick(30000)
  assert.ok(previews[0].signal.aborted)
  await tick(70000)
  assert.deepEqual(calls, ["acquire", "resolve", "detach"])
  assert.deepEqual(wall.devices(), [])
  await wall.close()
})

test("a permanent error waits for explicit reconnect; no second claim", async (t) => {
  const { start, wall, tick, previews, calls } = setup(t)
  await start()
  await previews[0].send({ type: "error", retryable: false, id: 1 })
  await tick(31000)
  assert.equal(previews.length, 1)
  await wall.dispatch({ ...select, type: "cloudReconnect" })
  await settle()
  assert.equal(previews.length, 2)
  await wall.dispatch({ ...select, type: "stop" })
  await wall.dispatch({ ...select, type: "cloudReconnect" })
  await settle()
  assert.equal(previews.length, 3)
  assert.equal(calls.filter((c) => c === "acquire").length, 1)
  await wall.close()
})

test("late results cannot replace a current page or complete a cancelled login", async (t) => {
  const { provider, wall, messages, calls } = setup(t)
  const slow = Promise.withResolvers()
  provider.list = async ({ page }) =>
    page === 1 ? slow.promise : { items: [], total: 0, pageSize: 24 }
  const first = wall.dispatch(list)
  await wall.dispatch({ ...list, request: "new", page: 2 })
  slow.resolve({ items: [item] })
  await first
  await wall.dispatch(add)
  assert.equal(messages.filter((m) => m.type === "cloudPage").length, 1)
  assert.ok(messages.at(-1).message)
  assert.deepEqual(calls, [])
  const login = Promise.withResolvers()
  provider.login = async (prompt) => {
    await login.promise
    await prompt("https://example.invalid/")
  }
  const task = wall.dispatch({ type: "cloudLogin", request: "login" })
  await wall.dispatch({ type: "cloudCancel" })
  login.resolve()
  await task
  assert.ok(!messages.some((m) => m.request === "login"))
  await wall.close()
})

test("exit during acquisition leaves a late grant in the user inventory", async (t) => {
  const { lease, provider, wall, calls } = setup(t)
  const slow = Promise.withResolvers()
  provider.acquire = async () => {
    calls.push("acquire")
    return slow.promise
  }
  await wall.dispatch(list)
  const pending = wall.dispatch(add)
  await wall.dispatch(add)
  const closing = wall.close()
  slow.resolve(lease)
  await Promise.all([pending, closing])
  assert.deepEqual(calls, ["acquire", "closed"])
  assert.deepEqual(wall.devices(), [])
})

test("inaccessible lease is isolated from other devices on the wall", async (t) => {
  const { provider, wall, lease, start, tick, previews, messages } = setup(t)
  const next = { ...item, serial: "B", platform: "harmony", borrowed: true }
  await start()
  provider.list = async () => ({ items: [next], total: 1, pageSize: 24 })
  provider.acquire = async () => ({ ...lease, owned: false, release: async () => {} })
  await wall.dispatch({ ...list, mine: true, platform: "harmony" })
  await wall.dispatch({ ...add, serial: "B" })
  await wall.dispatch({ ...select, id: 2, serial: "cloud://2", platform: "harmony" })
  await settle()
  lease.check = async () => {
    throw Error("LEASE_LOST")
  }
  await tick(30000)
  assert.equal(wall.devices()[0].cloudOwned, false)
  assert.ok(!previews[1].signal.aborted)
  assert.ok(messages.some((m) => m.type === "cloudLost"))
  assert.ok(!messages.some((m) => m.type === "cloudWarning"))
  await wall.close()
})

test("Companion waits for video; a blocked installer never stalls frames, touch or renewal", async (t) => {
  const { start, fake, wall, previews, calls, messages, tick } = setup(t)
  const prompt = Promise.withResolvers()
  let attempts = 0
  fake.open = async () => ({
    target: "a",
    prepareCompanion: () => {
      attempts++
      return prompt.promise
    },
  })
  await start()
  const preview = previews[0]
  await preview.send({ type: "format", id: 1, quality: "medium", codec: "avc1" })
  assert.equal(attempts, 0)
  await preview.send({ type: "frame", id: 1 })
  await settle()
  assert.equal(attempts, 1)
  await preview.send({ type: "frame", id: 1 })
  await wall.dispatch({ ...select, type: "pointer", phase: "down", stream: "s", x: 0.5, y: 0.5 })
  assert.equal(preview.commands.at(-1).type, "pointer")
  assert.equal(messages.filter((e) => e.type === "frame").length, 2)
  await tick(30000)
  assert.ok(calls.includes("check"))
  prompt.reject(Error("denied"))
  await settle()
  assert.equal(messages.at(-1).type, "cloudCompanion")
  assert.ok(!preview.signal.aborted)
  await preview.send({ type: "error" })
  await tick(1000)
  await previews[1].send({ type: "frame", id: 1 })
  assert.equal(attempts, 1)
  assert.equal(messages.filter((e) => e.type === "error").length, 0)
  await wall.close()
})

test("removing a tile cancels pending Companion work and ignores a late outcome", async (t) => {
  const { start, fake, wall, previews, calls, messages } = setup(t)
  const prompt = Promise.withResolvers()
  fake.open = async () => ({ target: "a", prepareCompanion: () => prompt.promise })
  await start()
  await previews[0].send({ type: "frame", id: 1 })
  await settle()
  await wall.dispatch({ type: "cloudRemove", serial: select.serial })
  assert.ok(previews[0].signal.aborted)
  assert.equal(calls.at(-1), "detach")
  const count = messages.length
  prompt.resolve("installed")
  await settle()
  assert.equal(messages.length, count)
  await wall.close()
})

test("cloud recovery runs once after the first frame, only while UI automation is unavailable", async (t) => {
  const { start, lease, wall, previews, messages, fake } = setup(t)
  lease.androidAutomationProcesses = ["sample.automation:helper"]
  let tries = 0,
    stops = 0
  fake.open = async () => ({
    target: "a",
    recoverAutomation: async (l, id) => {
      assert.equal(l, lease)
      assert.equal(id, "runtime")
      tries++
      return true
    },
    stopForUpdate: async () => {
      stops++
    },
    prepareCompanion: async () => "present",
  })
  await start()
  const p = previews[0]
  p.androidRuntime = {
    binding: { runtimeId: "runtime" },
    describe: async () => ({
      capabilities: {
        "ui.observe": { state: "unavailable" },
        "ui.shell": { state: "unavailable" },
        "android.companion": { state: "unavailable", reason: "retry_exhausted" },
      },
    }),
  }
  assert.equal(tries, 0)
  await p.send({ type: "frame" })
  await p.send({ type: "frame" })
  await settle()
  assert.equal(tries, 1)
  assert.equal(stops, 0)
  assert.ok(messages.some((e) => e.type === "cloudTreeReady"))
  assert.ok(
    messages.some(
      (e) => e.type === "cloudCompanion" && e.retryable && /重启 Runtime/.test(e.message),
    ),
  )
  await wall.dispatch({ ...select, type: "cloudRepair", id: 9 })
  assert.equal(stops, 0)
  await wall.dispatch({ ...select, type: "cloudRepair" })
  assert.equal(stops, 1)
  await wall.close()
})

test("upgrading an editor-only Shell refreshes Companion after video and retains the lease", async (t) => {
  const { start, wall, tick, calls, fake, previews, messages } = setup(t)
  const installs = []
  fake.open = async () => ({
    target: "a",
    prepareCompanion: async (replace) => {
      installs.push(replace)
      return replace ? "installed" : "present"
    },
    stopForUpdate: async (id) => calls.push(`stop ${id}`),
  })
  const showFrame = async (index) => {
    const preview = previews[index]
    preview.androidRuntime = {
      binding: { runtimeId: `runtime-${index}` },
      describe: async () => ({
        capabilities: {
          "input.text": {
            state: "ready",
            constraints: { editorObservation: true, ...(index && { directKeyboard: true }) },
          },
          "android.companion": { state: "ready" },
        },
      }),
    }
    await preview.send({ type: "frame" })
    await settle()
  }
  await start()
  await showFrame(0)
  assert.equal(messages.at(-1).retryable, true)
  assert.deepEqual(installs, [false])
  await wall.dispatch({ ...select, type: "cloudRepair" })
  await tick(1000)
  assert.deepEqual(installs, [false])
  await showFrame(1)
  assert.equal(messages.at(-1).retryable, false)
  assert.deepEqual(installs, [false, true])
  assert.equal(calls.filter((op) => op === "stop runtime-0").length, 1)
  assert.equal(calls.filter((op) => op === "acquire").length, 1)
  assert(!calls.includes("release"))
  await wall.close()
})

for (const mode of ["shutdown", "disconnect"]) {
  test(`${mode} stops renewal and video without returning the device`, async (t) => {
    const { wall, calls, previews, start, tick } = setup(t)
    await start()
    if (mode === "disconnect") {
      await wall.dispatch({ type: "cloudRemove", serial: select.serial })
      await tick(120000)
    }
    await wall.close()
    await tick(120000)
    assert.ok(previews[0].signal.aborted)
    assert.deepEqual(wall.devices(), [])
    assert.deepEqual(calls, ["acquire", "resolve", "detach", "closed"])
  })
}

test("an explicit return survives immediate shutdown and runs only once", async (t) => {
  const { wall, lease, calls, start } = setup(t)
  const pending = Promise.withResolvers()
  lease.owned = false
  lease.release = async () => {
    calls.push("release")
    await pending.promise
  }
  await start()
  const command = { type: "cloudRelease", serial: select.serial }
  const first = wall.dispatch(command)
  const second = wall.dispatch(command)
  const closing = wall.close()
  await settle()
  assert.deepEqual(calls, ["acquire", "resolve", "detach", "release"])
  pending.resolve()
  await Promise.all([first, second, closing])
  assert.deepEqual(calls, ["acquire", "resolve", "detach", "release", "closed"])
})

test("an unconfirmed explicit return warns once and is not replayed at exit", async (t) => {
  const { wall, lease, messages, calls, start } = setup(t)
  lease.release = async () => {
    calls.push("release")
    throw Error("ambiguous")
  }
  await start()
  await wall.dispatch({ type: "cloudRelease", serial: select.serial })
  await wall.close()
  assert.deepEqual(calls, ["acquire", "resolve", "detach", "release", "closed"])
  assert.equal(
    messages.filter((m) => m.type === "cloudWarning" && /归还未确认/.test(m.message)).length,
    1,
  )
})
