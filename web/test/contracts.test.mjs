import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { DeviceMcp } from "@reinkit/agent"
import { BrowserProvider } from "@reinkit/host"
import {
  browserActionSchemas,
  decodeRequest,
  decodeServerMessage,
  encodeRequest,
  encodeServerMessage,
  parseBrowserAction,
} from "@reinkit/protocol"
import { rpc } from "./fixture.mjs"

const fixtures = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol/fixtures/${name}.json`, import.meta.url)))
test("browser profile uses the shared act envelope and receipt, rejecting invalid versions, fields and missing constraints", () => {
  const [params, result] = fixtures("control").calls.act
  const { valid, invalid } = fixtures("browser")
  for (const action of valid) {
    assert.deepEqual(parseBrowserAction(action), action)
    const call = { jsonrpc: "2.0", id: "w", method: "act", params: { ...params, action } }
    assert.deepEqual(decodeRequest(encodeRequest(call)), call)
  }
  const response = { jsonrpc: "2.0", id: "w", result }
  assert.deepEqual(
    decodeServerMessage(encodeServerMessage(response, "act"), () => "act"),
    response,
  )
  for (const action of invalid) assert.equal(parseBrowserAction(action), undefined)
  const noText = browserActionSchemas(false, false, false).map((a) => a.type)
  for (const name of [
    "keyboard.press",
    "browser.fill",
    "browser.selectOption",
    "typeText",
    "browser.newTab",
    "browser.closeTab",
  ])
    assert(!noText.includes(name))
})
test("browser target catalog and tools are explicit, lazy, independent of mobile discovery and text-grant scoped", async (t) => {
  const provider = new BrowserProvider({ web: { url: "https://shop.test" } })
  assert.equal((await provider.list())[0].environment, "browser")
  await assert.rejects(provider.ensureReady("unknown"), /TARGET_NOT_SHARED/)
  const instance = new DeviceMcp(provider.bindings(true), false)
  t.after(() => instance.close())
  const client = rpc((r) => instance.receive(r))
  const tools = await client.init()
  const verify = tools.find((tool) => tool.name === "act").inputSchema.properties.verify
  const limit = tools.find((tool) => tool.name === "wait").inputSchema.properties.timeoutMs
  assert.deepEqual(verify.oneOf, [
    { type: "boolean" },
    {
      type: "object",
      properties: { timeoutMs: limit },
      required: ["timeoutMs"],
      additionalProperties: false,
    },
  ])
  const types = tools
    .find((tool) => tool.name === "act")
    .inputSchema.properties.action.oneOf.map((s) => s.properties.type.const)
  assert(types.includes("browser.navigate"))
  assert(!types.includes("swipe"))
  assert(!types.includes("browser.fill"))
  assert(!types.includes("keyboard.sequence"))
  const writable = new DeviceMcp(provider.bindings(true), true)
  t.after(() => writable.close())
  const catalog = await rpc((r) => writable.receive(r)).init()
  const choices = catalog.find((t) => t.name === "act").inputSchema.properties.action.oneOf
  assert.equal(choices.filter((a) => a.properties.type.const === "keyboard.sequence").length, 1)
  await assert.rejects(client.call("observe", { targetId: "unshared" }), /TARGET_NOT_SHARED/)
})
test("managed origins cannot contain credentials, opaque schemes or URL paths", async () => {
  for (const origin of [
    "file:///tmp",
    "data:text/html,test",
    "https://user@shop.test",
    "https://shop.test/extra",
  ]) {
    const provider = new BrowserProvider({ web: { url: "https://shop.test", origins: [origin] } })
    const device = await provider.ensureReady("web")
    await assert.rejects(
      device.openSession({ permissions: ["ui.observe"], required: [] }),
      /ORIGIN/,
    )
  }
})

test("incompatible capability requirements fail before accessing any browser", async () => {
  const provider = new BrowserProvider({ web: { url: "https://shop.test" } })
  const device = await provider.ensureReady("web")
  await assert.rejects(
    device.openSession({ permissions: [], required: [] }),
    /OBSERVATION_REQUIRED/,
  )
  await assert.rejects(
    device.openSession({ permissions: ["ui.observe"], required: ["control"] }),
    /MISSING_CAPABILITY/,
  )
  await assert.rejects(
    device.openSession({ permissions: ["ui.observe", "control"], required: ["browser.fill"] }),
    /MISSING_CAPABILITY/,
  )
})

test("only managed targets accept valid creation-time viewports", () => {
  const url = "https://shop.test"
  for (const viewport of ["1920x1080", "1280×720", { width: 1440, height: 900 }]) {
    assert.doesNotThrow(() => new BrowserProvider({ web: { url, viewport } }))
  }
  for (const viewport of [
    "",
    "1920",
    "0x720",
    "1920x1080px",
    "1.5x900",
    "8193x900",
    null,
    { width: 0, height: 720 },
    { width: 1024 },
    { width: 1200, height: 700.5 },
  ]) {
    assert.throws(() => new BrowserProvider({ web: { url, viewport } }), /INVALID_VIEWPORT/)
  }
  for (const source of [{ page: {} }, { context: {} }]) {
    assert.throws(
      () => new BrowserProvider({ web: { ...source, origins: [url], viewport: "1920x1080" } }),
      /BORROWED_VIEWPORT/,
    )
  }
})
