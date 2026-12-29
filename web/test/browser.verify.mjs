import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { DeviceMcp } from "@reinkit/agent"
import { BrowserDevice, BrowserProvider } from "@reinkit/host"
import { chromium } from "playwright-core"
import { activate, extension, fixture, grants, node, rpc } from "./fixture.mjs"

async function attached(t) {
  const { url, finishStream } = await fixture(t)
  const browser = await chromium.launch({ chromiumSandbox: true })
  t.after(() => browser.close())
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.goto(url)
  return {
    url,
    context,
    page,
    finishStream,
    device: new BrowserDevice("web", { page, origins: [url] }),
  }
}
function tools(session) {
  let n = 0
  const observe = (surfaceId = "main") => session.observe({ surfaceId })
  const act = (view, action, actionId = `a${++n}`) =>
    session.act({ observationId: view.observationId, actionId, action })
  const send = async (action, surfaceId) => act(await observe(surfaceId), action)
  return { observe, act, send }
}

test("a pending iframe may commit after DOMContentLoaded without relaxing authorization", async (t) => {
  const { url, requests } = await fixture(t)
  const session = await new BrowserDevice("web", { url: `${url}/frame` }).openSession(grants)
  t.after(() => session.close())
  assert(requests.includes("/delayed"))
  assert(node(await tools(session).observe(), "Delayed frame"))
})

test("a second redirect cannot contact a different local origin in either mode", async (t) => {
  const { url } = await fixture(t)
  const blocked = await fixture(t)
  const redirect = (target) => `${url}/redirect?${encodeURIComponent(target)}`
  const device = new BrowserDevice("web", {
    url: redirect(redirect(blocked.url)),
    monitor: "watch",
  })
  await assert.rejects(device.openSession(grants), /ORIGIN_DENIED/)
  await assert.rejects(device.openMonitorPreview(grants), /ORIGIN_DENIED/)
  assert.deepEqual(blocked.requests, [])
})

test("owned Chromium: isolation, event, receipt, input, screenshot, navigation, tab identity and cleanup", async (t) => {
  const { url } = await fixture(t)
  const provider = new BrowserProvider({ web: { url } })
  const device = await provider.ensureReady("web")
  const session = await device.openSession(grants)
  t.after(() => session.close())
  await assert.rejects(device.openSession(grants), /CONTROL_BUSY/)
  const { observe, send, act } = tools(session)
  const first = await observe()
  assert.deepEqual([first.width, first.height], [1280, 720])
  assert(!JSON.stringify(first).includes("fixture-private"))
  assert(!JSON.stringify(first).includes("fixture-editor"))
  assert(!JSON.stringify(first).includes("omit-query"))
  assert.equal((await act(first, activate(first, "Confirm"))).code, "CONTROL_REQUIRED")
  await session.acquireControl()
  const events = session.events()[Symbol.asyncIterator]()
  const next = events.next()
  const result = await act(first, activate(first, "Confirm"), "submit")
  assert.equal(result.status, "dispatched")
  assert.equal((await next).value.data.actionId, "submit")
  await events.return()
  assert.deepEqual(await act(first, activate(first, "Confirm"), "submit"), result)
  assert.equal((await act(first, activate(first, "Other"), "submit")).code, "ACTION_ID_CONFLICT")
  assert.equal((await session.wait({ actionId: "submit", timeoutMs: 1 })).status, "dispatched")
  assert.equal((await session.cancel({ actionId: "submit" })).status, "dispatched")
  const second = await observe()
  assert(node(second, "Submitted 1"))
  const img = await session.observe({ surfaceId: "main", include: ["image"] })
  assert.equal(img.nodes, undefined)
  assert.equal((await session.readBlob(img.image.blobId))[0], 137)
  const form = await observe()
  await assert.rejects(session.readBlob(img.image.blobId), /BLOB_UNAVAILABLE/)
  assert.equal(
    (await act(form, extension("browser.fill", { ref: node(form, "Name").ref, value: "hello" })))
      .status,
    "dispatched",
  )
  assert(!JSON.stringify(await observe()).includes("hello"))
  assert.equal(
    (await send(extension("browser.newTab", { url: `${url}/second` }))).status,
    "dispatched",
  )
  const tabs = (await session.describe()).surfaces
  assert.equal(tabs.length, 2)
  const id = tabs[1].surfaceId
  const a = await observe(),
    b = await observe(id)
  assert(node(a, "Order A") && node(b, "Order B"))
  assert.notEqual(node(a, "Confirm").ref, node(b, "Confirm").ref)
  assert.equal((await act(a, activate(a, "Confirm"))).code, "STALE_OBSERVATION")
  assert.equal((await act(b, activate(a, "Confirm"))).code, "STALE_OBSERVATION")
  assert.equal((await send(extension("browser.selectTab", { surfaceId: id }))).status, "dispatched")
  assert.equal((await send(extension("browser.closeTab"), id)).status, "dispatched")
  await assert.rejects(observe(id), /INVALID_SURFACE/)
  assert.equal((await send(extension("browser.closeTab"))).code, "LAST_SURFACE")
  assert.equal(
    (await send(extension("browser.navigate", { url: `${url}/second` }))).status,
    "dispatched",
  )
  assert(node(await observe(), "Order B"))
  assert.equal((await send(extension("browser.back"))).status, "dispatched")
  assert(node(await observe(), "Order A"))
  assert.equal((await send(extension("browser.forward"))).status, "dispatched")
  assert.equal((await send(extension("browser.reload"))).status, "dispatched")
  assert.equal(
    (await send(extension("pointer.scroll", { deltaX: 0, deltaY: 1100 }))).status,
    "dispatched",
  )
  await session.close()
  await assert.rejects(observe(), /SESSION_CLOSED/)
  const reopened = await device.openSession(grants)
  try {
    assert(node(await reopened.observe({ surfaceId: "main" }), "Ready"))
  } finally {
    await reopened.close()
  }
})

