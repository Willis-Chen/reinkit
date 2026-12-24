import assert from "node:assert/strict"
import test from "node:test"
import { AndroidDeviceSettings } from "@reinkit/host"

const binding = { runtimeId: "r", sessionId: "s" }
function harness(epoch) {
  const calls = []
  const client = {
    async request(method, params) {
      assert.equal(method, "android.invoke")
      assert.equal(params.runtimeId, "r")
      assert.equal(params.sessionId, "s")
      calls.push(params)
      return { dispatched: true }
    },
  }
  return { settings: new AndroidDeviceSettings(client, binding, epoch), calls }
}

test("device reads and IME list send a binding without write authority", async () => {
  const { settings: d, calls } = harness(11)
  await d.info()
  await d.sensors()
  await d.sim()
  await d.power()
  await d.displays()
  await d.resources()
  await d.clock()
  await d.rotation()
  await d.windows()
  await d.getSetting("system.show_touches")
  await d.volume()
  await d.listIme()
  assert.deepEqual(
    calls.map((c) => c.operation),
    [
      "device.info",
      "device.sensors",
      "device.sim",
      "device.power",
      "device.displays",
      "device.resources",
      "device.clock",
      "device.rotation",
      "device.windows",
      "device.setting.get",
      "device.volume",
      "ime.list",
    ],
  )
  assert(calls.every((c) => !("controlEpoch" in c)))
  assert.deepEqual(calls[10].params, { stream: "music" })
})

test("state is one scoped read and preserves the selection", async () => {
  const { settings, calls } = harness(9)
  await settings.state()
  await settings.state(["power", "displays"])
  assert.deepEqual(calls, [
    { ...binding, operation: "device.state", params: {} },
    { ...binding, operation: "device.state", params: { include: ["power", "displays"] } },
  ])
})

test("device mutations use a fixed epoch and exact wire arguments", async () => {
  const { settings: d, calls } = harness(17)
  const key = "system.show_touches"
  const id = "test.ime/.Example"
  await d.setSetting(key, "1")
  await d.deleteSetting(key)
  await d.setVolume("music", 3)
  await d.setRotation(1)
  await d.setRotation("auto")
  await d.setDensity(420)
  await d.setDensity("reset")
  await d.setSize({ width: 640, height: 960 })
  await d.setSize("reset")
  await d.statusBar("closed")
  await d.unlock()
  await d.setLocale("zh-CN")
  await d.setTimeZone("Asia/Shanghai")
  await d.setTime(1699000000000)
  await d.openSettings("LOCALE_SETTINGS")
  await d.fullscreen(24)
  await d.enableIme(id)
  await d.setIme(id)
  await d.disableIme(id)
  await d.reboot({ confirm: true })
  assert(calls.every((c) => c.controlEpoch === 17))
  assert.deepEqual(
    calls.map((c) => [c.operation, c.params]),
    [
      ["device.setting.set", { key, value: "1" }],
      ["device.setting.delete", { key }],
      ["device.volume.set", { stream: "music", value: 3 }],
      ["device.rotation.set", { auto: false, rotation: 1 }],
      ["device.rotation.set", { auto: true }],
      ["device.density", { dpi: 420 }],
      ["device.density", { reset: true }],
      ["device.size", { width: 640, height: 960 }],
      ["device.size", { reset: true }],
      ["device.statusBar", { panel: "closed" }],
      ["device.unlock", {}],
      ["device.locale", { locales: "zh-CN" }],
      ["device.timeZone", { timeZone: "Asia/Shanghai" }],
      ["device.time", { epochMs: "1699000000000" }],
      ["device.settings.open", { screen: "LOCALE_SETTINGS" }],
      ["device.window.fullscreen", { taskId: 24 }],
      ["ime.enable", { id }],
      ["ime.set", { id }],
      ["ime.disable", { id }],
      ["device.reboot", { confirm: true }],
    ],
  )
})

test("deny missing epoch, invalid date and unconfirmed reboot before sending", async () => {
  const { settings: d, calls } = harness()
  await assert.rejects(d.setRotation(1), /CONTROL_REQUIRED/)
  await assert.rejects(d.setIme("example/.Ime"), /CONTROL_REQUIRED/)
  await assert.rejects(d.reboot({ confirm: true }), /CONTROL_REQUIRED/)
  assert.equal(calls.length, 0)
  const writer = harness(1)
  await assert.rejects(writer.settings.reboot(), /CONFIRM_REQUIRED/)
  await assert.rejects(writer.settings.reboot({ confirm: 1 }), /CONFIRM_REQUIRED/)
  await assert.rejects(writer.settings.setTime(-1), RangeError)
  assert.equal(writer.calls.length, 0)
})

test("surface remote policy failures and never retry uncertain operations", async () => {
  let calls = 0
  const d = new AndroidDeviceSettings(
    {
      async request() {
        calls++
        throw new Error("USE_LOCALE_SETTINGS")
      },
    },
    binding,
    2,
  )
  await assert.rejects(d.setLocale("en-US"), /USE_LOCALE_SETTINGS/)
  assert.equal(calls, 1)
})
