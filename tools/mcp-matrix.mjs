// Opt-in integration on disposable ReinKit simulators. Only synthetic input, no saved UI.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { fixture } from "./application-fixture.mjs"
import { fixtureId, installFixture } from "./ios-fixture.mjs"
import { requireSimulator } from "./ios-simulator.mjs"
import { client } from "./mcp-client.mjs"

const contract = JSON.parse(
  readFileSync(new URL("../protocol/fixtures/mcp.json", import.meta.url), "utf8"),
)
const targetId = process.argv[2]
assert(targetId)
const ios = targetId.startsWith("ios:")
const shell = (...args) =>
  execFileSync("adb", ["-s", targetId, "shell", ...args], {
    encoding: "utf8",
    timeout: 15000,
  }).trim()
const appId = ios ? fixtureId : `dev.reinkit.fixture${randomUUID().replaceAll("-", "")}`
const url = "reinkitfixture://launch"
const ime = "dev.reinkit.companion/.ui.ReinKitIme"
const counters = () =>
  Object.fromEntries(
    [
      ...shell("run-as", "dev.reinkit.companion", "cat", "files/reinkit-counters.txt").matchAll(
        /(\w+)=(\d+)/g,
      ),
    ].map(([, k, v]) => [k, Number(v)]),
  )
let prior, enabled
if (ios) {
  await requireSimulator(targetId.slice(4))
  await installFixture(targetId.slice(4))
} else {
  assert.match(targetId, /^emulator-\d+$/)
  assert.match(
    execFileSync("adb", ["-s", targetId, "emu", "avd", "name"], { encoding: "utf8" }),
    /^ReinKit_[\d_]+_ARM64\r?\n/,
  )
  assert.equal(shell("id", "-u"), "2000")
  assert.equal(shell("am", "get-current-user"), "0")
  const processes = shell("ps", "-n", "-o", "UID,PID,NAME")
  assert(/^\s*2000\s+\d+\s+reinkit\.shell$/m.test(processes))
  assert(/^\s*[1-9]\d{4,}\s+\d+\s+dev\.reinkit\.companion$/m.test(processes))
  prior = shell("settings", "get", "secure", "default_input_method")
  enabled = shell("ime", "list", "-s").split(/\r?\n/).includes(ime)
  assert(/^[\w.$]+\/[\w.$]+$/.test(prior))
  const input = fixture(appId)
  assert(
    execFileSync(
      "adb",
      ["-s", targetId, "shell", "pm", "install", "-t", "-S", String(input.length)],
      { input, encoding: "utf8", timeout: 60000 },
    ).includes("Success"),
  )
}

const { tool, rpc, send, close } = client(
  "--text",
  ...(ios ? [] : ["--rotation", targetId]),
  "--app",
  targetId,
  appId,
  ...(ios ? [] : ["--link", targetId, appId, url]),
  targetId,
)
const call = (name, args = {}, error) => tool(name, { targetId, ...args }, error)
let n = 0
const next = () => `rk.seq.${++n}`
const app = (op, params = {}) => call("app", { op, appId, ...params })
const state = async (state) =>
  assert((await app("wait", { state, timeoutMs: 5500 })).matched, state)
