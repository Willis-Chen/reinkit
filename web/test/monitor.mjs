import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createInterface } from "node:readline"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { BrowserDevice, sharedBrowsers, watchBrowser } from "@reinkit/host"
import { chromium } from "playwright-core"
import { activate, extension, fixture, grants, node, rpc } from "./fixture.mjs"

async function isolate(t) {
  const dir = await mkdtemp("/tmp/reinkit web-")
  process.env.REINKIT_WEB_DIR = dir
  t.after(() => rm(dir, { recursive: true, force: true }))
  return fixture(t)
}
async function until(condition) {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return
    await delay(25)
  }
  assert.fail("Timed out waiting for shared browser")
}
async function watch(t) {
  const targets = await sharedBrowsers()
  assert.equal(targets.length, 1)
  assert.equal(targets[0].platform, "web")
  let current
  const viewer = await watchBrowser(targets[0].serial, async (frame) => {
    current = frame
  })
  t.after(() => viewer.close())
  const wait = async (condition) => until(() => current && condition(current))
  await wait((f) => f.data.length > 0)
  assert.deepEqual([...current.data.subarray(0, 5)], [0, 0, 0, 1, 103])
  return {
    ...viewer,
    wait,
    get frame() {
      return current
    },
    send: (type, extra = {}) => viewer.command({ stream: current.stream, type, ...extra }),
  }
}
const intent = (actionId, view) => ({
  actionId,
  observationId: view.observationId,
  action: activate(view, "Confirm"),
})
const click = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox()
  return extension("pointer.click", { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) })
}

test("Monitor keeps takeover while sibling frames commit at different times", async (t) => {
  const { url, requests } = await isolate(t)
  const device = new BrowserDevice("web", { url: `${url}/siblings`, monitor: "takeover" })
  const preview = await device.openMonitorPreview(grants)
  t.after(() => preview.close())
  assert.equal(preview.act, undefined)
  const viewer = await watch(t)
  assert(await viewer.send("take"))
  await viewer.wait((f) => f.access === "held" && f.data.length)
  const before = viewer.frame.stream
  assert(await viewer.send("input", { action: extension("pointer.click", { x: 40, y: 30 }) }))
  await until(() => requests.includes("/second") && requests.includes("/delayed"))
  await viewer.wait((f) => f.stream !== before && f.data.length)
  assert.equal(viewer.frame.access, "held")
})