test("attached page: refuse stale DOM, contextual changes, released control, and concurrent connections", async (t) => {
  const { device, page, url, context } = await attached(t)
  const other = await context.newPage()
  await other.goto(`${url}/second`)
  const session = await device.openSession(grants)
  const { observe, act, send } = tools(session)
  try {
    assert.equal((await session.describe()).surfaces.length, 1)
    await assert.rejects(
      new BrowserDevice("other", { context, origins: [url] }).openSession(grants),
      /CONTROL_BUSY/,
    )
    await session.acquireControl()
    const old = await observe()
    await page.locator("h1").evaluate((h) => {
      h.textContent = "Order C"
    })
    assert.equal((await act(old, activate(old, "Confirm"))).code, "STALE_OBSERVATION")
    const previous = await observe()
    await page.locator("#extra").evaluate((b) => b.replaceWith(b.cloneNode(true)))
    assert.equal((await act(previous, activate(previous, "Other"))).code, "STALE_OBSERVATION")
    assert.deepEqual(await page.evaluate(() => window.hits), [])
    const changed = await observe()
    await session.releaseControl()
    await session.acquireControl()
    assert.equal((await act(changed, activate(changed, "Confirm"))).code, "STALE_OBSERVATION")
    assert(!node(await observe(), "Private"))
    await page.locator("input[type=password]").focus()
    assert.equal((await send({ type: "typeText", text: "sample" })).code, "NO_FOCUSED_EDITOR")
    const focus = await observe()
    assert.equal((await act(focus, activate(focus, "Name"))).status, "dispatched")
    assert.equal((await send({ type: "typeText", text: "sample" })).status, "dispatched")
    assert.equal(await page.getByRole("textbox", { name: "Name" }).inputValue(), "sample")
    const select = await observe()
    assert.equal(
      (
        await act(
          select,
          extension("browser.selectOption", { ref: node(select, "Size").ref, value: "l" }),
        )
      ).status,
      "dispatched",
    )
    assert.equal(await page.locator("select").inputValue(), "l")
    assert.equal((await send(extension("keyboard.press", { key: "Tab" }))).status, "dispatched")
    const hover = await observe()
    assert.equal(
      (await act(hover, extension("pointer.hover", { ref: node(hover, "Confirm").ref }))).status,
      "dispatched",
    )
    const point = await observe()
    const [x, y] = node(point, "Confirm").bounds
    assert.equal(
      (await act(point, extension("pointer.click", { x: x + 5, y: y + 5 }))).status,
      "dispatched",
    )
    assert.deepEqual(await page.evaluate(() => window.hits), ["Order C"])
    const stale = await observe()
    await page.reload()
    assert.equal((await act(stale, activate(stale, "Confirm"))).code, "STALE_OBSERVATION")
  } finally {
    await session.close()
  }
  assert(!page.isClosed() && !other.isClosed())
  const borrowed = await new BrowserDevice("web", { context, origins: [url] }).openSession(grants)
  try {
    assert.equal((await borrowed.describe()).surfaces.length, 2)
    assert.equal((await borrowed.describe()).capabilities["browser.closeTab"], undefined)
  } finally {
    await borrowed.close()
  }
  assert(!page.isClosed() && !other.isClosed())
})

test("permissions, cancellation before dispatch, origin boundary and blocked redirect", async (t) => {
  const { url } = await fixture(t)
  const blocked = await fixture(t)
  const d = new BrowserDevice("web", { url })
  const s = await d.openSession({ permissions: ["ui.observe", "control"], required: [] })
  t.after(() => s.close())
  const { act, observe, send } = tools(s)
  await s.acquireControl()
  await assert.rejects(s.observe({ surfaceId: "main", include: ["image"] }), /PERMISSION_DENIED/)
  assert.equal((await send({ type: "typeText", text: "no" })).code, "PERMISSION_DENIED")
  const obs = await observe()
  const pending = act(obs, activate(obs, "Confirm"), "cancel")
  const cancelled = await s.cancel({ actionId: "cancel" })
  assert.deepEqual(await pending, cancelled)
  assert.equal(cancelled.status, "cancelled")
  assert(node(await observe(), "Ready"))
  for (const dest of [
    "javascript:void(0)",
    "file:///etc/hosts",
    blocked.url,
    url.replace("://", "://user@"),
  ]) {
    assert.equal((await send(extension("browser.navigate", { url: dest }))).code, "ORIGIN_DENIED")
  }
  const redirect = `${url}/redirect?${encodeURIComponent(blocked.url)}`
  const result = await send(extension("browser.navigate", { url: redirect }))
  assert.equal(result.status, "unknown")
  assert.equal((await s.wait({ actionId: result.actionId, timeoutMs: 1 })).status, "unknown")
  assert.deepEqual(blocked.requests, [])
})

