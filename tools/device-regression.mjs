import assert from "node:assert/strict"
import { deviceTest } from "./device-test.mjs"

await deviceTest(
  process.argv[2],
  ["device.read", "device.manage", "ime.manage", "network", "control"],
  async ({ invoke: raw, open, acquire, request, events, shell }) => {
    const invoke = (op, ...args) =>
      raw(op, ...args).catch((err) => {
        err.message = `${op} ${err.detail?.data?.code}`
        throw err
      })
    const info = await invoke("device.info")
    assert.equal(info.sdk, Number(shell("getprop ro.build.version.sdk")))
    assert.ok(info.abis.includes("arm64-v8a"))
    const sensors = await invoke("device.sensors")
    assert(sensors.backendUid >= 10000)
    assert(sensors.sensors.length > 0)
    console.log("API", info.sdk, "sensors", sensors.sensors.length, "app UID", sensors.backendUid)
    assert.equal(typeof (await invoke("device.sim")).state, "number")
    const { memory, battery, data } = await invoke("device.resources")
    assert(memory.total > 0 && data.total > 0 && battery.percent >= 0)
    assert.equal(typeof (await invoke("device.power")).interactive, "boolean")
    assert(
      (await invoke("device.displays")).displays.some((d) => d.id === "main" && d.densityDpi > 0),
    )
    assert((await invoke("device.clock")).uptimeMs > 0)
    await invoke("device.rotation")
    assert(info.abis64.includes("arm64-v8a"))
    assert(Array.isArray(info.abis32))
    const state = await invoke("device.state")
    assert.equal(state.errors, undefined)
    assert(state.startedAtMs <= state.finishedAtMs)
    assert(state.displays.some((d) => d.id === "main"))
    assert.equal(typeof state.power.interactive, "boolean")
    assert(state.clock.uptimeMs > 0)
    assert.equal(state.resources.memory.total, memory.total)
    assert(!("ime" in state || "network" in state || "sim" in state))
    const scoped = await invoke("device.state", { include: ["network", "ime", "sim"] })
    assert.equal(scoped.errors, undefined)
    assert.equal(typeof scoped.network.connected, "boolean")
    assert.equal(typeof scoped.sim.state, "number")
    assert(!("power" in scoped))
    const tasks = await invoke("device.windows")
    assert.equal(tasks.windowsUnavailable, "UI_OBSERVE_REQUIRED")
    assert(!("windows" in tasks))
    assert.deepEqual(
      tasks.multiWindowTasks,
      tasks.tasks.map((t) => t.id),
    )
    for (const include of [
      [],
      ["clock", "clock"],
      "power",
      [true],
      ["unknown"],
      ["device.reboot"],
    ]) {
      await assert.rejects(
        invoke("device.state", { include }),
        (e) => e.detail?.data.code === "INVALID_ARGUMENT",
      )
    }
    const volume = await invoke("device.volume")
    const ime = await invoke("ime.list")
    assert(ime.installed.includes("dev.reinkit.companion/.ui.ReinKitIme"))
    assert(ime.enabled.includes(ime.selected))
    assert.match(ime.selected, /^[a-zA-Z0-9_.]+\/[a-zA-Z0-9_.]+$/)
    const reader = await open(["device.read"])
    assert.equal(scoped.ime.selected, ime.selected)
    for (const section of ["ime", "network"]) {
      await assert.rejects(
        reader.invoke("device.state", { include: ["clock", section] }),
        (e) => e.detail?.data.code === "PERMISSION_DENIED",
      )
    }
    const powerOnly = await reader.invoke("device.state", { include: ["power"] })
    assert.deepEqual(Object.keys(powerOnly).sort(), ["finishedAtMs", "power", "startedAtMs"])
    console.log("State selection, isolated permissions and task filtering verified")
    const key = "system.show_touches"
    const before = (await invoke("device.setting.get", { key })).value
    const value = before === "1" ? "0" : "1"
    await assert.rejects(
      reader.invoke("device.setting.set", { key, value }),
      (e) => e.detail?.data.code === "PERMISSION_DENIED",
    )
    await assert.rejects(
      invoke("device.setting.set", { key, value }),
      (e) => e.detail?.data.code === "CONTROL_LOST",
    )
    await acquire()
    await request("events.subscribe", { types: ["device.changed"] })
    await assert.rejects(
      invoke("device.setting.set", { key: "secure.enabled_accessibility_services", value: "1" }),
      (e) => e.detail?.data.code === "INVALID_ARGUMENT",
    )
    try {
      await invoke("device.setting.set", { key, value })
      assert.equal(shell("settings get system show_touches"), value)
      assert.equal((await invoke("device.volume.set", { value: volume.value })).value, volume.value)
      assert(
        events.some(
          (e) => e.type === "device.changed" && e.data.operation === "device.setting.set",
        ),
      )
    } finally {
      if (before === undefined) await invoke("device.setting.delete", { key })
      else await invoke("device.setting.set", { key, value: before })
      assert.equal(shell("settings get system show_touches"), before ?? "null")
    }
    const id = "dev.reinkit.companion/.ui.ReinKitIme"
    await request("session.renew")
    try {
      if (!ime.enabled.includes(id))
        assert((await invoke("ime.enable", { id })).enabled.includes(id))
      assert.equal((await invoke("ime.set", { id })).selected, id)
      assert.equal(shell("settings get secure default_input_method"), id)
    } finally {
      try {
        if (ime.selected !== id) await invoke("ime.set", { id: ime.selected })
        if (!ime.enabled.includes(id)) await invoke("ime.disable", { id })
      } finally {
        // Dedicated fixture teardown even if the adapter rejected a partially applied change.
        if (shell("settings get secure default_input_method") !== ime.selected)
          shell(`ime set ${ime.selected}`)
        if (!ime.enabled.includes(id) && shell("ime list -s").split(/\r?\n/).includes(id))
          shell(`ime disable ${id}`)
      }
      const restored = await invoke("ime.list")
      assert.equal(restored.selected, ime.selected)
      assert.deepEqual([...restored.enabled].sort(), [...ime.enabled].sort())
    }
    console.log("Device reads, policy, events, volume, IME and settings restoration passed")
  },
)
