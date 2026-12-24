import { setTimeout as sleep } from "node:timers/promises"
import { type DeviceSession, editorInput } from "@reinkit/host"
import type { AndroidIme } from "./android-ime.js"
import { Notice } from "./audio.js"

export type Keyboard = { type: "keyboard"; stream: string } & ({ key: string } | { text: string })

type Platform = "android" | "ios" | "harmony"

// Android routes physical keys to the active window and commits text via InputConnection.
export async function sendKeyboard(
  session: DeviceSession & { nextActionId?: () => string },
  platform: Platform,
  format: { geometryVersion: number; width: number; height: number },
  input: Keyboard,
  current: () => boolean,
  ime?: AndroidIme,
) {
  const { capabilities } = await session.describe()
  if (!current()) return
  if (capabilities["input.text"]?.state !== "ready") throw new Notice("当前会话未授权键盘输入。")
  if (
    "text" in input &&
    (typeof input.text !== "string" ||
      !input.text.length ||
      input.text.length > 1024 ||
      /\p{Cc}/u.test(input.text))
  )
    throw new Notice("请输入不超过 1024 个字符的单行文本。")
  const action = editorInput(platform, capabilities, input)
  if (!action) throw new Notice("当前设备不支持这个按键。")
  const observe = async () => {
    const view = await session.observe({
      surfaceId: "main",
      include: platform === "android" ? [] : ["nodes"],
    })
    if (!current()) return
    if (
      view.surfaceId !== "main" ||
      view.geometryVersion !== format.geometryVersion ||
      (view.frame && view.frame.streamId !== input.stream) ||
      (platform === "ios" &&
        Math.abs((view.width * format.height) / view.height / format.width - 1) > 0.02)
    )
      throw new Notice("画面已切换，请重新点击输入框。")
    if (platform === "android") return view
    const editors = view.nodes?.filter((n) => n.focused && n.editable)
    const field = editors?.[0]
    if (
      editors?.length !== 1 ||
      !field?.visible ||
      !field.enabled ||
      (platform === "harmony" ? field.acceptsText !== true : field.sensitive !== false)
    )
      throw new Notice("设备未提供可编辑的输入目标。")
    return view
  }

  if (action.type === "ime.edit" && capabilities["input.ime"]?.state !== "ready") {
    if (!ime) throw new Notice("请先切换到 ReinKit 输入法。")
    if (!(await observe())) return
    await ime.select(current)
    // Android changes the default IME before attaching its InputConnection.
    for (let i = 0; ; i++) {
      if (!current()) return
      if ((await session.describe()).capabilities["input.ime"]?.state === "ready") break
      if (i === 11) throw new Notice("ReinKit 输入法尚未连接，请重新点击输入框后再输入。")
      await sleep(100)
    }
  }
  if (!current()) return
  await session.acquireControl()
  try {
    if (!current()) return
    const view = await observe()
    if (!view) return
    const actionId = session.nextActionId?.() ?? crypto.randomUUID()
    const first = await session.act({ observationId: view.observationId, actionId, action })
    const receipt =
      first.status === "accepted" ? await session.wait({ actionId, timeoutMs: 8000 }) : first
    if (receipt.status === "unknown")
      throw new Notice("设备未确认键盘输入，请先查看输入框，避免重复输入。")
    if (receipt.code === "STALE_EDITOR" || receipt.code === "NO_FOCUSED_EDITOR")
      throw new Notice("输入框已变化或不可编辑，请重新点击输入框。")
    if (receipt.status !== "matched" && receipt.status !== "dispatched")
      throw new Error("Unconfirmed")
  } finally {
    await session.releaseControl()
  }
}