test("native choices are scoped to one control and observation, with private values and stale updates rejected", async (t) => {
  const { device, page } = await attached(t)
  await page.setContent(`<select aria-label="Size">
      <option value="fixture-internal-1">Small</option>
      <option hidden value="fixture-internal-2">Invisible</option>
      <optgroup label="Standard"><option value="fixture-internal-3">Large</option></optgroup>
      <optgroup label="Other"><option value="fixture-internal-4">Large</option></optgroup>
      <optgroup disabled label="Unavailable"><option>Extra</option></optgroup>
    </select><select aria-label="Second"><option>Small</option></select>`)
  const session = await device.openSession(grants)
  t.after(() => session.close())
  await session.acquireControl()
  const { observe, act } = tools(session)
  const select = (view, option, name = "Size") =>
    act(
      view,
      extension("browser.selectOption", { ref: node(view, name).ref, optionRef: option.ref }),
    )
  const first = await observe()
  assert(!JSON.stringify(first).includes("fixture-internal"))
  const choices = node(first, "Size").options
  assert.deepEqual(
    choices.map((o) => o.label),
    ["Small", "Large", "Large", "Extra"],
  )
  assert.equal(choices[0].selected, true)
  assert.equal(choices.at(-1).enabled, false)
  assert.equal((await select(first, choices[1], "Second")).code, "INVALID_OPTION")
  const second = await observe()
  assert.equal((await select(second, choices[1])).code, "INVALID_OPTION")
  const disabled = await observe()
  assert.equal(
    (await select(disabled, node(disabled, "Size").options.at(-1))).code,
    "INVALID_OPTION",
  )
  const before = await observe()
  await page
    .locator("option")
    .nth(2)
    .evaluate((o) => {
      o.value = "changed"
    })
  assert.equal((await select(before, node(before, "Size").options[1])).code, "STALE_OBSERVATION")
  assert.equal(await page.locator("select").first().inputValue(), "fixture-internal-1")
  const current = await observe()
  const large = node(current, "Size").options.find((o) => o.group === "Other")
  assert.equal((await select(current, large)).status, "dispatched")
  assert.equal(await page.locator("select").first().inputValue(), "fixture-internal-4")
  assert.equal(node(await observe(), "Size").options.find((o) => o.selected).group, "Other")
  const wrong = await observe()
  assert.equal(
    (
      await act(
        wrong,
        extension("browser.selectOption", {
          ref: node(wrong, "Size").ref,
          value: "Large",
        }),
      )
    ).code,
    "INVALID_OPTION",
  )
})

test("large select controls retain the active label and accept known values past the observation limit", async (t) => {
  const { device, page } = await attached(t)
  await page.setContent(
    `<select aria-label="Long">${Array.from(
      { length: 300 },
      (_, i) => `<option value="internal-${i}">Choice ${i}</option>`,
    ).join("")}</select>`,
  )
  const session = await device.openSession(grants)
  t.after(() => session.close())
  const { observe, act } = tools(session)
  await session.acquireControl()
  const before = await observe()
  const select = node(before, "Long")
  assert.equal(select.options.length, 256)
  assert(select.optionsTruncated)
  const result = await act(
    before,
    extension("browser.selectOption", { ref: select.ref, value: "internal-299" }),
  )
  assert.equal(result.status, "dispatched")
  const after = node(await observe(), "Long")
  assert.equal(after.options.find((o) => o.selected).label, "Choice 299")
  assert(!JSON.stringify(after).includes("internal-"))
})

test("borrowed pages expose incremental SSE output and release their listeners on each close", async (t) => {
  const { device, context, page, finishStream } = await attached(t)
  await page.setContent(`<button>Start</button><div role="status">Ready</div>
    <script>
      document.querySelector("button").onclick = () => {
        const source = new EventSource("/events")
        source.onmessage = ({data}) => {
          document.querySelector("[role=status]").textContent = data
          if (data === "Complete") source.close()
        }
      }
    </script>`)
  const listeners = () => [
    page.listenerCount("close"),
    page.listenerCount("framenavigated"),
    page.listenerCount("framedetached"),
    context.listenerCount("close"),
    context.browser().listenerCount("disconnected"),
  ]
  const baseline = listeners()
  const server = new DeviceMcp(new Map([["web", device.binding()]]))
  const { init, call } = rpc((req) => server.receive(req))
  try {
    await init()
    const before = await call("observe")
    assert.equal(
      (
        await call("act", {
          actionId: "start",
          observationId: before.observationId,
          action: activate(before, "Start"),
        })
      ).status,
      "dispatched",
    )
    await page.getByText("In progress").waitFor({ timeout: 2000 })
    assert(node(await call("observe"), "In progress"))
    finishStream()
    await page.getByText("Complete").waitFor({ timeout: 2000 })
    assert(node(await call("observe"), "Complete"))
  } finally {
    await server.close()
  }
  assert.deepEqual(listeners(), baseline)
  for (let i = 0; i < 12; i++) {
    const session = await device.openSession(grants)
    await session.close()
  }
  assert.deepEqual(listeners(), baseline)
  assert(!page.isClosed())
})

