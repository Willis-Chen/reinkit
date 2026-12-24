import type { BrowserAction } from "@reinkit/protocol"
import type { Page } from "playwright-core"
import { type Allows, readable } from "./policy.js"
import { choices, lifetime, snapshot, type Tab, type View } from "./view.js"

type Dispatch = {
  action: BrowserAction
  view: View
  tabs: Map<string, Tab>
  allows: Allows
  signal: AbortSignal
  markSent: () => void
}

export async function dispatch({ action, view, tabs, allows, signal, markSent }: Dispatch) {
  const { tab, targets, data, observation } = view
  const { page } = tab
  const current = () =>
    readable(page, allows) &&
    tab.version === observation.geometryVersion &&
    performance.now() - view.time < lifetime
  if (!current()) return "STALE_OBSERVATION"
  const fresh = await snapshot(page)
  if (!current() || data.geometry !== fresh.geometry) return "STALE_OBSERVATION"
  const ref =
    action.type === "activate"
      ? action.target.ref
      : "params" in action && "ref" in action.params
        ? action.params.ref
        : undefined
  const id = ref ? targets.get(ref) : undefined
  const previous = id ? data.refs.get(id) : undefined
  if (ref) {
    if (!id || !previous?.node.enabled || previous.key !== fresh.refs.get(id)?.key)
      return "STALE_OBSERVATION"
  } else if (data.document !== fresh.document) return "STALE_OBSERVATION"
  const opts = { timeout: 3000, signal }
  const locator = id ? page.getByRef(id) : undefined
  if (locator) {
    const allowed = await locator.evaluate(
      (el) => !el.matches("input[type=file],input[type=password]"),
      undefined,
      opts,
    )
    if (!allowed) return "SENSITIVE_TARGET"
  }
  const send = () => {
    signal.throwIfAborted()
    if (!current()) throw new Error("STALE_OBSERVATION")
    markSent()
  }
  const navigation = { ...opts, waitUntil: "domcontentloaded" as const }
  switch (action.type) {
    case "activate":
    case "pointer.hover":
    case "pointer.doubleClick":
    case "browser.fill": {
      if (!locator) return "STALE_NODE"
      if (action.type === "browser.fill" && !previous?.node.editable) return "INVALID_TARGET"
      send()
      if (action.type === "activate") await locator.click(opts)
      else if (action.type === "pointer.hover") await locator.hover(opts)
      else if (action.type === "pointer.doubleClick") await locator.dblclick(opts)
      else await locator.fill(action.params.value, opts)
      break
    }
    case "browser.selectOption": {
      if (!locator || !previous?.choices) return "INVALID_TARGET"
      const params = action.params
      let choice = previous.choices.items.find((item, i) =>
        "optionRef" in params
          ? params.optionRef === `${params.ref}.o${i + 1}`
          : params.value === item.value,
      )
      if (!choice && previous.choices.truncated && "value" in params && id)
        choice = (await choices(page, id, 1, params.value))?.items[0]
      if (!choice?.enabled) return "INVALID_OPTION"
      const { index, label, value } = choice
      send()
      await locator.selectOption({ index, label, value }, opts)
      break
    }
    case "keyboard.press":
    case "typeText": {
      const focused = await page.evaluate(() => {
        const el = document.activeElement
        if (!el || el.matches("iframe,input[type=file],input[type=password]")) return "blocked"
        return el.matches("input,textarea,[contenteditable=true]") ? "editor" : "other"
      })
      if (focused === "blocked" || (action.type === "typeText" && focused !== "editor"))
        return "NO_FOCUSED_EDITOR"
      send()
      if (action.type === "typeText") await page.keyboard.insertText(action.text)
      else await page.keyboard.press(action.params.key)
      break
    }
    case "pointer.click": {
      const { x, y } = action.params
      if (x >= fresh.width || y >= fresh.height) return "INVALID_TARGET"
      const safe = await page.evaluate(
        ([left, top]) => {
          const el = document.elementFromPoint(left, top)
          return !!el && !el.matches("iframe,input[type=file],input[type=password]")
        },
        [x, y] as const,
      )
      if (!safe) return "INVALID_TARGET"
      send()
      await page.mouse.click(x, y)
      break
    }
    case "pointer.scroll":
      send()
      if (locator) {
        await locator.hover(opts)
        if (!current()) throw new Error("STALE_OBSERVATION")
      }
      await page.mouse.wheel(action.params.deltaX, action.params.deltaY)
      break
    case "browser.navigate":
    case "browser.newTab": {
      const { url } = action.params
      if (!allows(url)) return "ORIGIN_DENIED"
      send()
      let dest: Page = page
      if (action.type === "browser.newTab") dest = await page.context().newPage()
      try {
        await dest.goto(url, navigation)
        if (!readable(dest, allows)) throw new Error("ORIGIN_DENIED")
      } catch (e) {
        if (dest !== page) await dest.close()
        throw e
      }
      break
    }
    case "browser.selectTab": {
      const dest = tabs.get(action.params.surfaceId)
      if (!dest || !readable(dest.page, allows)) return "INVALID_SURFACE"
      send()
      await dest.page.bringToFront()
      break
    }
    case "browser.closeTab":
      if ([...tabs.values()].filter((t) => readable(t.page, allows)).length <= 1)
        return "LAST_SURFACE"
      send()
      await page.close()
      break
    case "browser.back":
      send()
      await page.goBack(navigation)
      break
    case "browser.forward":
      send()
      await page.goForward(navigation)
      break
    case "browser.reload":
      send()
      await page.reload(navigation)
      break
  }
  return undefined
}
