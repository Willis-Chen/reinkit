// Launch the ReinKit debug fixture on a dedicated non-root ARM64 emulator.
// The emulator's prior accessibility and IME preferences are restored on exit.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { AndroidUi, RuntimeClient } from "@reinkit/host"

const serial = process.argv[2]
assert(/^emulator-\d+$/.test(serial ?? ""), "Expected explicit ReinKit emulator serial")
const bin = process.env.ANDROID_HOME
  ? join(process.env.ANDROID_HOME, "platform-tools", "adb")
  : "adb"
const adb = (...args) =>
  execFileSync(bin, ["-s", serial, ...args], { encoding: "utf8", timeout: 15000 }).trim()
const shell = (...args) => adb("shell", ...args)
assert.match(adb("emu", "avd", "name").split(/\r?\n/)[0], /^(?:ReinKit|Reach)_[\d_]+_ARM64$/)
assert.equal(shell("id", "-u"), "2000")
assert.equal(shell("am", "get-current-user"), "0")
const pkg = "dev.reinkit.companion"
const component = `${pkg}/.ui.ReinKitAccessibility`
const ime = `${pkg}/.ui.ReinKitIme`
const pref = (key) => shell("settings", "get", "secure", key)
const update = (key, value) =>
  value === "null"
    ? shell("settings", "delete", "secure", key)
    : shell("settings", "put", "secure", key, value)