test("MCP reports lost surfaces and disconnected contexts without retargeting or replaying writes", async (t) => {
  const { page, context, url } = await attached(t)
  const provider = new BrowserProvider({ web: { context, origins: [url] } })
  const server = new DeviceMcp(provider.bindings())
  t.after(() => server.close())
  const { init, call } = rpc((req) => server.receive(req))
  await init()
  const view = await call("observe")
  const command = {
    actionId: "once",
    observationId: view.observationId,
    action: activate(view, "Confirm"),
  }
  assert.equal((await call("act", command)).status, "dispatched")
  await page.close()
  const empty = await call("describe")
  assert.equal(empty.ui, "unavailable")
  assert.equal(empty.reason, "NO_SURFACES")
  assert.deepEqual(empty.actions, [])
  assert.equal((await provider.list())[0].state, "offline")
  await assert.rejects(call("observe"), /NO_SURFACES/)
  const tab = await context.newPage()
  await tab.goto(`${url}/second`)
  const restored = await call("describe")
  assert.equal(restored.ui, "ready")
  assert.equal((await provider.list())[0].state, "ready")
  await assert.rejects(call("observe"), /INVALID_SURFACE/)
  const next = await call("observe", { surfaceId: restored.surfaces[0].surfaceId })
  assert(node(next, "Order B"))
  await assert.rejects(call("act", command), /ACTION_ALREADY_SUBMITTED/)
  assert.deepEqual(await tab.evaluate(() => window.hits), [])
  await context.browser().close()
  assert.equal((await call("describe")).reason, "BROWSER_DISCONNECTED")
  assert.equal((await provider.list())[0].state, "offline")
  await assert.rejects(call("observe"), /BROWSER_DISCONNECTED/)
  assert.equal((await call("wait", { actionId: "once" })).status, "dispatched")
})

test(
  "closing a borrowed page revokes control, signals removal, and never delegates to another page",
  { timeout: 10000 },
  async (t) => {
    const { page, context, url } = await attached(t)
    const other = await context.newPage()
    await other.goto(url)
    const provider = new BrowserProvider({ web: { page, origins: [url] } })
    const device = await provider.ensureReady("web")
    const session = await device.openSession(grants)
    t.after(() => session.close())
    const stop = new AbortController()
    t.after(() => stop.abort())
    const states = provider.watch(stop.signal)
    assert.equal((await states.next()).value.state, "ready")
    const { controlEpoch } = await session.acquireControl()
    const before = await session.observe({ surfaceId: "main", include: ["nodes", "image"] })
    const events = session.events(stop.signal)
    const first = events.next()
    await page.close()
    assert.equal((await first).value.type, "surface.changed")
    const revoked = (await events.next()).value
    assert.equal(revoked.type, "control.revoked")
    assert.equal(revoked.data.controlEpoch, controlEpoch)
    assert.equal((await states.next()).value.state, "offline")
    await assert.rejects(provider.ensureReady("web"), /NO_SURFACES/)
    await assert.rejects(session.readBlob(before.image.blobId), /BLOB_UNAVAILABLE/)
    await assert.rejects(session.acquireControl(), /NO_SURFACES/)
    assert.equal(
      (await tools(session).act(before, activate(before, "Confirm"))).code,
      "NO_SURFACES",
    )
    const rejected = (await events.next()).value
    assert.equal(rejected.type, "action.changed")
    assert.equal(rejected.data.status, "rejected")
    assert.deepEqual(await other.evaluate(() => window.hits), [])
    await context.close()
    assert.equal((await events.next()).value.data.reason, "CONTEXT_CLOSED")
    assert.equal((await session.describe()).capabilities["ui.observe"].reason, "CONTEXT_CLOSED")
    await events.return()
    stop.abort()
    assert((await states.next()).done)
  },
)

