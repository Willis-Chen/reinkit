import {
  type Action,
  type Description,
  type KeyboardKey,
  keyboardKeys,
  type Point,
} from "@reinkit/protocol"

export type ContactStep = Point & { id?: number; phase: "down" | "move" | "up"; delayMs?: number }
type Edit =
  | { edit: "selectAll" | "clear" }
  | { edit: "delete"; count?: number }
  | { edit: "replace"; text: string }
  | { edit: "selection"; start: number; end: number }
  | { edit: "move"; delta: number }

function extension(type: `${string}.${string}`, params: Record<string, unknown> = {}): Action {
  return { type, version: "1", params }
}

const gestures = {
  hold: (at: Point, durationMs = 650) => extension("input.longPress", { ...at, durationMs }),
  drag: (start: Point, end: Point, durationMs: number, holdMs = 600) =>
    extension("input.drag", { start, end, durationMs, holdMs }),
}

/** Complete gestures that the XCTest runner can dispatch atomically. */
export const IOSInput = {
  ...gestures,
  home: () => extension("input.home"),
} as const

/** Use only navigation keys supported by the current provider. */
export const navigationKey = (key: "back" | "home" | "recents" | "power") =>
  extension(`input.${key}`)

/** Pure builders. The caller owns action ids, ordering and the observation used for dispatch. */
export const AndroidInput = {
  gesture: (steps: readonly ContactStep[]) =>
    extension("input.gesture", { steps: structuredClone(steps) }),
  tap: (at: Point, count = 1, intervalMs = 80) =>
    extension("input.tap", { ...at, count, intervalMs }),
  ...gestures,
  scroll: (at: Point, dx: number, dy: number) => extension("input.scroll", { ...at, dx, dy }),
  key: (code: number, phase: "down" | "up" | "press" = "press") =>
    extension("input.key", { code, phase }),
  power: () => extension("input.key", { code: 26, phase: "press" }),
  chord: (...codes: number[]) => extension("input.key", { codes }),
  system: (command: "back" | "home" | "recents" | "wake" | "sleep") =>
    extension(`input.${command}`),
  release: () => extension("input.release"),
  keys: (text: string) => extension("input.keys", { text }),
  paste: (text?: string) => extension("input.paste", text === undefined ? {} : { text }),
  edit: (operation: Edit, pkg?: string) =>
    extension("ime.edit", { ...operation, ...(pkg ? { package: pkg } : {}) }),
  editorAction: (
    action: "default" | "send" | "search" | "done" | "next" | "go" | "newline",
    pkg?: string,
  ) => extension("ime.action", { action, ...(pkg ? { package: pkg } : {}) }),
} as const

type Capabilities = Description["capabilities"]

export function supportedKeyboardKeys(caps: Capabilities): KeyboardKey[] {
  const feature = caps["keyboard.press"]
  const keys = feature?.constraints?.keys
  return feature?.state === "ready" &&
    feature.version === "1" &&
    feature.actions?.includes("keyboard.press") &&
    Array.isArray(keys) &&
    caps["input.text"]?.state === "ready"
    ? keyboardKeys.filter((key) => keys.includes(key))
    : []
}

export function isKeyboardKey(key: unknown): key is KeyboardKey {
  return typeof key === "string" && keyboardKeys.some((k) => k === key)
}

export const KeyboardInput = {
  press: (key: KeyboardKey) => ({ type: "keyboard.press", version: "1", params: { key } }) as const,
  text: (text: string) => ({ type: "typeText", text }) as const,
} as const

// Pre-keyboard.press runtimes still expose native key actions. Never retry after dispatch.
const legacyAndroid = new Map(
  Object.entries({
    Enter: 66,
    Backspace: 67,
    Delete: 112,
    Tab: 61,
    ArrowLeft: 21,
    ArrowRight: 22,
    ArrowUp: 19,
    ArrowDown: 20,
    Home: 122,
    End: 123,
    PageUp: 92,
    PageDown: 93,
  }),
)

/** A physical keyboard edits the selection. Android typeText may replace the entire field. */
export function editorInput(
  platform: "android" | "ios" | "harmony",
  caps: Capabilities,
  input: { key: string } | { text: string },
  pkg?: string,
): Action | undefined {
  const text = caps["input.text"]
  if (text?.state !== "ready") return
  if ("text" in input) {
    if (platform !== "android") return KeyboardInput.text(input.text)
    return /^[ -~]+$/.test(input.text)
      ? AndroidInput.keys(input.text)
      : AndroidInput.edit({ edit: "replace", text: input.text }, pkg)
  }
  if (!isKeyboardKey(input.key)) return
  if (caps["keyboard.press"])
    return supportedKeyboardKeys(caps).includes(input.key)
      ? KeyboardInput.press(input.key)
      : undefined
  if (platform === "android") {
    const code = legacyAndroid.get(input.key)
    const keys = caps["input.key"]
    if (
      code &&
      keys?.state === "ready" &&
      keys.version === "1" &&
      keys.actions?.includes("input.key")
    )
      return AndroidInput.key(code)
  }
  if (platform === "ios") {
    const type =
      input.key === "Backspace"
        ? "input.deleteBackward"
        : input.key === "Enter"
          ? "input.submit"
          : undefined
    if (type && text.actions?.includes(type)) return extension(type)
  }
  return undefined
}
