import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { join } from "node:path"
import { parseBrowserAction } from "@reinkit/protocol"
import type { Page } from "playwright-core"
import { type WebSocket, WebSocketServer } from "ws"
import { capture, type Picture } from "./capture.js"
import { dispatch } from "./dispatch.js"
import { type BrowserCommand, type BrowserFrame, directory } from "./monitor.js"
import { type Allows, readable } from "./policy.js"
import { project, snapshot, type Tab } from "./view.js"

const nonce = () => randomUUID().replaceAll("-", "")
type Viewer = {
  token: string
  socket: WebSocket
  stream: string
  tab: Tab | undefined
  writing: boolean
  dirty: boolean
}
type Feed = { picture?: Picture; stop?: () => Promise<void> }
type Source = {
  tabs: Map<string, Tab>
  allows: Allows
  takeover: boolean
  text: boolean
  take: () => Promise<void>
  release: () => void
}

export async function shareBrowser(source: Source, engine: string) {
  const id = `${engine}-${nonce()}`
  const path = join(await directory(true), id)
  if (Buffer.byteLength(path) > 103) throw new Error("BROWSER_PATH_TOO_LONG")
  const viewers = new Map<string, Viewer>()
  const feeds = new Map<Tab, Feed>()
  const stopping = new Map<Page, Promise<void>>()
  let owner: Viewer | undefined
  let input: Promise<boolean> | undefined
  let controller = new AbortController()
  let taking = false

  function reset(v: Viewer) {
    if (owner === v) {
      controller.abort()
      controller = new AbortController()
    }
    v.stream = nonce()
  }
  function visible() {
    return [...source.tabs.values()].filter((t) => readable(t.page, source.allows))
  }
  function send(v: Viewer) {
    if (v.socket.readyState !== 1 || !viewers.has(v.token)) return
    if (v.writing) {
      v.dirty = true
      return
    }
    const picture =
      v.tab && readable(v.tab.page, source.allows) ? feeds.get(v.tab)?.picture : undefined
    const access = !source.takeover
      ? "watch"
      : !owner
        ? "available"
        : owner === v && !taking
          ? "held"
          : "busy"
    // Only advertise readable pages. Query strings and fragments can carry credentials.
    const url = picture && v.tab ? URL.parse(v.tab.page.url()) : undefined
    const state: Omit<BrowserFrame, "data"> & { token: string } = {
      token: v.token,
      stream: v.stream,
      surfaces: visible().map((t) => t.surfaceId),
      surfaceId: v.tab?.surfaceId ?? "",
      access,
      text: source.text,
      ...(url ? { address: (url.origin + url.pathname).slice(0, 4096) } : {}),
      width: picture?.width ?? 0,
      height: picture?.height ?? 0,
    }
    const header = Buffer.from(JSON.stringify(state))
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(header.length)
    v.writing = true
    v.socket.send(
      Buffer.concat(picture ? [prefix, header, picture.data] : [prefix, header]),
      (error) => {
        v.writing = false
        if (error) return v.socket.terminate()
        if (v.dirty) {
          v.dirty = false
          send(v)
        }
      },
    )
  }
  function publish() {
    for (const v of viewers.values()) send(v)
  }
  function release(v: Viewer) {
    if (owner !== v) return
    reset(v)
    owner = undefined
    taking = false
    if (input) void input.then(source.release)
    else source.release()
    publish()
  }
  function stop(tab: Tab) {
    const feed = feeds.get(tab)
    feeds.delete(tab)
    if (!feed?.stop) return
    const done = feed.stop().finally(() => {
      if (stopping.get(tab.page) === done) stopping.delete(tab.page)
    })
    stopping.set(tab.page, done)
  }
  function start(tab: Tab) {
    if (feeds.has(tab)) return
    const feed: Feed = {}
    feeds.set(tab, feed)
    void Promise.resolve(stopping.get(tab.page)).then(() => {
      if (feeds.get(tab) !== feed) return
      feed.stop = capture(
        tab.page,
        (picture) => {
          if (feeds.get(tab) !== feed || !readable(tab.page, source.allows)) return
          const old = feed.picture
          feed.picture = picture
          for (const v of viewers.values()) {
            if (v.tab !== tab) continue
            if (old && (old.width !== picture.width || old.height !== picture.height)) reset(v)
            send(v)
          }
        },
        () => {
          if (feeds.get(tab) === feed)
            for (const v of viewers.values()) if (v.tab === tab) v.socket.close(1011)
        },
      )
    })
  }
  function refresh(changed?: Tab) {
    const tabs = visible()
    if (changed) stop(changed)
    for (const v of viewers.values()) {
      if (!v.tab || !tabs.includes(v.tab)) {
        v.tab = tabs[0]
        reset(v)
        release(v)
      } else if (v.tab === changed) reset(v)
      if (v.tab) start(v.tab)
    }
    for (const tab of feeds.keys()) if (![...viewers.values()].some((v) => v.tab === tab)) stop(tab)
    publish()
  }
  async function control(v: Viewer, cmd: BrowserCommand) {
    if (cmd.stream !== v.stream) return false
    if (cmd.type === "release") {
      if (owner !== v) return false
      release(v)
      return true
    }
    if (cmd.type === "tab") {
      const tab = visible().find((t) => t.surfaceId === cmd.surfaceId)
      if (!tab) return false
      if (tab !== v.tab) {
        reset(v)
        v.tab = tab
        refresh()
      }
      return true
    }
    const tab = v.tab
    const picture = tab && feeds.get(tab)?.picture
    if (!tab || !picture || !source.takeover || !readable(tab.page, source.allows)) return false
    if (cmd.type === "take") {
      if (owner || input) return false
      owner = v
      taking = true
      reset(v)
      const lease = v.stream
      await source.take()
      if (owner !== v || lease !== v.stream || !viewers.has(v.token)) {
        if (owner === v) release(v)
        return false
      }
      taking = false
      publish()
      return true
    }
    if (cmd.type !== "input" || owner !== v || taking || input) return false
    const action = parseBrowserAction(cmd.action)
    if (
      !action ||
      !(
        action.type === "pointer.click" ||
        action.type === "browser.back" ||
        action.type === "browser.forward" ||
        action.type === "browser.reload" ||
        action.type === "browser.navigate" ||
        (action.type === "pointer.scroll" && !action.params.ref) ||
        (source.text && (action.type === "keyboard.press" || action.type === "typeText"))
      )
    )
      return false
    const { signal } = controller
    input = (async () => {
      const data = await snapshot(tab.page)
      if (signal.aborted || data.width !== picture.width || data.height !== picture.height)
        return false
      // A private view for manual input never overwrites an Agent observation.
      const error = await dispatch({
        action,
        view: project({ ...tab }, data),
        tabs: source.tabs,
        allows: source.allows,
        signal,
        markSent: () => {},
      })
      return !error
    })()
      .catch(() => false)
      .finally(() => {
        input = undefined
      })
    return input
  }
  const server = createServer(async (req, res) => {
    if (req.method === "HEAD" && req.url === "/") {
      res.writeHead(204).end()
      return
    }
    const viewer = viewers.get(req.url?.slice(1) ?? "")
    if (req.method !== "POST" || !viewer) {
      res.writeHead(404).end()
      return
    }
    try {
      let body = ""
      req.setEncoding("utf8")
      for await (const chunk of req) {
        body += chunk
        if (body.length > 16384) throw new Error("COMMAND_LIMIT")
      }
      const ok = viewers.has(viewer.token) && (await control(viewer, JSON.parse(body)))
      res.writeHead(ok ? 204 : 409).end()
    } catch {
      res.writeHead(400).end()
    }
  })
  const media = new WebSocketServer({
    server,
    path: "/",
    perMessageDeflate: false,
    maxPayload: 1024,
  })
  media.on("connection", (socket) => {
    const v: Viewer = {
      socket,
      token: nonce(),
      stream: nonce(),
      tab: undefined,
      writing: false,
      dirty: false,
    }
    viewers.set(v.token, v)
    socket.on("message", () => socket.terminate())
    socket.on("error", () => socket.terminate())
    socket.on("close", () => {
      viewers.delete(v.token)
      release(v)
      refresh()
    })
    refresh()
  })
  server.listen(path)
  await once(server, "listening")
  return {
    id: `web:${id}`,
    refresh,
    async close() {
      for (const v of viewers.values()) v.socket.terminate()
      viewers.clear()
      if (owner) release(owner)
      for (const tab of feeds.keys()) stop(tab)
      media.close()
      server.close()
      server.closeAllConnections()
      await Promise.all([...stopping.values(), input])
    },
  }
}