test("MCP distinguishes duplicate controls, toggles one row, double clicks and scrolls within an anchored panel", async (t) => {
  const { page, device } = await attached(t)
  await page.setContent(`<ul>
    <li><input type="checkbox" aria-label="Done"><span>One</span></li>
    <li><input type="checkbox" aria-label="Done"><span>Two</span></li>
    </ul>
    <button ondblclick="this.textContent='Edited'">Edit</button>
    <section aria-label="Items" style="margin-top:180px;overflow:auto;width:180px;height:90px">
      <button>Inside</button><div style="height:116px"></div>
      <button>Next item</button><div style="height:500px"></div>
    </section><div style="height:1400px"></div>`)
  const server = new DeviceMcp(new Map([["web", device.binding()]]))
  t.after(() => server.close())
  const { init, call } = rpc((req) => server.receive(req))
  await init()
  const submit = async (view, actionId, action) => {
    assert.equal(
      (await call("act", { observationId: view.observationId, actionId, action })).status,
      "dispatched",
    )
  }
  const before = await call("observe")
  const boxes = (view) => view.nodes.filter((n) => n.role === "checkbox")
  const [one, two] = boxes(before)
  assert.notEqual(one.parent, two.parent)
  assert.equal(node(before, "Two").ref, two.parent)
  assert.equal(two.checked, false)
  await submit(before, "toggle", { type: "activate", target: { ref: two.ref } })
  const toggled = await call("observe")
  assert.deepEqual(
    boxes(toggled).map((n) => n.checked),
    [false, true],
  )
  await submit(
    toggled,
    "edit",
    extension("pointer.doubleClick", { ref: node(toggled, "Edit").ref }),
  )
  const edited = await call("observe")
  assert(node(edited, "Edited"))
  assert(!node(edited, "Next item"))
  assert.equal(node(edited, "Items").scrollable, true)
  await submit(
    edited,
    "scroll",
    extension("pointer.scroll", {
      ref: node(edited, "Inside").ref,
      deltaX: 0,
      deltaY: 120,
    }),
  )
  await page.waitForFunction(() => document.querySelector("section").scrollTop > 0, undefined, {
    timeout: 1500,
  })
  assert.equal(await page.evaluate(() => scrollY), 0)
  const scrolled = await call("observe")
  assert(!node(scrolled, "Inside"))
  assert(node(scrolled, "Next item"))
})

test("Web verify waits for delayed text, shares the final observation and never repeats the click", async (t) => {
  const { device, page } = await attached(t)
  await page.evaluate(() => {
    const button = document.querySelector("#ok")
    button.focus()
    button.onclick = () => {
      window.hits.push("click")
      setTimeout(() => {
        document.querySelector("[role=status]").textContent = "Updated"
      }, 250)
    }
  })
  const server = new DeviceMcp(new Map([["web", device.binding()]]))
  t.after(() => server.close())
  const { init, call } = rpc((r) => server.receive(r))
  await init()
  const before = await call("observe")
  const input = {
    actionId: "delay",
    observationId: before.observationId,
    action: activate(before, "Confirm"),
    readBack: true,
  }
  await assert.rejects(call("act", { ...input, verify: { timeoutMs: -1 } }), /INVALID_ARGUMENT/)
  const result = await call("act", { ...input, verify: true })
  assert.equal(result.verification.changedFromBefore, true)
  assert(node(result.observation, "Updated"))
  assert.deepEqual(await page.evaluate(() => window.hits), ["click"])
  const next = await call("act", {
    actionId: "next",
    observationId: result.observation.observationId,
    action: activate(result.observation, "Other"),
    verify: { timeoutMs: 0 },
  })
  assert.equal(next.status, "dispatched")
})

test("mixed mobile and web tool schemas, per-target grants and action validation", async (t) => {
  const { device } = await attached(t)
  const targets = new Map([
    ["web", device.binding(false)],
    [
      "phone",
      async () => ({
        observe: async () => ({ surfaceId: "main", observationId: "h", nodes: [] }),
        close: async () => {},
      }),
    ],
  ])
  const server = new DeviceMcp(targets, true)
  t.after(() => server.close())
  const { init, call } = rpc((r) => server.receive(r))
  const tools = await init()
  const verify = tools.find((t) => t.name === "act").inputSchema.properties.verify
  assert.deepEqual(
    verify.oneOf.map((s) => s.type),
    ["boolean", "object"],
  )
  const types = tools
    .find((t) => t.name === "act")
    .inputSchema.properties.action.oneOf.flatMap(
      (s) => s.properties.type.enum ?? [s.properties.type.const],
    )
  assert(types.includes("swipe") && types.includes("browser.navigate"))
  assert.equal(types.length, new Set(types).size)
  const view = await call("observe")
  const action = { actionId: "x", observationId: view.observationId }
  await assert.rejects(
    call("act", { ...action, action: { type: "typeText", text: "hello" } }),
    /UNSUPPORTED_ACTION/,
  )
  await assert.rejects(
    call("act", { ...action, action: extension("browser.evaluate") }),
    /UNSUPPORTED_ACTION/,
  )
  await call("observe", { targetId: "phone" })
  await assert.rejects(
    call("act", {
      targetId: "phone",
      actionId: "x",
      observationId: "h",
      action: extension("browser.reload"),
    }),
    /UNSUPPORTED_ACTION/,
  )
})