const oldService = pref("enabled_accessibility_services")
const oldEnabled = pref("accessibility_enabled")
const oldIme = pref("default_input_method")
const wasImeEnabled = shell("ime", "list", "-s").split(/\r?\n/).includes(ime)
assert.match(oldIme, /^[\w.$]+\/[\w.$]+$/)
assert.match(oldService, /^[\w.:/$]+$/)
const [pid, name, token] = adb("exec-out", "cat", "/data/local/tmp/reinkit/state").split(/\r?\n/)
assert.equal(pid, shell("pidof", "reinkit.shell"))
const port = Number(adb("forward", "tcp:0", `localabstract:${name}`))
const events = new Set()
let client
let changed = false
async function until(predicate, why, timeout = 4000) {
  const stop = Date.now() + timeout
  do {
    if (await predicate()) return
    await sleep(100)
  } while (Date.now() < stop)
  throw new Error(`Timed out waiting for ${why}`)
}
try {
  const session = await RuntimeClient.connect(
    {
      port,
      token,
      timeoutMs: 9000,
      onEvent: (event) => {
        if (event.type === "ui.changed") events.add(event.data.kind)
      },
    },
    { versions: ["0.1"], mediaFormats: [], targetId: serial },
  )
  client = session.client
  const { runtimeId } = session.negotiated
  const { sessionId } = await client.request("session.open", {
    runtimeId,
    permissions: ["control", "ui.observe", "input.text", "device.read"],
    required: ["ui.observe"],
  })
  const binding = { runtimeId, sessionId }
  const ui = new AndroidUi(client, binding)
  const { controlEpoch } = await client.request("control.acquire", binding)
  const read = (operation, params = {}) =>
    client.request("android.invoke", { ...binding, operation, params })
  const observe = () =>
    client.request("observe", { ...binding, surfaceId: "main", include: ["nodes"] })
  const act = async (action, view) => {
    const { observationId } = view ?? (await observe())
    const actionId = randomUUID()
    const submit = await client.request("act", {
      ...binding,
      actionId,
      controlEpoch,
      observationId,
      action,
    })
    if (submit.status !== "accepted") return submit
    return client.request("wait", { ...binding, actionId, timeoutMs: 3500 })
  }
  const dispatch = async (action, view) => {
    const receipt = await act(action, view)
    assert.equal(receipt.status, "dispatched", receipt.code)
  }
  const counters = () =>
    Object.fromEntries(
      shell("run-as", pkg, "cat", "files/reinkit-counters.txt")
        .split(" ")
        .map((pair) => pair.split("=")),
    )
  await client.request("events.subscribe", { ...binding, types: ["ui.changed", "action.changed"] })
  shell("am", "start", "-W", "-f", "0x10008000", "-n", `${pkg}/.ui.UiFixtureActivity`)
  const button = { description: "ReinKit button", visible: true, enabled: true }
  const editor = { description: "ReinKit editor", visible: true }
  await ui.wait(button, { backend: "shell", timeoutMs: 4000 })
  const shellTree = await ui.tree({ backend: "shell" })
  assert(shellTree.nodes.some((n) => n.description === button.description))
  changed = true
  update(
    "enabled_accessibility_services",
    [...new Set([...(oldService === "null" ? [] : oldService.split(":")), component])].join(":"),
  )
  update("accessibility_enabled", "1")
  shell("ime", "enable", ime)
  shell("ime", "set", ime)
  await until(async () => {
    const s = await ui.status()
    return s.shell && s.app
  }, "simultaneous App and Shell services")
  await ui.wait(button, { backend: "app", timeoutMs: 4000 })
  await ui.stable({ quietMs: 200 })
  // An ordinary editor deliberately marked NO_HIDE_DESCENDANTS can only be
  // recovered before traversal. Filtering returned rows cannot add this node.
  shell(
    "am",
    "start",
    "-W",
    "-f",
    "0x10008000",
    "-n",
    `${pkg}/.ui.UiFixtureActivity`,
    "--es",
    "editor",
    "unlisted",
  )
  for (const backend of ["app", "shell"]) {
    await ui.wait(button, { backend })
    await ui.wait(editor, { backend, gone: true, compact: true })
    const expanded = await ui.stable({ backend, compact: false, quietMs: 200 })
    assert(expanded.some((n) => n.description === editor.description))
    // On API 26 a stable tree can still be hidden during an IME/window transition.
    await ui.wait(editor, { backend, compact: false })
    const refs = new Set(expanded.map((n) => n.ref))
    assert(expanded.every((n) => !n.parent || refs.has(n.parent)))
    // Exercise back-to-back reads. Late Android prefetch results must not leak
    // across the mode switch, even when the screen never changes.
    for (let i = 0; i < 60; i++) {
      assert((await ui.find(editor, { backend, compact: false }))?.editable)
      assert.equal(await ui.find(editor, { backend }), undefined, `${backend} compact read ${i}`)
    }
    const original = await ui.tree({ backend })
    const full = await ui.tree({ backend, compact: false })
    assert(full.nodes.length > original.nodes.length)
    assert(!full.truncated)
    const delta = await ui.changes(
      full.nodes.map((n) => n.ref),
      { backend, compact: false },
    )
    assert.deepEqual(delta.added, [])
    assert.deepEqual(delta.removed, [])
    assert.deepEqual((await ui.tree({ backend, compact: true })).nodes, original.nodes)
  }
  const extra = await client.request("observe", {
    ...binding,
    surfaceId: "main",
    include: ["nodes"],
    compact: false,
  })
  const target = extra.nodes.find((n) => n.description === button.description)
  assert(target && extra.compact === false)
  const clicks = Number(counters().click)
  await dispatch(AndroidUi.action(extra, target.ref, "activate"), extra)
  await until(() => Number(counters().click) === clicks + 1, "expanded ref")
  assert(!(await observe()).nodes.some((n) => n.description === editor.description))
  console.log(
    "Android native compact mode, expanded editor, delta, ref action and restoration passed",
  )
  shell("am", "start", "-W", "-f", "0x10008000", "-n", `${pkg}/.ui.UiFixtureActivity`)
  await ui.wait(editor)
  await ui.stable({ quietMs: 200 })
  for (const backend of ["app", "shell"]) {
    await ui.wait(button, { backend })
    const node = await ui.find(button, { backend })
    assert(node?.clickable)
    const [x, y] = node.bounds
    assert((await ui.findAll({ x, y }, { backend })).some((hit) => hit.ref === node.ref))
    assert((await read("ui.windows", { backend })).windows.length > 0)
  }
  const active = await read("device.windows", {})
  assert(active.windows.some((w) => w.focused && w.bounds.length === 4))
  assert.equal(active.truncated, false)
  assert.deepEqual(active.multiWindowTasks, [])
  console.log("Fullscreen fixture has focused window and no empty multi-window tasks")
  console.log("Both UI backends observe fixture and windows concurrently")
  const view = await observe()
  const action = async (selector, kind, params) => {
    const fresh = await observe()
    const ref = fresh.nodes.find((n) => n.description === selector.description)?.ref
    assert(ref, "Fixture node missing")
    await dispatch(AndroidUi.action(fresh, ref, kind, params), fresh)
  }
  const previous = await ui.tree({ backend: "shell" })
  assert(!previous.truncated)
  const initial = Number(counters().click)
  await action(button, "activate")
  await until(() => Number(counters().click) === initial + 1, "activity click")
  // The activity writes its private counters before the accessibility cache is invalidated.
  await ui.wait(
    { description: "ReinKit counters", textContains: `click=${initial + 1}` },
    { backend: "shell" },
  )
  const rows = new Map(previous.nodes.map((n) => [n.ref, n]))
  const delta = await ui.changes([...rows.keys()], { backend: "shell" })
  for (const ref of delta.removed) rows.delete(ref)
  for (const node of delta.added) rows.set(node.ref, node)
  const current = await ui.tree({ backend: "shell" })
  assert(!current.truncated && delta.added.length && delta.removed.length)
  assert.deepEqual(
    delta.order.map((ref) => rows.get(ref)),
    current.nodes,
  )
  const stale = await act({ type: "activate", target: { ref: "expired" } }, view)
  assert.equal(stale.code, "STALE_NODE")
  await action(editor, "focus")
  await until(async () => (await read("ime.status")).editing, "editor connection")
  const sample = "ReinKit 汉字 🐈"
  await dispatch({ type: "typeText", text: sample })
  await ui.wait({ ...editor, text: sample }, { timeoutMs: 3000 })
  await dispatch({ type: "ime.edit", version: "1", params: { edit: "selectAll" } })
  await dispatch({ type: "ime.edit", version: "1", params: { edit: "replace", text: "updated" } })
  await ui.wait({ ...editor, text: "updated" })
  await dispatch({ type: "ime.action", version: "1", params: { action: "search" } })
  await until(() => Number(counters().action) > 0, "search callback")
  await action(editor, "setText", { text: "changed" })
  await ui.wait({ ...editor, text: "changed" })
  console.log("Editor accepted Unicode, selection replacement, editor action and node text change")
  await client.request("session.renew", binding)
  await dispatch(
    AndroidUi.rules([
      { package: pkg, selector: { description: button.description }, action: "ui.activate" },
    ]),
  )
  await until(() => Number(counters().click) === initial + 2, "single rule dispatch")
  assert.equal((await read("ui.rules")).armed, 0)
  await sleep(400)
  assert.equal(Number(counters().click), initial + 2)
  assert(events.has("click") && events.has("text") && events.has("editor"))
  await client.request("session.close", binding)
  console.log("Stale node rejected, events delivered and rule fired exactly once")
} finally {
  client?.close()
  adb("forward", "--remove", `tcp:${port}`)
  if (changed) {
    try {
      shell("ime", "set", oldIme)
      if (!wasImeEnabled) shell("ime", "disable", ime)
    } finally {
      update("enabled_accessibility_services", oldService)
      update("accessibility_enabled", oldEnabled)
    }
  }
  shell("input", "keyevent", "KEYCODE_HOME")
}
