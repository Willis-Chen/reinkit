import { AndroidInput, type DeviceSession, isKeyboardKey, KeyboardInput } from "@reinkit/host"
import {
  check,
  id,
  keys,
  type Observation,
  type Open,
  record,
  type Size,
  ToolError,
} from "./arguments.js"
import { navigationKeys } from "./schema.js"

type Action = Parameters<DeviceSession["act"]>[0]["action"]
export function parseAction(
  raw: unknown,
  view: Observation,
  allowText: boolean,
  editor: { ref: string; pkg?: string } | undefined,
  platform: Open["platform"],
  image?: Size,
  keyboard?: { imeId: number; focusId: number },
): Action {
  check(record(raw))
  function location(p: unknown) {
    check(record(p))
    keys(p, ["x", "y"])
    const { x, y } = p
    const { width, height } = image ?? view
    check(typeof x === "number" && Number.isInteger(x) && x >= 0 && x < width)
    check(typeof y === "number" && Number.isInteger(y) && y >= 0 && y < height)
    const area = image?.region ?? { x: 0, y: 0, width: view.width, height: view.height }
    return {
      x: Math.floor(area.x + (x * area.width) / width),
      y: Math.floor(area.y + (y * area.height) / height),
    }
  }
  switch (raw.type) {
    case "activate":
    case "tap": {
      keys(raw, ["type", "target"])
      const target = raw.target
      check(record(target))
      if (raw.type === "tap" && !("ref" in target)) return { type: "tap", target: location(target) }
      check(!image)
      keys(target, ["ref"])
      const { ref } = target
      id(ref)
      check(
        view.nodes?.some((n) => n.ref === ref && n.enabled === true),
        "STALE_NODE",
      )
      return { type: raw.type, target: { ref } }
    }
    case "scroll": {
      keys(raw, ["type", "target", "direction"])
      const { target, direction } = raw
      check(!image && (direction === "forward" || direction === "backward"))
      let left = 0,
        top = 0,
        right = view.width,
        bottom = view.height
      if (target !== undefined) {
        check(record(target))
        keys(target, ["ref"])
        id(target.ref)
        const node = view.nodes?.find((n) => n.ref === target.ref)
        check(node?.enabled === true, "STALE_NODE")
        check(node.scrollable === true, "NOT_SCROLLABLE")
        if (platform === "android")
          return { type: "ui.scroll", version: "1", params: { ref: node.ref, direction } }
        check(
          Array.isArray(node.bounds) &&
            node.bounds.length === 4 &&
            node.bounds.every(Number.isSafeInteger),
          "STALE_NODE",
        )
        const [l, t, r, b] = node.bounds
        left = Math.max(l, left)
        top = Math.max(t, top)
        right = Math.min(r, right)
        bottom = Math.min(b, bottom)
      }
      check(bottom - top >= 32 && right - left >= 8, "NOT_SCROLLABLE")
      const x = Math.floor((left + right) / 2)
      const a = { x, y: Math.floor(top + (bottom - top) * 0.75) },
        b = { x, y: Math.floor(top + (bottom - top) * 0.25) }
      return {
        type: "swipe",
        start: direction === "forward" ? a : b,
        end: direction === "forward" ? b : a,
        durationMs: 400,
      }
    }
    case "keyboard.press": {
      keys(raw, ["type", "version", "params"])
      check(allowText, "TEXT_NOT_GRANTED")
      check(!image && raw.version === "1" && record(raw.params))
      keys(raw.params, ["key"])
      check(isKeyboardKey(raw.params.key), "UNSUPPORTED_KEY")
      check(view.nodes, "EDITOR_NOT_OBSERVED")
      check(editor, "NO_FOCUSED_EDITOR")
      return KeyboardInput.press(raw.params.key)
    }
    case "pressKey": {
      keys(raw, ["type", "key"])
      check(!image && typeof raw.key === "string" && Object.hasOwn(navigationKeys, raw.key))
      return AndroidInput.key(navigationKeys[raw.key as keyof typeof navigationKeys])
    }
    case "hideKeyboard": {
      keys(raw, ["type"])
      check(!image)
      check(keyboard, "KEYBOARD_NOT_VISIBLE")
      return { type: "input.hideKeyboard", version: "1", params: keyboard }
    }
    case "pinch": {
      keys(raw, ["type", "target", "direction"])
      check(raw.direction === "in" || raw.direction === "out")
      const { x, y } = location(raw.target)
      const radius = Math.min(
        x,
        view.width - 1 - x,
        Math.floor(Math.min(view.width, view.height) / 4),
      )
      check(radius >= 32)
      const steps: Parameters<typeof AndroidInput.gesture>[0][number][] = []
      for (let i = 0; i <= 13; i++) {
        const progress = Math.min(12, i) / 12
        const scale = raw.direction === "out" ? progress : 1 - progress
        const dx = Math.round(radius * (0.25 + 0.75 * scale))
        const phase = i === 0 ? "down" : i === 13 ? "up" : "move"
        steps.push(
          { id: 0, x: x - dx, y, phase, delayMs: i === 0 ? 0 : 25 },
          { id: 1, x: x + dx, y, phase },
        )
      }
      return AndroidInput.gesture(steps)
    }
    case "home":
    case "back":
    case "recents":
      keys(raw, ["type"])
      check(!image)
      return { type: `input.${raw.type}`, version: "1", params: {} }
    case "doubleTap": {
      keys(raw, ["type", "target"])
      const point = location(raw.target)
      return platform === "android"
        ? AndroidInput.tap(point, 2)
        : { type: "input.doubleTap", version: "1", params: point }
    }
    case "longPress": {
      keys(raw, ["type", "target", "durationMs"])
      const { durationMs } = raw
      check(
        typeof durationMs === "number" &&
          Number.isInteger(durationMs) &&
          durationMs > 0 &&
          durationMs <= 5000,
      )
      return {
        type: "input.longPress",
        version: "1",
        params: { ...location(raw.target), durationMs },
      }
    }
    case "drag":
    case "swipe": {
      keys(raw, ["type", "start", "end", "durationMs"])
      const { durationMs } = raw
      check(
        typeof durationMs === "number" &&
          Number.isInteger(durationMs) &&
          durationMs > 0 &&
          durationMs <= 5000,
      )
      const start = location(raw.start),
        end = location(raw.end)
      if (raw.type === "drag") {
        check(durationMs <= 4400)
        return { type: "input.drag", version: "1", params: { start, end, durationMs, holdMs: 600 } }
      }
      return { type: "swipe", start, end, durationMs }
    }
    case "clearText":
    case "replaceText":
    case "submit":
    case "typeText": {
      const needsText = raw.type === "typeText" || raw.type === "replaceText"
      keys(raw, needsText ? ["type", "text"] : ["type"])
      check(allowText, "TEXT_NOT_GRANTED")
      const text = needsText ? raw.text : ""
      check(typeof text === "string" && (!needsText || text.length > 0) && text.length <= 4096)
      check(!image)
      if (raw.type === "typeText" && platform === "android" && view.imeConnectionId)
        return KeyboardInput.text(text)
      check(view.nodes, "EDITOR_NOT_OBSERVED")
      check(editor, "NO_FOCUSED_EDITOR")
      if (raw.type === "typeText") return KeyboardInput.text(text)
      if (platform === "android") {
        if (raw.type === "submit") {
          check(editor.pkg, "NO_FOCUSED_EDITOR")
          return AndroidInput.editorAction("default", editor.pkg)
        }
        return { type: "ui.setText", version: "1", params: { ref: editor.ref, text } }
      }
      return { type: `input.${raw.type}`, version: "1", params: needsText ? { text } : {} }
    }
    default:
      throw new ToolError("UNSUPPORTED_ACTION")
  }
}