test(
  "stdio MCP and two viewers share one session without consuming observations",
  { timeout: 25000 },
  async (t) => {
    const { url } = await isolate(t)
    const child = spawn(
      process.execPath,
      [
        "web/mcp.mjs",
        "--url",
        url,
        "--viewport",
        "1920x1080",
        "--monitor",
        "--allow-takeover",
        "--engine",
        process.env.WEB_ENGINE ?? "chromium",
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    )
    t.after(() => {
      if (child.exitCode === null) child.kill()
    })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const { init, call } = rpc(async (request) => {
      child.stdin.write(`${JSON.stringify(request)}\n`)
      if (!request.id) return
      const line = await lines.next()
      assert(!line.done)
      return JSON.parse(line.value)
    })
    assert.equal((await init()).length, 5)
    const first = await call("observe")
    const a = await watch(t)
    const b = await watch(t)
    assert.deepEqual(
      [first.width, first.height, a.frame.width, a.frame.height],
      [1920, 1080, 1920, 1080],
    )
    assert.equal(a.frame.access, "available")
    assert.equal(a.frame.text, false)
    assert.equal((await call("act", intent("a", first))).status, "dispatched")
    const view = await call("observe")
    assert(node(view, "Submitted 1"))
    const previous = a.frame.stream
    assert.equal(await a.send("take"), true)
    await a.wait((f) => f.access === "held")
    await b.wait((f) => f.access === "busy")
    assert.equal(await b.send("take"), false)
    assert.equal(await b.send("release"), false)
    assert.equal(await a.send("input", { action: { type: "typeText", text: "test" } }), false)
    assert.equal(
      await a.send("input", {
        stream: previous,
        action: extension("pointer.click", { x: 1, y: 1 }),
      }),
      false,
    )
    await assert.rejects(call("act", intent("paused", view)), /HUMAN_CONTROL/)
    await assert.rejects(call("observe"), /HUMAN_CONTROL/)
    assert.equal((await call("describe")).reason, "HUMAN_CONTROL")
    assert.equal((await call("wait", { actionId: "a" })).status, "dispatched")
    assert.equal(await a.send("release"), true)
    await b.wait((f) => f.access === "available")
    const fresh = await call("observe")
    assert.equal((await call("act", intent("b", fresh))).status, "dispatched")
    assert(node(await call("observe"), "Submitted 2"))
    const exit = once(child, "exit")
    child.stdin.end()
    assert.deepEqual(await exit, [0, null])
    await Promise.all([a.closed, b.closed])
    assert.equal((await sharedBrowsers()).length, 0)
  },
)

test("watching is opt-in and scoped to the borrowed page, including origin changes", async (t) => {
  const { url } = await isolate(t)
  const other = await fixture(t)
  const browser = await chromium.launch({ chromiumSandbox: true })
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(url)
    await (await context.newPage()).goto(`${url}/second`)
    const session = await new BrowserDevice("p", { page, origins: [url] }).openSession({
      permissions: ["ui.observe"],
      required: [],
    })
    try {
      assert.equal((await sharedBrowsers()).length, 0)
      await assert.rejects(session.share("takeover"), /PERMISSION_DENIED/)
      await session.share("watch")
      const a = await watch(t)
      assert.equal(a.frame.access, "watch")
      assert.deepEqual(a.frame.surfaces, ["main"])
      assert.equal(await a.send("tab", { surfaceId: "tab2" }), false)
      assert.equal(await a.send("take"), false)
      assert.equal(await a.send("input", { action: await click(page.locator("#ok")) }), false)
      const before = a.frame.stream
      await page.goto(other.url)
      await a.wait((f) => !f.surfaces.length && !f.data.length)
      await page.goto(url)
      await a.wait((f) => f.data.length > 0 && f.stream !== before)
      await session.unshare()
      await a.closed
      assert.equal((await sharedBrowsers()).length, 0)
      assert(node(await session.observe({ surfaceId: "main" }), "Order A"))
    } finally {
      await session.close()
    }
    assert(!page.isClosed())
    assert.equal(context.pages().length, 2)
  } finally {
    await browser.close()
  }
})

test("viewer tab changes, input grants, fresh observations, resize and disconnect", async (t) => {
  const { url } = await isolate(t)
  const browser = await chromium.launch({ chromiumSandbox: true })
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(url)
    const second = await context.newPage()
    await second.goto(`${url}/second`)
    const session = await new BrowserDevice("web", {
      context,
      origins: [url],
      monitor: "takeover",
    }).openSession(grants)
    try {
      await session.acquireControl()
      const first = await session.observe({ surfaceId: "main" })
      const a = await watch(t)
      const b = await watch(t)
      assert.equal(await a.send("tab", { surfaceId: "tab2" }), true)
      await a.wait((f) => f.surfaceId === "tab2" && f.data.length > 0)
      assert.equal(b.frame.surfaceId, "main")
      assert.equal((await session.act(intent("before", first))).status, "dispatched")
      const old = await session.observe({ surfaceId: "main" })
      assert.equal(await a.send("take"), true)
      await a.wait((f) => f.access === "held")
      await assert.rejects(session.acquireControl(), /HUMAN_CONTROL/)
      assert.equal((await session.act(intent("blocked", old))).code, "HUMAN_CONTROL")
      const send = (action) => a.send("input", { action })
      assert.equal(a.frame.address, `${url}/second`)
      assert.equal(
        await send(extension("browser.navigate", { url: "https://blocked.invalid/" })),
        false,
      )
      assert.equal(await b.send("input", { action: extension("browser.back") }), false)
      assert.equal(await send(await click(second.locator('input[type="password"]'))), false)
      assert.equal(await send(await click(second.locator("input").first())), true)
      assert.equal(await send({ type: "typeText", text: "test" }), true)
      assert.equal(await second.locator("input").first().inputValue(), "test")
      assert.equal(await send(await click(second.locator("#ok"))), true)
      assert.deepEqual(await second.evaluate(() => window.hits), ["Order B"])
      assert.deepEqual(await page.evaluate(() => window.hits), ["Order A"])
      const stream = a.frame.stream
      await second.setViewportSize({ width: 900, height: 600 })
      await a.wait((f) => f.width === 900 && f.height === 600 && f.stream !== stream)
      assert.equal(
        await a.send("input", { stream, action: await click(second.locator("#ok")) }),
        false,
      )
      assert.equal(await a.send("release"), true)
      await session.acquireControl()
      assert.equal((await session.act(intent("old", old))).code, "STALE_OBSERVATION")
      assert.equal((await session.act(intent("blocked", old))).code, "HUMAN_CONTROL")
      await a.wait((f) => f.access === "available")
      const last = await session.observe({ surfaceId: "main" })
      assert.equal(await a.send("take"), true)
      await b.wait((f) => f.access === "busy")
      a.close()
      await b.wait((f) => f.access === "available")
      await session.acquireControl()
      assert.equal((await session.act(intent("post", last))).code, "STALE_OBSERVATION")
      const next = await session.observe({ surfaceId: "main" })
      assert.equal((await session.act(intent("new", next))).status, "dispatched")
      assert.equal(await page.evaluate(() => window.hits.length), 2)
    } finally {
      await session.close()
    }
    assert.equal(context.pages().length, 2)
  } finally {
    await browser.close()
  }
})

