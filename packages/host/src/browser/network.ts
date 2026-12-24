import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer, type IncomingHttpHeaders, request } from "node:http"
import { createConnection, type Socket } from "node:net"
import type { Duplex } from "node:stream"
import type { BrowserContext, Page, Route } from "playwright-core"
import type { Allows } from "./policy.js"
import { destination } from "./public.js"

// Playwright's route handler only sees the first hop. Check the actual outbound
// connection too, without decrypting HTTPS or buffering response bodies.
export async function browserNetwork(
  allows: Allows,
  publicOrigin: string | undefined,
  webkit: boolean,
) {
  const username = "monitor"
  const password = randomUUID()
  const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
  const challenge =
    'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="ReinKit"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
  const clients = new Set<Socket>()
  let denied = false
  async function address(url: URL | null) {
    const host = url && allows(url.href) ? await destination(url, publicOrigin) : undefined
    if (!host) denied = true
    return host
  }

  const server = createServer(async (req, res) => {
    if (req.headers["proxy-authorization"] !== authorization) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="ReinKit"' }).end()
      return
    }
    const url = URL.parse(req.url ?? "")
    if (!url || url.protocol !== "http:") return void res.destroy()
    const host = await address(url)
    if (!host || res.destroyed) return void res.destroy()
    const headers: IncomingHttpHeaders = { ...req.headers, host: url.host }
    delete headers["proxy-authorization"]
    delete headers["proxy-connection"]
    const upstream = request(
      {
        host,
        port: url.port || 80,
        path: url.pathname + url.search,
        method: req.method,
        headers,
        agent: false,
      },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers)
        response.on("error", () => res.destroy()).pipe(res)
      },
    )
    res.once("close", () => upstream.destroy())
    upstream.on("error", () => res.destroy())
    req.pipe(upstream)
  })
  server.on("connect", async (req, socket: Duplex, head) => {
    if (req.headers["proxy-authorization"] !== authorization) return void socket.end(challenge)
    // Playwright's fetch client also tunnels HTTP through CONNECT. The route
    // has already verified the actual scheme before forwarding the request.
    const url =
      (webkit || publicOrigin) && !allows(`https://${req.url}`)
        ? URL.parse(`http://${req.url}`)
        : URL.parse(`https://${req.url}`)
    const host = await address(url)
    if (!host || !url || socket.destroyed) return void socket.destroy()
    const upstream = createConnection({
      host,
      port: Number(url.port || (url.protocol === "http:" ? 80 : 443)),
    })
    socket.once("close", () => upstream.destroy())
    upstream
      .on("error", () => socket.destroy())
      .once("connect", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head.length) upstream.write(head)
        socket.pipe(upstream).pipe(socket)
      })
  })
  server.on("connection", (socket) => {
    clients.add(socket)
    socket.on("error", () => socket.destroy()).once("close", () => clients.delete(socket))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const bound = server.address()
  if (!bound || typeof bound === "string") throw new Error("BROWSER_START_FAILED")
  // On macOS WebKit can bypass the proxy for loopback redirects. Never give
  // WebKit a 3xx to follow outside the route. Only follow safe document GETs.
  let opening: Page | undefined
  let redirect: string | undefined
  async function guarded(route: Route) {
    const req = route.request()
    const block = () => {
      if (req.isNavigationRequest()) denied = true
      return route.abort("blockedbyclient")
    }
    if (!allows(req.url())) return block()
    if (!webkit) return route.continue()
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout: 10000 })
      try {
        const location = response.headers().location
        if (!location || ![301, 302, 303, 307, 308].includes(response.status()))
          return await route.fulfill({ response })
        const next = new URL(location, req.url()).href
        if (!req.isNavigationRequest() || req.method() !== "GET" || !allows(next))
          return await block()
        if (opening && req.frame() === opening.mainFrame()) {
          redirect = next
          return await route.fulfill({ status: 200, contentType: "text/html", body: "" })
        }
        // A client-side navigation enters the route again.
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          headers: {
            "cache-control": "no-store",
            refresh: `0;url=${next}`,
          },
          body: "",
        })
      } finally {
        await response.dispose()
      }
    } catch {
      await route.abort("failed")
    }
  }
  return {
    proxy: { server: `http://127.0.0.1:${bound.port}`, username, password },
    denied: () => denied,
    async open(context: BrowserContext, url: string) {
      await context.routeWebSocket("**/*", async (socket) => {
        const target = socket.url().replace(/^ws/, "http")
        if (
          !publicOrigin ||
          !allows(target) ||
          !(await destination(new URL(target), publicOrigin))
        ) {
          await socket.close()
          return
        }
        socket.connectToServer()
      })
      await context.route("**/*", guarded)
      const page = await context.newPage()
      opening = page
      try {
        const deadline = performance.now() + 12000
        for (let i = 0; i < 12; i++) {
          redirect = undefined
          const timeout = deadline - performance.now()
          if (timeout <= 0) throw new Error("BROWSER_LOAD_TIMEOUT")
          await page.goto(url, { waitUntil: "domcontentloaded", timeout })
          if (!redirect) return page
          url = redirect
        }
        throw new Error("BROWSER_START_FAILED")
      } finally {
        opening = undefined
      }
    },
    close() {
      if (!server.listening) return
      server.close()
      for (const socket of clients) socket.destroy()
    },
  }
}