test(
  "stdio MCP: launch, observe, click once, wait, switch tabs and exit",
  { timeout: 25000 },
  async (t) => {
    const { url } = await fixture(t)
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../mcp.mjs", import.meta.url)),
        "--url",
        url,
        "--text",
        "--viewport",
        "1920x1080",
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    )
    t.after(() => {
      if (child.exitCode === null) child.kill()
    })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const { call, init } = rpc(async (request) => {
      child.stdin.write(`${JSON.stringify(request)}\n`)
      if (request.id === undefined) return
      const line = await lines.next()
      assert(!line.done)
      return JSON.parse(line.value)
    })
    assert.equal((await init()).length, 5)
    const view = await call("observe")
    assert.deepEqual([view.width, view.height], [1920, 1080])
    const input = {
      actionId: "a1",
      observationId: view.observationId,
      action: activate(view, "Confirm"),
    }
    assert.equal((await call("act", input)).status, "dispatched")
    await assert.rejects(call("act", input), /ACTION_ALREADY_SUBMITTED/)
    assert.equal((await call("wait", { actionId: "a1" })).status, "dispatched")
    const refreshed = await call("observe")
    assert(node(refreshed, "Submitted 1"))
    const size = node(refreshed, "Size")
    const large = size.options.find((o) => o.label === "Large" && o.enabled)
    assert.equal(
      (
        await call("act", {
          observationId: refreshed.observationId,
          actionId: "choose",
          action: extension("browser.selectOption", { ref: size.ref, optionRef: large.ref }),
        })
      ).status,
      "dispatched",
    )
    const after = await call("observe")
    assert.equal(node(after, "Size").options.find((o) => o.selected).label, "Large")
    const tab = await call("act", {
      actionId: "a2",
      observationId: after.observationId,
      action: extension("browser.newTab", { url: `${url}/second` }),
    })
    assert.equal(tab.status, "dispatched")
    const desc = await call("describe")
    assert.equal(desc.surfaces.length, 2)
    const nextTab = await call("observe", { surfaceId: desc.surfaces[1].surfaceId })
    assert(node(nextTab, "Order B"))
    assert.deepEqual([nextTab.width, nextTab.height], [1920, 1080])
    const exit = once(child, "exit")
    child.stdin.end()
    assert.deepEqual(await exit, [0, null])
  },
)

test("remote Playwright over loopback: opt-in MCP screenshot, no blob or raw inputs, attached owner stays connected", async (t) => {
  const { url } = await fixture(t)
  const service = await chromium.launchServer({ host: "127.0.0.1", chromiumSandbox: true })
  try {
    const browser = await chromium.connect(service.wsEndpoint())
    try {
      const context = await browser.newContext()
      const page = await context.newPage()
      await page.goto(url)
      const device = new BrowserDevice("web", { context, origins: [url] })
      for (const image of [false, true]) {
        const server = new DeviceMcp(new Map([["web", device.binding(false, image)]]))
        try {
          const client = rpc((req) => server.receive(req))
          const tools = await client.init()
          assert.equal(!!tools[1].inputSchema.properties.image, image)
          const { result } = await server.receive({
            jsonrpc: "2.0",
            method: "tools/call",
            id: 88,
            params: { name: "observe", arguments: { targetId: "web", image: true } },
          })
          if (!image) {
            assert(result.isError)
            continue
          }
          assert.equal(result.content[1].mimeType, "image/png")
          assert.equal(Buffer.from(result.content[1].data, "base64")[0], 137)
          assert(!JSON.stringify(result.structuredContent).includes("blobId"))
          assert(!result.content[0].text.includes("fixture-private"))
          const view = result.structuredContent
          assert.equal(
            (
              await client.call("act", {
                actionId: "remote",
                observationId: view.observationId,
                action: activate(view, "Confirm"),
              })
            ).status,
            "dispatched",
          )
        } finally {
          await server.close()
        }
      }
      assert(browser.isConnected())
      assert.deepEqual(await page.evaluate(() => window.hits), ["Order A"])
    } finally {
      await browser.close()
    }
  } finally {
    await service.close()
  }
})

test("independent contexts: two concurrent users, read-only session, closing one leaves the other available", async (t) => {
  const { url, requests } = await fixture(t)
  const invalid = new BrowserDevice("bad", { url })
  await assert.rejects(
    invalid.openSession({ permissions: ["ui.observe"], required: ["display.stream"] }),
    /MISSING_CAPABILITY/,
  )
  assert.deepEqual(requests, [])
  const browser = await chromium.launch({ chromiumSandbox: true })
  try {
    const [a, b] = await Promise.all([browser.newPage(), browser.newPage()])
    await Promise.all([a.goto(url), b.goto(url)])
    await a.evaluate(() => localStorage.setItem("owner", "one"))
    assert.equal(await b.evaluate(() => localStorage.getItem("owner")), null)
    const provider = new BrowserProvider({
      admin: { page: a, origins: [url] },
      viewer: { page: b, origins: [url] },
    })
    const [admin, viewer] = await Promise.all([
      provider.ensureReady("admin"),
      provider.ensureReady("viewer"),
    ])
    const first = await admin.openSession(grants)
    const second = await viewer.openSession({
      permissions: ["ui.observe"],
      required: ["ui.observe"],
    })
    try {
      await assert.rejects(second.acquireControl(), /PERMISSION_DENIED/)
      const [fromA, fromB] = await Promise.all([tools(first).observe(), tools(second).observe()])
      await first.acquireControl()
      assert.equal(
        (await tools(first).act(fromB, activate(fromB, "Confirm"), "foreign")).code,
        "STALE_OBSERVATION",
      )
      assert.equal(
        (await tools(first).act(fromA, activate(fromA, "Confirm"), "owned")).status,
        "dispatched",
      )
      await first.close()
      assert(node(await tools(second).observe(), "Ready"))
      assert.deepEqual(await b.evaluate(() => window.hits), [])
    } finally {
      await Promise.all([first.close(), second.close()])
    }
  } finally {
    await browser.close()
  }
})

