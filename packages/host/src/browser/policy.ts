import { setTimeout as delay } from "node:timers/promises"
import type { BrowserContext, Page } from "playwright-core"

export function site(input: string) {
  const url = URL.parse(input)
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("ORIGIN_DENIED")
  return url.origin
}

export function policy(origins: readonly string[]) {
  const allowed = new Set(
    origins.map((origin) => {
      const canonical = site(origin)
      if (origin !== canonical && origin !== `${canonical}/`) throw new Error("INVALID_ORIGIN")
      return canonical
    }),
  )
  if (!allowed.size) throw new Error("ORIGIN_REQUIRED")
  return (input: string) => {
    try {
      return allowed.has(site(input))
    } catch {
      return false
    }
  }
}
export type Allows = ReturnType<typeof policy>
// A child frame may still have no URL at DOMContentLoaded. Do not expose it
// until it has committed an authorized URL or has detached.
export async function waitForReadable(page: Page, allows: Allows) {
  const deadline = performance.now() + 5000
  while (!page.isClosed() && page.frames().some((frame) => frame.url() === "")) {
    if (performance.now() >= deadline) throw new Error("BROWSER_LOAD_TIMEOUT")
    await delay(25)
  }
  if (!readable(page, allows)) throw new Error("ORIGIN_DENIED")
}

export function readable(page: Page, allows: Allows) {
  return (
    !page.isClosed() &&
    allows(page.url()) &&
    page
      .frames()
      .every(
        (f) =>
          f === page.mainFrame() ||
          f.url() === "about:blank" ||
          f.url() === "about:srcdoc" ||
          allows(f.url()),
      )
  )
}

export function unavailable(context: BrowserContext, allows: Allows, only?: Page) {
  if (context.browser()?.isConnected() === false) return "BROWSER_DISCONNECTED"
  if (context.isClosed()) return "CONTEXT_CLOSED"
  const pages = only ? [only] : context.pages()
  if (!pages.some((p) => !p.isClosed())) return "NO_SURFACES"
  if (!pages.some((p) => readable(p, allows))) return "ORIGIN_DENIED"
  return undefined
}
