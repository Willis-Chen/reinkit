// Exercise the actual Android IME window, including apps that handle editor actions
// differently from physical Enter. No key is injected into an existing editor.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { AdbTransport, AndroidDevice, AndroidInput, uiViewport } from "@reinkit/host"

const pkg = "dev.reinkit.companion"
const ime = `${pkg}/.ui.ReinKitIme`
async function until(read, why) {
  const stop = Date.now() + 6500
  do {
    const result = await read()
    if (result) return result
    await sleep(90)
  } while (Date.now() < stop)
  throw new Error(`Timed out waiting for ${why}`)
}

const serial = process.argv[2]
assert.match(serial ?? "", /^emulator-\d+$/)
const transport = new AdbTransport(serial)
assert.match(await transport.emulatorName(), /^(?:ReinKit|Reach)_[\d_]+_ARM64$/)
const shell = (command) => transport.shell(command)
assert.equal(await shell("id -u"), "2000")
assert.equal(await shell("am get-current-user"), "0")
const permissions = ["ui.observe", "control", "input.text", "ime.manage"]
const session = await new AndroidDevice(transport).openSession({
  permissions,
  required: permissions,
  frameObservations: false,
})
const observe = () => session.observe({ surfaceId: "main", include: ["nodes"] })
const invoke = (method, params) => session.invoke(method, params)
async function act(action, observationId) {
  const actionId = session.nextActionId()
  const first = await session.act({ actionId, action, observationId })
  const receipt =
    first.status === "accepted" ? await session.wait({ actionId, timeoutMs: 5000 }) : first
  assert.equal(receipt.status, "dispatched", receipt.code)
}
try {
  await session.acquireControl()
  const original = await invoke("ime.list")
  assert(original.installed.includes(ime) && original.enabled.includes(original.selected))
  const change = original.selected !== ime
  const enabled = original.enabled.includes(ime)
  let mode
  const field = (nodes) =>
    nodes.find((n) => n.package === pkg && n.name === "ReinKit editor" && n.visible && n.editable)
  // IME transitions can briefly leave a listed window without a root.
  // A missing tree cannot confirm that the keyboard was dismissed.
  const readWindows = () =>
    until(async () => {
      const tree = await invoke("ui.tree", { backend: "shell", allWindows: true })
      if (tree.code === "UI_WINDOW_UNAVAILABLE" || tree.code === "NO_WINDOW") return
      assert.equal(tree.ok, true, tree.code)
      return tree
    }, "readable editor and IME windows")
  async function panel() {
    const tree = await readWindows()
    const window = tree.windows.find((w) => w.ime)
    return tree.nodes.filter(
      (n) =>
        window &&
        n.windowId === window.windowId &&
        n.package === pkg &&
        n.visible &&
        n.enabled &&
        n.clickable,
    )
  }
  async function tap(node) {
    const [l, t, r, b] = node.bounds
    const view = await observe()
    assert(
      field(view.nodes) ||
        (mode === "password" &&
          view.nodes.some((n) => n.package === pkg && n.editable && n.sensitive)),
      "Lost fixture",
    )
    await act(
      { type: "tap", target: { x: Math.floor((l + r) / 2), y: Math.floor((t + b) / 2) } },
      view.observationId,
    )
  }
  const key = (label) =>
    until(async () => (await panel()).find((n) => n.name === label), `keyboard key ${label}`)
  const hit = async (label) => tap(await key(label))
  async function type(letters) {
    for (const letter of letters) await hit(letter)
  }
  async function language(chinese) {
    const change = chinese ? "切换到中文拼音" : "切换到英文"
    if ((await panel()).some((n) => n.name === change)) {
      await hit(change)
      await sleep(350)
    }
    await key(chinese ? "切换到英文" : "切换到中文拼音")
    const width = chinese ? "全角" : "半角"
    if (!(await panel()).some((n) => n.name === width)) await hit(chinese ? "半角" : "全角")
    await key(width)
  }
  const content = (expected) =>
    until(async () => field((await observe()).nodes)?.text === expected, "editor readback")
  const count = async () =>
    Number(
      (await shell(`run-as ${pkg} cat files/reinkit-counters.txt`)).match(/\baction=(\d+)/)?.[1],
    )
  async function focus(variant) {
    mode = variant
    const previousWindow = (await observe()).nodes?.find(
      (n) => n.package === pkg && n.editable,
    )?.windowId
    await shell(`am start -f 0x18000000 -n ${pkg}/.ui.UiFixtureActivity --es editor ${variant}`)
    // The editor can appear in the tree before its window accepts input.
    // Wait for the focused fixture and stable bounds instead of guessing a launch delay.
    const editor = (nodes) =>
      variant === "password"
        ? nodes.find((n) => n.package === pkg && n.editable && n.sensitive && n.visible)
        : field(nodes)
    let previous
    const target = await until(async () => {
      const { nodes, windows } = await readWindows()
      const node = editor(nodes)
      if (
        !node ||
        node.windowId === previousWindow ||
        (variant !== "password" && node.text && node.text !== node.name) ||
        !windows.some((w) => w.focused && w.windowId === node.windowId)
      ) {
        previous = undefined
        return
      }
      const key = [node.windowId, ...node.bounds].join(",")
      if (key === previous) return node
      previous = key
    }, `focused ${variant} fixture`)
    // On API 29 the accessibility focus can precede the end of the activity transition.
    await sleep(500)
    // The initial bounds can belong to a window still sliding in from off screen.
    const { point, observationId } = await until(async () => {
      const view = await observe()
      const current = editor(view.nodes)
      if (!current || current.windowId !== target.windowId) return
      const point = uiViewport(view).center(current.bounds)
      if (point) return { point, observationId: view.observationId }
    }, `on-screen ${variant} editor`)
    await act({ type: "tap", target: point }, observationId)
    await until(async () => {
      const status = await invoke("ime.status")
      if (!status.editing || status.package !== pkg) return false
      const { windows } = await invoke("ui.windows", { backend: "shell" })
      return windows.some((w) => w.ime)
    }, `${variant} editor connection and IME window`)
    // Let the IME finish laying out its keys before the first accessibility traversal.
    await sleep(350)
    await key("收起键盘")
  }
  async function close() {
    if ((await panel()).length) await hit("收起键盘")
    await until(async () => !(await panel()).length, "IME dismissal")
    if (
      (
        await shell(
          "dumpsys activity activities | grep -E '(topResumedActivity|mResumedActivity).*dev.reinkit.companion/.ui.UiFixtureActivity'",
        )
      ).length
    ) {
      const view = await observe()
      const editor = view.nodes.find((n) => n.package === pkg && n.editable)
      assert(editor)
      await act(AndroidInput.system("back"), view.observationId)
      await until(
        async () => !(await observe()).nodes?.some((n) => n.windowId === editor.windowId),
        "fixture window closed",
      )
    }
  }
  try {
    if (!enabled) await invoke("ime.enable", { id: ime })
    if (change) await invoke("ime.set", { id: ime })
    await focus("search")
    await language(false)
    await hit("大写")
    await hit("A")
    await hit("b")
    await content("Ab")
    const { pressBackspace } = JSON.parse(
      readFileSync(new URL("../protocol/fixtures/keyboard.json", import.meta.url)),
    )
    const keyboard = (await session.describe()).capabilities["keyboard.press"]
    assert(keyboard?.constraints?.keys.includes("Backspace"))
    await act(pressBackspace, (await observe()).observationId)
    await content("A")
    await hit("b")
    await content("Ab")
    console.log("PASS Android keyboard.press Backspace and focused editor readback")
    await hit("数字和符号")
    await hit("7")
    await hit("更多符号")
    await hit("¥")
    await content("Ab7¥")
    await hit("退格")
    await content("Ab7")
    await hit("光标左移")
    await hit("字母")
    await hit("c")
    await content("Abc7")
    await hit("光标右移")
    await hit("空格")
    await content("Abc7 ")
    await hit("收起键盘")
    await until(async () => !(await panel()).length, "IME dismissal")
    await act(
      AndroidInput.edit({ edit: "replace", text: "中👩‍💻" }, pkg),
      (await observe()).observationId,
    )
    await content("Abc7 中👩‍💻")
    await tap(field((await observe()).nodes))
    await key("收起键盘")
    await sleep(350)
    await hit("全选")
    await hit("Emoji")
    await hit("😄")
    await content("😄")
    await hit("手势")
    await hit("👩‍💻")
    await content("😄👩‍💻")
    await hit("最近")
    await key("😄") // Both pages contain the joined emoji at different positions.
    await hit("👩‍💻")
    await content("😄👩‍💻👩‍💻")
    console.log("PASS IME layout, selection, cursor, insertion, delete and recent joined emoji")
    for (const [variant, label] of Object.entries({
      search: "搜索",
      send: "发送",
      next: "下一项",
      previous: "上一项",
      go: "前往",
      done: "完成",
      custom: "确认",
    })) {
      if (variant !== "search") await focus(variant)
      const before = await count()
      await hit(label)
      await until(async () => (await count()) === before + 1, `${variant} action callback`)
      await close()
      console.log("PASS IME action", variant)
    }
    for (const variant of ["multiline", "chat"]) {
      await focus(variant)
      await hit("a")
      await hit("换行")
      await hit("b")
      await content("a\nb")
      assert.equal(await count(), 0)
      if (variant === "chat") {
        await hit("发送")
        await until(async () => (await count()) === 1, "explicit send alongside newline")
      }
      await close()
    }
    console.log("PASS IME multiline and separate send without accidental submit")
    await focus("chat")
    await language(true)
    const anchor = (await key("退格")).bounds
    await type("nix")
    await hit("退格")
    await type("haoshijie")
    await key("你好世界")
    assert(!(await panel()).some((n) => n.name === "发送"))
    assert.deepEqual((await key("退格")).bounds, anchor)
    await hit("你好")
    await content("你好")
    await key("世界")
    await hit("空格")
    await content("你好世界")
    await hit("，")
    await type("shi")
    await hit("下一页")
    await hit("试")
    await hit("。")
    await content("你好世界，试。")
    await type("xi")
    await hit("分词")
    await type("an")
    await hit("全角")
    await hit("西安")
    await hit("?")
    await content("你好世界，试。西安?")
    await hit("数字和符号")
    assert.deepEqual((await key("退格")).bounds, anchor)
    await hit("7")
    await hit("半角")
    await hit("！")
    await hit("更多符号")
    // The shortcut row on the previous page also has 【 at a different location.
    await key("数字")
    await hit("【")
    await content("你好世界，试。西安?7！【")
    await hit("全角")
    await hit("]")
    await hit("字母")
    await type("zhongwen")
    await hit(",")
    await content("你好世界，试。西安?7！【]中文,")
    await type("abc")
    await hit("原文")
    await type("ni")
    await hit("清空")
    await content("你好世界，试。西安?7！【]中文,abc")
    assert.equal(await count(), 0)
    await type("ni")
    await key("你")
    await act(
      AndroidInput.edit({ edit: "replace", text: "电脑" }, pkg),
      (await observe()).observationId,
    )
    await content("你好世界，试。西安?7！【]中文,abc电脑")
    await key("发送")
    await hit("半角")
    await language(false)
    await hit("a")
    await hit(".")
    await content("你好世界，试。西安?7！【]中文,abc电脑a.")
    await close()
    console.log("PASS IME pinyin, segmentation, paging, punctuation width, raw and host input")
    await focus("number")
    await hit("8")
    await content("8")
    await close()
    const edits = async () =>
      Number(
        (await shell(`run-as ${pkg} cat files/reinkit-counters.txt`)).match(/\bedits=(\d+)/)?.[1],
      )
    const bound = () => session.observe({ surfaceId: "main", include: ["nodes", "ime"] })
    assert.equal(
      (await session.describe()).capabilities["input.text"].constraints.imeObservation,
      true,
    )
    await focus("pair")
    const first = await bound()
    const second = first.nodes.find((n) => n.package === pkg && n.name === "Second editor")
    assert(first.imeConnectionId && second && field(first.nodes).focused)
    await tap(second)
    await until(async () => {
      const next = await bound()
      return (
        next.imeConnectionId &&
        next.imeConnectionId !== first.imeConnectionId &&
        next.nodes.some(
          (n) => n.windowId === second.windowId && n.name === second.name && n.focused,
        )
      )
    }, "distinct editor connections within one window")
    await close()
    // Use a fixture that intentionally leaves its ordinary editor out of the hierarchy.
    await shell(`am start -W -f 0x18000000 -n ${pkg}/.ui.UiFixtureActivity --es editor unlisted`)
    const hidden = await until(async () => {
      const view = await bound()
      return (
        view.imeConnectionId &&
        !view.nodes.some((n) => n.editable) &&
        view.nodes.some((n) => n.package === pkg && n.name === "ReinKit button") &&
        view
      )
    }, "connection without a node")
    await act({ type: "typeText", text: "sample" }, hidden.observationId)
    await until(async () => (await edits()) === 1, "one edit without an AX editor")
    console.log(
      "PASS Android IME binding across focus changes and insertion without an editor node",
    )
    await focus("password")
    assert.equal((await bound()).imeConnectionId, undefined)
    await language(false)
    const before = await edits()
    await hit("a")
    await until(async () => (await edits()) > before, "password edit count")
    const password = (await observe()).nodes.find(
      (n) => n.package === pkg && n.editable && n.sensitive,
    )
    assert(password && !password.text)
    await close()
    console.log(
      "PASS IME newline, numeric layout, password input with redacted readback and dismissal",
    )
  } finally {
    if (change || !enabled) {
      const now = await invoke("ime.list")
      if (change && now.selected === ime) await invoke("ime.set", { id: original.selected })
      if (!enabled && now.enabled.includes(ime)) await invoke("ime.disable", { id: ime })
    }
  }
} finally {
  try {
    await session.releaseControl()
  } finally {
    await session.close()
  }
}