test("managed viewport applies to initial layout, screenshots and pointer coordinates", async (t) => {
  const { url } = await fixture(t)
  const session = await new BrowserDevice("large", {
    url,
    viewport: { width: 1920, height: 1080 },
  }).openSession(grants)
  t.after(() => session.close())
  const view = await session.observe({ surfaceId: "main", include: ["nodes", "image"] })
  assert.deepEqual([view.width, view.height], [1920, 1080])
  const png = Buffer.from(await session.readBlob(view.image.blobId))
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1920, 1080])
  const [l, top, r, b] = node(view, "Confirm").bounds
  await session.acquireControl()
  const receipt = await tools(session).act(
    view,
    extension("pointer.click", { x: Math.floor((l + r) / 2), y: Math.floor((top + b) / 2) }),
  )
  assert.equal(receipt.status, "dispatched")
  assert(node(await session.observe({ surfaceId: "main" }), "Submitted 1"))
})

test("MCP shares surface, include, filters, wait, readBack and editor keys across Web and mobile", async (t) => {
  const { device, page } = await attached(t)
  const phoneSurface = { surfaceId: "main", geometryVersion: 1, width: 1, height: 1 }
  const targets = new Map([
    ["web", device.binding(true, true)],
    [
      "phone",
      Object.assign(
        async () => ({
          describe: async () => ({
            runtimeId: "android",
            sessionId: "fixture",
            targetId: "phone",
            surfaces: [phoneSurface],
            capabilities: { "ui.observe": { state: "ready" } },
          }),
          observe: async () => ({ ...phoneSurface, observationId: "p", nodes: [] }),
          close: async () => {},
        }),
        { platform: "android" },
      ),
    ],
  ])
  const server = new DeviceMcp(targets, true)
  t.after(() => server.close())
  const { init, call } = rpc((r) => server.receive(r))
  const tools = await init()
  const schema = tools.find((t) => t.name === "observe").inputSchema.properties
  assert.deepEqual(schema.include.items.enum, ["nodes", "image"])
  assert.equal((await call("device", { op: "status" })).session, "closed")
  const desc = await call("device", { op: "connect" })
  assert.equal(desc.platform, "web")
  assert(desc.deviceOps.includes("disconnect"))
  assert.equal(desc.imageState, "ready")
  assert.deepEqual(desc.surface, desc.surfaces[0])
  assert(desc.constraints.keyboardKeys.includes("Backspace"))
  const args = { surfaceId: "main", include: ["nodes"] }
  assert.equal((await call("observe", { ...args, targetId: "phone" })).observationId, "p")
  await assert.rejects(
    call("observe", { targetId: "phone", include: ["image"] }),
    /IMAGE_NOT_GRANTED/,
  )
  await assert.rejects(call("observe", { ...args, image: true }), /INVALID_ARGUMENT/)
  await assert.rejects(call("observe", { include: ["image", "image"] }), /INVALID_ARGUMENT/)
  const screenshot = await call("observe", { include: ["image"] })
  assert.equal(screenshot.image.mimeType, "image/png")
  assert(!("nodes" in screenshot))
  const visual = await call("act", {
    actionId: "visual",
    observationId: screenshot.observationId,
    action: extension("pointer.click", { x: 5, y: 5 }),
    verify: true,
  })
  assert.deepEqual(visual.verification, { changedFromBefore: null, code: "NO_BASELINE" })
  assert.equal(visual.observation, undefined)
  const filtered = await call("observe", {
    include: ["nodes", "image"],
    filter: { name: "Size" },
    context: true,
  })
  assert.equal(filtered.nodes.length, 1)
  assert(filtered.nodes[0].options.length > 0)
  assert.equal(filtered.image.width, filtered.width)
  const ready = await call("wait", {
    surfaceId: "main",
    until: { name: "Confirm" },
    timeoutMs: 1000,
  })
  assert.equal(ready.matched, true)
  const done = await call("act", {
    actionId: "a",
    observationId: ready.observationId,
    action: activate(ready, "Confirm"),
    readBack: true,
    verify: { timeoutMs: 2000 },
  })
  assert(node(done.observation, "Submitted 1"))
  assert.equal(done.verification.changedFromBefore, true)
  await page.getByLabel("Name").fill("ab")
  const edit = await call("observe", args)
  assert.equal(
    (
      await call("act", {
        actionId: "b",
        observationId: edit.observationId,
        action: extension("keyboard.press", { key: "Backspace" }),
      })
    ).status,
    "dispatched",
  )
  assert.equal(await page.getByLabel("Name").inputValue(), "a")
  assert(desc.actions.includes("keyboard.sequence"))
  const input = await call("act", {
    actionId: "seq",
    observationId: (await call("observe", args)).observationId,
    action: extension("keyboard.sequence", { keys: ["Space", "Backspace", "Backspace"] }),
    verify: true,
    readBack: true,
  })
  assert.equal(input.status, "dispatched", input.code)
  assert.equal(input.completedKeys, 3)
  assert.equal(await page.getByLabel("Name").inputValue(), "")
  assert.equal(input.verification.changedFromBefore, false) // Web masks the input value.
  const stop = await call("act", {
    actionId: "move",
    observationId: input.observation.observationId,
    action: extension("keyboard.sequence", { keys: ["Tab", "Space"] }),
  })
  assert.equal(stop.status, "rejected")
  assert.equal(stop.completedKeys, 1)
  assert.equal((await call("device", { op: "disconnect" })).session, "closed")
  assert.equal((await call("device", { op: "reconnect" })).session, "open")
  await assert.rejects(
    call("act", {
      actionId: "old",
      observationId: edit.observationId,
      action: activate(edit, "Confirm"),
    }),
    /STALE_OBSERVATION/,
  )
})

