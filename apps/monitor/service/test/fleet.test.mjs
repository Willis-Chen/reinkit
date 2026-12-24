import assert from "node:assert/strict"
import test from "node:test"
import { Accessibility } from "../dist/accessibility.js"
import { deviceList, Fleet } from "../dist/fleet.js"
import { Preview } from "../dist/preview.js"

test("parallel previews isolate a blocked open and close every track exactly once", async () => {
  const gate = Promise.withResolvers()
  const closed = []
  const messages = []
  const fleet = new Fleet(
    () =>
      new Preview(
        async (serial) => {
          if (serial === "d1") await gate.promise
          if (serial === "d2") throw Error("unavailable")
          const end = Promise.withResolvers()
          return {
            describe: async () => ({ capabilities: {} }),
            openMedia: async () => ({
              streamId: serial,
              format: { kind: "video", codec: "avc1", geometryVersion: 1, width: 480, height: 854 },
              frames: (async function* () {
                yield { data: Buffer.from("0000014102", "hex"), ptsUs: 1, keyframe: false }
                await end.promise
              })(),
              close: async () => {
                closed.push(serial)
                end.resolve()
              },
            }),
            close: async () => {},
          }
        },
        async (header) => {
          messages.push(header)
        },
        async () => undefined,
      ),
  )
  const select = (id) => ({
    type: "select",
    platform: "android",
    id,
    serial: `d${id}`,
    quality: "low",
    codec: "avc1",
  })
  const first = fleet.dispatch(select(1))
  await Promise.all(Array.from({ length: 11 }, (_, i) => fleet.dispatch(select(i + 2))))
  assert.equal(messages.filter((m) => m.type === "format").length, 10)
  assert(messages.filter((m) => m.type === "format").every((m) => !m.touch && !m.keys.length))
  assert.equal(messages.find((m) => m.type === "error").id, 2)
  const stop = fleet.dispatch({ type: "stop", id: 1, serial: "d1" })
  const reopen = fleet.dispatch({ ...select(13), serial: "d1" })
  gate.resolve()
  await Promise.all([first, stop, reopen])
  await fleet.dispatch({ type: "stop", serial: "d1", id: 1 })
  assert.deepEqual(closed, ["d1"])
  assert.equal(messages.filter((m) => m.type === "format").at(-1).id, 13)
  await fleet.close()
  assert.equal(closed.length, 12)
  assert.equal(new Set(closed).size, 11)
})

test("AX filters sensitive nodes and ties activation to one live observation", async () => {
  const logs = []
  const events = []
  const node = {
    ref: "n",
    name: "Go",
    role: "button",
    visible: true,
    enabled: true,
    clickable: true,
    bounds: [0, 0, 20, 20],
    sensitive: false,
  }
  const view = {
    observationId: "o",
    width: 1080,
    height: 1920,
    geometryVersion: 7,
    surfaceId: "main",
    nodes: [
      node,
      { ...node, sensitive: true, ref: "private", name: "hidden" },
      { ...node, visible: false, ref: "other" },
    ],
  }
  const ax = new Accessibility(
    {
      observe: async () => view,
      acquireControl: async () => logs.push("take"),
      nextActionId: () => "rk.seq.1",
      act: async (args) => {
        logs.push(args.action.target.ref)
        return { status: "unknown" }
      },
      releaseControl: async () => logs.push("release"),
    },
    "s",
    7,
    async (header) => {
      events.push(header)
    },
  )
  await ax.refresh()
  assert.deepEqual(
    events[0].nodes.map((n) => n.ref),
    ["n"],
  )
  assert(!JSON.stringify(events).includes("hidden"))
  await assert.rejects(ax.press("o", "private"))
  await assert.rejects(ax.press("previous", "n"))
  await assert.rejects(ax.press("o", "n"))
  await assert.rejects(ax.press("o", "n"))
  assert.deepEqual(logs, ["take", "n", "release"])
  view.geometryVersion = 8
  await ax.refresh()
  assert.deepEqual(events.at(-1).nodes, [])
  ax.stop()
  await ax.refresh()
  assert.equal(events.length, 2)
})

test("a tree requested before a gesture cannot repopulate its AX references after release", async () => {
  const pending = Promise.withResolvers()
  const events = []
  const ax = new Accessibility({ observe: () => pending.promise }, "stream", 1, async (event) => {
    events.push(event)
  })
  const reading = ax.refresh()
  ax.invalidate()
  pending.resolve({ surfaceId: "main", observationId: "old", geometryVersion: 1, nodes: [] })
  await reading
  assert.deepEqual(events, [])
})

test("only a refused local server offers startup, other sources remain independent", () => {
  const source = "adb://127.0.0.1:5037"
  const snapshot = { source, failed: true, devices: [] }
  const list = (s) => deviceList([source], new Map([[source, s]]), [])
  assert.equal(list(snapshot).localAdbStopped, undefined)
  const refused = list({ ...snapshot, localAdbStopped: true })
  assert.equal(refused.localAdbStopped, true)
  assert.match(refused.message, /ADB 未启动/)
  assert.equal(list({ ...snapshot, failed: false }).message, undefined)
})