const passed = []
const write = async (op) => {
  const actionId = next()
  const args = { actionId, ...(op === "open" ? { url } : {}) }
  const r = await app(op, args)
  assert.equal(r.status, "dispatched", `${op} ${r.code}`)
  assert.equal((await call("wait", { actionId })).status, r.status)
  await call("app", { op, appId, ...args }, "ACTION_ALREADY_SUBMITTED")
  passed.push(op)
}
const wait = async (args) => {
  const r = await call("wait", { timeoutMs: 5000, ...args })
  assert(r.matched, `unmatched ${Object.keys(args).join(",")}`)
  return r
}
const act = async (action, view, readBack = false) => {
  const { observationId } = view ?? (await call("observe"))
  const r = await call("act", { observationId, actionId: next(), action, readBack })
  assert.equal(r.status, "dispatched", `${action.type} ${r.code}`)
  if (readBack)
    assert(
      r.observation?.observationId && r.observation.observationId !== observationId,
      "readBack",
    )
  return r
}
try {
  await rpc("initialize", { protocolVersion: "2025-11-25" })
  send("notifications/initialized", {})
  const { tools } = await rpc("tools/list", {})
  assert.equal(tools.length, 7)
  assert(tools.some((t) => t.name === "app"))
  await call("app", { op: "status", appId: "dev.other" }, "APP_NOT_GRANTED")
  await call("app", { op: "uninstall", appId }, "UNSUPPORTED_APP_OPERATION")
  await call(
    "app",
    { op: "open", appId, actionId: "bad", url: `${url}/other` },
    ios ? "INVALID_ARGUMENT" : "LINK_NOT_GRANTED",
  )
  assert.equal((await call("device", { op: "status" })).session, "closed")
  const profile = await call("device", { op: "connect" })
  for (const op of contract.app) assert(profile.appOps.includes(op), op)
  for (const action of [...contract.actions[profile.platform], ...contract.edit])
    if (ios || action !== "submit") assert(profile.actions.includes(action), action)
  const { apps } = await call("app", { op: "list" })
  assert(apps.length === 1 && apps[0].installed && apps[0].appId === appId)
  assert(!JSON.stringify(apps).includes("apkPath"))
  passed.push("grant", "list")
  await write("launch")
  await state("foreground")
  assert((await call("app", { op: "current" })).appId === appId)
  assert.equal((await app("status")).state, "foreground")
  await state("running")
  passed.push("foreground", "running")
  await sleep(600)
  await act({ type: "home" })
  await state("background")
  assert((await call("app", { op: "current" })).outsideGrant)
  passed.push("home", "background")
  await write("launch")
  await state("foreground")
  if (!ios) {
    await write("open")
    await sleep(400)
    assert(shell("run-as", appId, "cat", "files/result") === url)
  }
  if (!ios) {
    await sleep(600)
    await act({ type: "recents" })
    await sleep(800)
    await act({ type: "back" })
    passed.push("recents")
  }
  const pid = ios ? undefined : shell("pidof", appId)
  await write("restart")
  await state("foreground")
  if (!ios) assert(pid && pid !== shell("pidof", appId))
  await write("stop")
  await state("stopped")
  assert.equal((await app("status")).state, "stopped")
  passed.push("stopped")
  await call("device", { op: "reconnect" })
  await call("app", { op: "launch", appId, actionId: "rk.seq.1" }, "ACTION_ALREADY_SUBMITTED")
  await call("wait", { actionId: "rk.seq.1" }, "ACTION_UNKNOWN")
  if (ios) {
    await write("launch")
    await state("foreground")
  } else {
    assert(
      shell(
        "am",
        "start",
        "-W",
        "-f",
        "0x10008000",
        "-n",
        "dev.reinkit.companion/.ui.UiFixtureActivity",
      ).includes("Status: ok"),
    )
  }
  await sleep(900)
  // The fixture's android:id/content container is omitted from the native compact tree.
  const treeMode = ios ? {} : { compact: false }
  const detail = await call("observe", { context: true, controlDetails: true, ...treeMode })
  if (!ios) assert.equal(detail.compact, false)
  const withId = detail.nodes.find((n) => n.id)
  assert(withId, "native id")
  assert(
    (await call("observe", { filter: { id: withId.id }, ...treeMode })).nodes.some(
      (n) => n.id === withId.id,
    ),
  )
  if (ios) assert(detail.context.visibleAppIds.includes(appId))
  else assert(detail.context.windowIds.length)
  passed.push("context", "id")
  if (!ios) {
    assert(detail.context.windowsComplete && detail.context.windows.some((w) => w.focused))
    assert(
      detail.context.windows.some(
        (w) => w.focused && w.active && detail.context.windowIds.includes(w.windowId),
      ),
    )
    passed.push("windows")
    const focused = (view) => view.nodes.filter((node) => node.focused).map((node) => node.bounds)
    // Android can use the first navigation key to leave touch mode and move focus
    // before Activity.dispatchKeyEvent. Check either observable effect without replay.
    const priorKeys = counters().keys
    const priorFocus = focused(detail)
    await act({ type: "pressKey", key: "tab" })
    for (let i = 0; i < 10 && counters().keys === priorKeys; i++) await sleep(100)
    if (counters().keys === priorKeys) {
      const after = await call("observe", { context: true })
      assert.deepEqual(after.context.windowIds, detail.context.windowIds)
      assert(focused(after).length)
      assert.notDeepEqual(focused(after), priorFocus)
      passed.push("tabFocus")
    } else passed.push("tabKey")
    await act({
      type: "pinch",
      target: { x: Math.floor(detail.width / 2), y: Math.floor(detail.height * 0.7) },
      direction: "out",
    })
    await sleep(300)
    assert(counters().pointers >= 2)
    passed.push("pressKey", "pinch")
  }
  const filter = ios ? { id: "tap" } : { name: "ReinKit dialog" }
  const old = await wait({ until: filter })
  await act({ type: "activate", target: { ref: old.nodes[0].ref } }, old)
  await wait({ since: old.observationId })
  if (ios) {
    await wait({ gone: { name: "Ready" } })
    await wait({ until: { name: "Tap 1" } })
  } else {
    await wait({ until: { name: "ReinKit popup" } })
    await act({ type: "back" })
    await wait({ gone: { name: "ReinKit popup" } })
    passed.push("dialog", "back")
  }
  passed.push("activate", "since", "gone")
  await sleep(400)
  const point = (y) => ({ x: Math.floor(detail.width / 2), y: Math.floor(detail.height * y) })
  const before = ios ? 0 : counters().move
  await act(
    { type: "swipe", start: point(0.83), end: point(0.65), durationMs: 350 },
    undefined,
    true,
  )
  if (ios) await wait({ until: { name: "Up" } })
  else {
    await sleep(300)
    assert(counters().move > before)
  }
  passed.push("swipe", "readBack")
  if (ios) {
    await act({ type: "scroll", direction: "backward" })
    await wait({ until: { name: "Down" } })
    passed.push("scroll")
  }
  const button = await wait({ until: { name: "ReinKit button", role: "button" } })
  const [l, t, r, b] = button.nodes[0].bounds
  const taps = ios ? 0 : counters().click
  const twice = await act(
    { type: "doubleTap", target: { x: Math.floor((l + r) / 2), y: Math.floor((t + b) / 2) } },
    button,
  )
  assert.equal((await call("cancel", { actionId: twice.actionId })).status, "dispatched")
  if (ios) await wait({ until: { name: "Tap 3" } })
  else {
    await sleep(250)
    assert.equal(counters().click - taps, 2)
  }
  passed.push("doubleTap", "cancelAfterDispatch")
  const editor = await wait({ until: { role: "textbox", enabled: true } })
  await act({ type: "tap", target: { ref: editor.nodes[0].ref } }, editor)
  await sleep(650)
  const focus = () => wait({ until: { role: "textbox", focused: true } })
  if (ios || prior !== ime) {
    const seen = await wait({ keyboardVisible: true })
    assert.equal(seen.context.keyboardVisible, true)
    passed.push("keyboardVisible")
    if (!ios) {
      await act({ type: "hideKeyboard" }, seen)
      await wait({ keyboardVisible: false })
      const input = await focus()
      await act({ type: "tap", target: { ref: input.nodes[0].ref } }, input)
      await wait({ keyboardVisible: true })
      passed.push("hideKeyboard")
    }
  }
  if (!ios) {
    if (prior !== ime) {
      const focused = await focus()
      const unavailable = await call("describe")
      assert(!unavailable.actions.includes("submit"))
      assert.equal(unavailable.constraints.ime, "unavailable")
      const count = counters().action
      await call(
        "act",
        {
          actionId: "ime-absent",
          observationId: focused.observationId,
          action: { type: "submit" },
        },
        "IME_NOT_READY",
      )
      assert.equal(counters().action, count)
      passed.push("submitDenied")
    }
    shell("ime", "enable", ime)
    shell("ime", "set", ime)
    await sleep(750)
    await focus()
  }
  for (const [type, text, expected] of [
    ["typeText", "reinkit", "Edited"],
    ["replaceText", "updated", "Replaced"],
    ["clearText", undefined, "Cleared"],
    ["replaceText", "updated", "Replaced"],
    ["submit", undefined, "Submitted"],
  ]) {
    const k = type === "submit" ? "action" : "edits"
    const count = ios ? 0 : counters()[k]
    await act({ type, ...(text ? { text } : {}) }, await focus())
    if (ios) await wait({ until: { name: expected } })
    else {
      await sleep(250)
      assert(counters()[k] > count, type)
    }
    passed.push(type)
    if (ios && type === "typeText") {
      const keys = Array(text.length).fill("Backspace")
      const result = await call("act", {
        observationId: (await focus()).observationId,
        actionId: next(),
        action: { ...contract.sequence, params: { keys } },
        verify: true,
        readBack: true,
      })
      assert.equal(result.status, "dispatched", result.code)
      assert.equal(result.completedKeys, keys.length)
      assert.equal(result.verification.changedFromBefore, true)
      assert(result.observation.nodes.some((n) => n.name === "Cleared"))
      passed.push("keyboard.sequence", "verify")
    }
  }
  if (!ios) {
    const { sequence } = contract
    const { observationId } = await focus()
    const before = counters()
    const input = { actionId: next(), observationId, action: sequence, verify: true }
    const result = await call("act", input)
    assert.equal(result.status, "dispatched", result.code)
    assert.equal(result.completedKeys, sequence.params.keys.length)
    assert.equal(result.verification.changedFromBefore, true)
    assert(!result.observation)
    assert.equal(
      (await call("wait", { actionId: input.actionId })).completedKeys,
      result.completedKeys,
    )
    await call("act", input, "ACTION_ALREADY_SUBMITTED")
    await sleep(250)
    const after = counters()
    assert.equal(after.keys - before.keys, result.completedKeys)
    assert.equal(after.edits - before.edits, result.completedKeys)
    passed.push("keyboard.sequence", "verify")
    const ready = await call("describe")
    assert.equal(ready.constraints.ime, "ready")
    assert(ready.actions.includes("submit"))
    passed.push("submitReady")
    // Tab leaves the single-line editor for the next button. Space must not activate it.
    const interrupted = await call("act", {
      actionId: next(),
      observationId: (await focus()).observationId,
      action: { ...sequence, params: { keys: ["Space", "Tab", "Space"] } },
      verify: true,
    })
    assert.equal(interrupted.status, "rejected")
    assert.equal(interrupted.code, "NO_FOCUSED_EDITOR")
    assert.equal(interrupted.completedKeys, 2)
    assert.equal(interrupted.verification.changedFromBefore, null)
    await sleep(250)
    const stopped = counters()
    assert.equal(stopped.keys - after.keys, 2)
    assert.equal(stopped.click, after.click)
    passed.push("sequenceFocusLost")
    assert(
      shell(
        "am",
        "start",
        "-W",
        "-f",
        "0x10008000",
        "-n",
        "dev.reinkit.companion/.ui.UiFixtureActivity",
        "--es",
        "motion",
        "scroll",
      ).includes("Status: ok"),
    )
    await sleep(800)
    await wait({ until: { name: "Row 0" } })
    const list = await wait({ until: { scrollable: true } })
    assert.equal(list.nodes.length, 1)
    await act({ type: "scroll", direction: "forward", target: { ref: list.nodes[0].ref } }, list)
    await wait({ gone: { name: "Row 0" } })
    const later = await wait({ until: { scrollable: true } })
    await act({ type: "scroll", direction: "backward", target: { ref: later.nodes[0].ref } }, later)
    await wait({ until: { name: "Row 0" } })
    passed.push("semanticScroll")
  } else {
    const trigger = await wait({ until: { id: "tap" } })
    await act({ type: "tap", target: { ref: trigger.nodes[0].ref } }, trigger)
    await wait({ until: { name: "Row 0" } })
  }
  await sleep(700)
  const search = async (name) => {
    const list = await wait({ until: { scrollable: true } })
    const actionId = next()
    const result = await call("act", {
      actionId,
      observationId: list.observationId,
      action: {
        type: "scrollTo",
        direction: "forward",
        target: { ref: list.nodes[0].ref },
        until: { name },
        maxScrolls: 4,
      },
      readBack: true,
    })
    assert.equal(result.status, "matched", result.code)
    const confirmed = await call("wait", { actionId })
    assert.equal(confirmed.status, "matched")
    assert(confirmed.matched && confirmed.steps === result.steps)
    assert(result.observation?.nodes.some((n) => n.name === name))
    return result.steps
  }
  assert.equal(await search("Row 0"), 0)
  const steps = await search(ios ? "Row 16" : "Row 30")
  assert(steps > 0 && steps <= 4)
  passed.push("scrollToVisible", `scrollTo:${steps}`)
  if (!ios) {
    assert(profile.deviceOps.includes("setRotation"))
    assert.equal(detail.rotation, profile.surface.rotation)
    const get = () => call("device", { op: "getRotation" })
    const original = await get()
    const set = async (rotation) => {
      const actionId = next()
      const args = { op: "setRotation", rotation, actionId }
      assert.equal((await call("device", args)).status, "dispatched")
      assert.equal((await call("wait", { actionId })).status, "dispatched")
      await call("device", args, "ACTION_ALREADY_SUBMITTED")
    }
    try {
      const turn = (original.rotation + 90) % 360
      await set(turn)
      const changed = await wait({ rotation: turn })
      assert.equal(changed.width, original.height)
      assert.equal(changed.height, original.width)
      assert.equal((await get()).rotation, turn)
      passed.push("rotation")
    } finally {
      await set(original.userRotation ?? original.rotation)
      if (original.auto) await set("auto")
      await wait({ rotation: original.rotation })
      assert.equal((await get()).auto, original.auto)
    }
    passed.push("restore")
  }
  await call("device", { op: "disconnect" })
  console.log(
    JSON.stringify({
      platform: profile.platform,
      tools: tools.length,
      toolBytes: Buffer.byteLength(JSON.stringify(tools)),
      passed,
    }),
  )
} catch (err) {
  console.error("completed before failure", passed.join(","))
  throw err
} finally {
  if (!ios) {
    shell("ime", "set", prior)
    if (!enabled) shell("ime", "disable", ime)
  }
  await close()
}
