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

// Only install routes on our private contexts. The owner of an attached page controls its network.
export async function restrict(context: BrowserContext, allows: Allows) {
  await context.routeWebSocket("**/*", (socket) => socket.close())
  await context.route("**/*", async (route) => {
    const request = route.request()
    if (!allows(request.url())) return route.abort("blockedbyclient")
    // route.continue() also follows redirects that don't invoke this handler again.
    // Check each hop before letting the browser follow it.
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout: 10000 })
      try {
        const location = response.headers().location
        if (
          response.status() >= 300 &&
          response.status() < 400 &&
          location &&
          !allows(new URL(location, request.url()).href)
        )
          return await route.abort("blockedbyclient")
        await route.fulfill({ response })
      } finally {
        await response.dispose()
      }
    } catch {
      await route.abort("failed")
    }
  })
}