test("programs pin a focused editor even when a same-name replacement has identical bounds", async (t) => {
  const { page, device } = await attached(t)
  await page.setContent('<input aria-label="Memo">')
  await page.locator("input").focus()
  const open = device.binding(true)
  let replace = false
  const binding = Object.assign(
    async () => {
      const session = await open()
      const observe = session.observe.bind(session)
      session.observe = async (...args) => {
        const view = await observe(...args)
        if (replace) {
          replace = false
          await page.evaluate(() => {
            const source = document.querySelector("input")
            const fresh = source.cloneNode()
            source.replaceWith(fresh)
            fresh.focus()
          })
        }
        return view
      }
      return session
    },
    { profile: open.profile },
  )
  const peer = new DeviceMcp(new Map([["web", binding]]), true, { cua: true })
  t.after(() => peer.close())
  const { init, call } = rpc((r) => peer.receive(r))
  await init()
  const field = { editable: true, focused: true }
  const steps = [
    { op: "wait", until: field },
    { op: "typeText", target: field, text: "probe" },
  ]
  const script = (list) => `for(const step of ${JSON.stringify(list)}) await device.step(step)`
  for (const mode of ["step", "helper"]) {
    replace = true
    const v = await call(
      "js",
      mode === "step"
        ? { code: script(steps) }
        : {
            code: "const field={editable:true,focused:true};await device.wait({until:field});await device.typeText(field,'probe')",
          },
    )
    assert.equal(v.code, "EDITOR_CHANGED")
    assert.equal(v.failedStep, 2)
    assert.equal(await page.locator("input").inputValue(), "")
  }
  for (const filter of [undefined, field]) {
    replace = true
    const read = await call("js", { code: script([{ op: "observe", filter }, steps[1]]) })
    assert.equal(read.code, "EDITOR_CHANGED")
    assert.equal(await page.locator("input").inputValue(), "")
  }
  const v = await call("js", {
    code: script([
      ...steps,
      { op: "keyboard.press", version: "1", params: { key: "Backspace" }, target: field },
    ]),
  })
  assert.equal(v.ok, true)
  assert.equal(await page.locator("input").inputValue(), "prob")
  assert(!JSON.stringify(v).includes("probe"))
})

test("web stdio opts into programs without granting text", { timeout: 25000 }, async (t) => {
  const { url } = await fixture(t)
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../mcp.mjs", import.meta.url)), "--url", url, "--cua"],
    { stdio: ["pipe", "pipe", "inherit"] },
  )
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const { init, call } = rpc(async (request) => {
    child.stdin.write(`${JSON.stringify(request)}\n`)
    if (request.id === undefined) return
    return JSON.parse((await lines.next()).value)
  })
  const names = (await init()).map((x) => x.name)
  assert(!names.includes("sequence"))
  for (const name of ["js", "js_reset"]) assert(names.includes(name))
  const profile = await call("describe")
  assert(!profile.program.steps.includes("typeText"))
  assert(!profile.program.steps.includes("keyboard.press"))
  const first = await call("observe", {})
  assert(first.nodes.length)
  const v = await call("js", { code: "return (await device.observe()).nodes.length" })
  assert.equal(v.value, first.nodes.length)
  const exit = once(child, "exit")
  child.stdin.end()
  assert.deepEqual(await exit, [0, null])
})