test(
  "takeover cancels pending dispatch and drains a sent click before enabling input",
  { timeout: 15000 },
  async (t) => {
    const { url } = await isolate(t)
    const browser = await chromium.launch({ chromiumSandbox: true })
    try {
      const page = await browser.newPage()
      await page.goto(url)
      const session = await new BrowserDevice("p", {
        page,
        origins: [url],
        monitor: "takeover",
      }).openSession(grants)
      try {
        const viewer = await watch(t)
        for (const sent of [false, true]) {
          await session.acquireControl()
          const view = await session.observe({ surfaceId: "main" })
          const block = Promise.withResolvers()
          const entered = Promise.withResolvers()
          // Gate only the driver boundary. The actual observation and click use Chromium.
          const method = sent ? "getByRef" : "ariaSnapshotJSON"
          const original = page[method].bind(page)
          if (sent) {
            page.getByRef = (...args) => {
              const locator = original(...args)
              const click = locator.click.bind(locator)
              locator.click = async (opts) => {
                entered.resolve()
                await block.promise
                return click(opts)
              }
              return locator
            }
          } else {
            page.ariaSnapshotJSON = async (opts) => {
              entered.resolve()
              await block.promise
              return original(opts)
            }
          }
          const actionId = sent ? "sent" : "pending"
          const action = session.act(intent(actionId, view))
          await entered.promise
          const taking = viewer.send("take")
          try {
            await until(
              async () =>
                (await session.describe()).capabilities["ui.observe"].reason === "HUMAN_CONTROL",
            )
            assert.notEqual(viewer.frame.access, "held")
          } finally {
            block.resolve()
            page[method] = original
          }
          assert.equal((await action).status, sent ? "dispatched" : "cancelled")
          assert.equal(await taking, true)
          await viewer.wait((f) => f.access === "held")
          assert.equal(await page.evaluate(() => window.hits.length), sent ? 1 : 0)
          assert.equal(await viewer.send("release"), true)
          await viewer.wait((f) => f.access === "available")
        }
      } finally {
        await session.close()
      }
    } finally {
      await browser.close()
    }
  },
)

test(
  "missing encoder only stops the preview and leaves the caller's session usable",
  { timeout: 12000 },
  async (t) => {
    const { url } = await isolate(t)
    const session = await new BrowserDevice("web", { url, monitor: "takeover" }).openSession(grants)
    const path = process.env.PATH
    try {
      const view = await session.observe({ surfaceId: "main" })
      await session.acquireControl()
      process.env.PATH = process.env.REINKIT_WEB_DIR
      let frames = 0
      const viewer = await watchBrowser(session.monitorId, async (frame) => {
        if (frame.data.length) frames++
      })
      await viewer.closed
      assert.equal(frames, 0)
      assert.equal((await session.act(intent("ok", view))).status, "dispatched")
      assert(node(await session.observe({ surfaceId: "main" }), "Submitted 1"))
    } finally {
      process.env.PATH = path
      await session.close()
    }
  },
)