test("mixed discovery preserves platform and target identity across independent source updates", () => {
  const sources = ["adb://a:5037", "adb://b:5037"]
  const snapshots = new Map()
  const ios = [{ platform: "ios", serial: "ios:sim", state: "device", model: "iOS Simulator" }]
  assert.equal(deviceList(sources, snapshots, ios).pending, true)
  for (const source of sources) {
    const devices = [
      { platform: "android", serial: "same", targetId: `${source}/same`, state: "device" },
    ]
    snapshots.set(source, { source, devices, failed: false })
  }
  assert.equal(deviceList(sources, snapshots, undefined).pending, true)
  const both = deviceList(sources, snapshots, ios)
  assert.equal(both.pending, false)
  assert.deepEqual(
    both.devices.map((d) => [d.platform, d.targetId ?? d.serial]),
    [
      ["android", "adb://a:5037/same"],
      ["android", "adb://b:5037/same"],
      ["ios", "ios:sim"],
    ],
  )
  assert.deepEqual(both.unavailable, [])
  const unavailable = deviceList(sources, snapshots, null)
  assert.deepEqual(unavailable.unavailable, ["ios"])
  assert.equal(unavailable.devices.length, 2)
  snapshots.set(sources[0], { source: sources[0], devices: [], failed: true })
  const failed = deviceList(sources, snapshots, ios)
  assert.deepEqual(failed.failed, [sources[0]])
  assert.equal(failed.devices[0].source, sources[1])
  assert.deepEqual(failed.devices[1], ios[0])
  assert.deepEqual(deviceList([], snapshots, ios).devices, ios)
})

test("HDC and ADB devices with the same serial stay distinct while iOS refreshes", () => {
  const adb = "adb://a:5037"
  const hdc = "hdc://a:8710"
  const sources = [adb, hdc]
  const snapshots = new Map(
    sources.map((source) => [
      source,
      {
        source,
        failed: false,
        devices: [
          {
            platform: source === hdc ? "harmony" : "android",
            serial: "same",
            targetId: `${source}/same`,
            state: "device",
          },
        ],
      },
    ]),
  )
  const ios = [{ platform: "ios", serial: "ios:same", state: "device" }]
  const list = deviceList(sources, snapshots, ios)
  assert.deepEqual(
    list.devices.map((d) => [d.platform, d.targetId ?? d.serial]),
    [
      ["android", `${adb}/same`],
      ["harmony", `${hdc}/same`],
      ["ios", "ios:same"],
    ],
  )
  assert.deepEqual(deviceList(sources, snapshots, null).devices, list.devices.slice(0, 2))
  snapshots.set(hdc, { source: hdc, devices: [], failed: true })
  assert.deepEqual(deviceList(sources, snapshots, ios).devices, [list.devices[0], ios[0]])
})

const menu = {
  ref: "more",
  name: "More options",
  role: "image",
  parent: "toolbar",
  bounds: [5, 5, 25, 25],
  enabled: true,
  clickable: true,
  visible: true,
  sensitive: false,
}
const screen = {
  surfaceId: "main",
  geometryVersion: 1,
  width: 1080,
  height: 2424,
  observationId: "o",
  nodes: [menu],
}

test("AX hides displaced trees and keeps out-of-bounds references inert", async () => {
  const events = []
  let view = { ...screen, nodes: [menu, { visible: true, bounds: [184, 0, 1264, 2424] }] }
  const ax = new Accessibility({ observe: async () => view }, "s", 1, async (e) => events.push(e))
  await ax.refresh()
  assert.deepEqual(events[0].nodes, [])
  await assert.rejects(ax.press("o", "more"), /Stale/)
  view = {
    ...screen,
    observationId: "new",
    nodes: [
      menu,
      { ...menu, role: "button", name: "Edit", ref: "edit" },
      { ...menu, parent: "other", ref: "off", bounds: [1020, 20, 1186, 50] },
    ],
  }
  await ax.refresh()
  assert.equal(events[1].nodes[0].name, "More options · 1/2 · Edit")
  assert.equal(events[1].nodes[0].clickable, true)
  assert.equal(events[1].nodes[2].clickable, false)
  await assert.rejects(ax.press("new", "off"), /Stale/)
})

test("a pending AX press drops late reads and double presses while another device advances", async () => {
  const delayed = Promise.withResolvers()
  const release = Promise.withResolvers()
  const events = []
  const writes = []
  let reads = 0
  function device(stream) {
    return new Accessibility(
      {
        observe: async () => (stream === "a" && ++reads === 2 ? delayed.promise : screen),
        acquireControl: async () => {},
        nextActionId: () => "rk.seq.1",
        act: async () => {
          writes.push(stream)
          return { status: "dispatched" }
        },
        releaseControl: async () => {
          if (stream === "a") await release.promise
        },
      },
      stream,
      1,
      async (e) => events.push(e.stream),
    )
  }
  const a = device("a")
  const b = device("b")
  await a.refresh()
  const late = a.refresh()
  const pending = a.press("o", "more")
  delayed.resolve(screen)
  await late
  await a.refresh()
  await assert.rejects(a.press("o", "more"), /Stale/)
  await b.refresh()
  await b.press("o", "more")
  assert.deepEqual(events, ["a", "b"])
  assert.deepEqual(writes, ["a", "b"])
  release.resolve()
  await pending
  await a.refresh()
  assert.deepEqual(events, ["a", "b", "a"])
})

test("removing a pending iOS preview or closing the service cancels setup without a late error", async () => {
  const seen = []
  let started = Promise.withResolvers()
  const fleet = new Fleet(
    () =>
      new Preview(
        assert.fail,
        async (event) => seen.push(event),
        assert.fail,
        async (_, signal) => {
          started.resolve()
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
          signal.throwIfAborted()
        },
      ),
  )
  const selection = {
    type: "select",
    platform: "ios",
    serial: "ios:a",
    quality: "low",
    codec: "avc1",
  }
  const first = fleet.dispatch({ ...selection, id: 1 })
  await started.promise
  await fleet.dispatch({ type: "stop", id: 1, serial: "ios:a" })
  await first
  started = Promise.withResolvers()
  const second = fleet.dispatch({ ...selection, id: 2 })
  await started.promise
  await fleet.close()
  await second
  assert.deepEqual(seen, [])
})
